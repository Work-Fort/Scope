// SPDX-License-Identifier: Apache-2.0
//! The steps of one request on macOS and Windows, on a thread of its own: show
//! it, wait for the key, say how it ended. The screens only draw and report what
//! the person did.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use hardware_key::piv::Pin;
use hardware_key::{Cancel, Ceremony, Device, Error, RequestId, Result, Review};

pub const PIN_LABEL: &str = "PIN of the key";
pub const KEY_LABEL: &str = "Hardware key";
/// In place of the PIN field if the system asks for the PIN.
pub const SYSTEM_PIN: &str = "Windows asks for it in the next step";

const TOUCH: &str = "If your hardware key blinks, touch it.";
const SYSTEM_TOUCH: &str = "Windows now asks for your hardware key, its PIN and a touch.";
const KEEP: &str = "Keep it plugged in until this closes. To stop a key that is already blinking, wait or unplug it.";

pub enum Answer {
    /// With an empty PIN if the system asks for it.
    Agreed(Pin),
    OtherKey(usize),
    Closed,
}

/// A native window of the system, if it has to be named to it (`HWND`), or 0.
pub type Window = isize;

pub trait Screen {
    /// Shows all of the review as plain text. `asks_pin`: with a PIN field.
    /// `front`: the person is already busy with this request, so the window may
    /// take the keyboard. Otherwise someone may be typing elsewhere.
    fn ask(&self, review: &Review, asks_pin: bool, front: bool) -> Answer;

    /// Shows the text and a Cancel button until `work` is done. The window stays
    /// after a cancel, because the key may still answer. `None` if it panicked.
    fn wait<T: Send + 'static>(
        &self,
        text: &str,
        cancel: &Cancel,
        work: impl FnOnce(Window) -> T + Send + 'static,
    ) -> Option<T>;

    fn report(&self, text: &str, front: bool);

    /// Whether the system asks for the PIN of a FIDO2 key itself.
    fn system_asks_fido_pin() -> bool;

    /// Opens the connected key. Runs on the thread of `wait`'s work.
    fn with_device(
        fido: bool,
        window: Window,
        work: impl FnOnce(Device<'_>) -> Result<()>,
    ) -> Result<()>;
}

static OPEN: AtomicBool = AtomicBool::new(false);

/// Also freed if the thread panics.
struct Opened;

impl Drop for Opened {
    fn drop(&mut self) {
        OPEN.store(false, Ordering::SeqCst);
    }
}

/// One request at a time: another one is ignored, and can be opened again
/// afterwards.
pub fn show<S: Screen + Send + 'static>(
    screen: S,
    ceremony: Arc<Ceremony>,
    id: RequestId,
) -> Result<()> {
    if OPEN.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let opened = Opened;
    std::thread::Builder::new()
        .name("hardware-key".into())
        .spawn(move || {
            let _opened = opened;
            run(&screen, &ceremony, &id);
        })
        .map(drop)
        .map_err(|_| Error::Unsupported("the native screen"))
}

fn run<S: Screen>(screen: &S, ceremony: &Arc<Ceremony>, id: &RequestId) {
    let (mut key, mut front) = (0, false);
    loop {
        let prepared = match ceremony.prepare(id, key) {
            Ok(prepared) => prepared,
            Err(e) => return report(screen, &Err(e), front),
        };
        let by_system = prepared.uses_fido() && S::system_asks_fido_pin();
        let pin = match screen.ask(prepared.review(), !by_system, front) {
            Answer::Agreed(pin) => pin,
            Answer::OtherKey(other) => {
                (key, front) = (other, true);
                continue;
            }
            Answer::Closed => return ceremony.dismiss(prepared),
        };
        let consent = prepared.consent();
        let text = format!("{}\n\n{KEEP}", if by_system { SYSTEM_TOUCH } else { TOUCH });
        let cancel = Cancel::default();
        let (ceremony, stop) = (ceremony.clone(), cancel.clone());
        let result = screen.wait(&text, &cancel, move |window| {
            S::with_device(prepared.uses_fido(), window, |device| {
                ceremony.execute(prepared, consent, device, pin, &stop)
            })
        });
        return report(screen, &result.unwrap_or(Err(Error::OutcomeUnknown)), true);
    }
}

fn report(screen: &impl Screen, result: &Result<()>, front: bool) {
    match result {
        Ok(()) => screen.report("Done.", front),
        Err(Error::Cancelled) => {}
        Err(e) => screen.report(&e.to_string(), front),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    use hardware_key::ceremony::Pinned;
    use hardware_key::fido::{Approval, FidoKey};
    use hardware_key::journal::FileJournal;
    use hardware_key::{
        Binding, BindingSource, Operation, Outcome, RemoteOutcome, Status, SystemClock,
    };
    use zeroize::Zeroizing;

    use super::*;

    struct Source;

    impl BindingSource for Source {
        fn fetch(&self, id: &RequestId) -> Result<Binding> {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
            // The same for the whole test, so that the request doesn't change.
            let today = now.as_secs() / 86_400 * 86_400;
            let key = |label: &str| FidoKey {
                label: label.into(),
                credential_id: label.into(),
                public_key: vec![],
                sign_count: 0,
            };
            Ok(Binding {
                request_id: id.as_str().into(),
                revision: 1,
                issued_at: today,
                expires_at: today + 2 * 86_400,
                identity: "tester@test.invalid".into(),
                target: "synthetic-host".into(),
                operation: Operation::Approve {
                    approval: Approval {
                        action: "Bootstrap a synthetic host".into(),
                        challenge: [7; 32],
                    },
                    keys: vec![key("Key one"), key("Key two")],
                },
            })
        }

        fn status(&self, _: &RequestId) -> Result<RemoteOutcome> {
            Ok(RemoteOutcome::Pending)
        }

        fn deliver(&self, _: &RequestId, _: u64, _: &Outcome) -> Result<()> {
            Ok(())
        }
    }

    /// Gives prepared answers and writes down what it was asked to show.
    struct Script {
        answers: Mutex<Vec<Answer>>,
        shown: Mutex<Vec<String>>,
        cancels: bool,
    }

    impl Screen for Script {
        fn ask(&self, review: &Review, asks_pin: bool, front: bool) -> Answer {
            assert!(asks_pin);
            let key = &review.keys[review.key];
            self.note(format!("{}, {key}, front: {front}", review.title));
            self.answers.lock().unwrap().remove(0)
        }

        fn wait<T: Send + 'static>(
            &self,
            _: &str,
            cancel: &Cancel,
            work: impl FnOnce(Window) -> T + Send + 'static,
        ) -> Option<T> {
            self.note("waiting".into());
            if self.cancels {
                cancel.cancel();
            }
            std::thread::spawn(|| work(0)).join().ok()
        }

        fn report(&self, text: &str, _: bool) {
            self.note(text.into());
        }

        fn system_asks_fido_pin() -> bool {
            false
        }

        fn with_device(
            fido: bool,
            _: Window,
            work: impl FnOnce(Device<'_>) -> Result<()>,
        ) -> Result<()> {
            assert!(fido);
            work(Device::Fido(&mut Unplugged))
        }
    }

    impl Script {
        fn note(&self, text: String) {
            self.shown.lock().unwrap().push(text);
        }
    }

    struct Unplugged;

    impl hardware_key::CtapTransport for Unplugged {
        fn exchange(&mut self, _: &[u8], _: &Cancel) -> Result<Zeroizing<Vec<u8>>> {
            Err(Error::Removed)
        }
    }

    fn play(answers: Vec<Answer>, cancels: bool) -> (Vec<String>, Status) {
        let folder = tempfile::tempdir().unwrap();
        let journal = FileJournal::open(folder.path()).unwrap();
        let ceremony = Ceremony::new(Source, journal, SystemClock, Pinned::default());
        let (ceremony, id) = (Arc::new(ceremony), RequestId::parse("req_1").unwrap());
        let script = Script {
            answers: Mutex::new(answers),
            shown: Mutex::default(),
            cancels,
        };
        run(&script, &ceremony, &id);
        (script.shown.into_inner().unwrap(), ceremony.status(&id))
    }

    fn agreed() -> Answer {
        Answer::Agreed(Pin::new(Zeroizing::new(b"123456".to_vec())))
    }

    #[test]
    fn asks_waits_and_reports() {
        let (shown, status) = play(vec![Answer::OtherKey(1), agreed()], false);
        assert_eq!(
            shown,
            [
                "Approve, Key one, front: false",
                "Approve, Key two, front: true",
                "waiting",
                "The key was removed before it finished.",
            ]
        );
        assert_eq!(status, Status::Failed("removed"));
    }

    #[test]
    fn closing_and_cancelling_end_quietly() {
        let (shown, status) = play(vec![Answer::Closed], false);
        assert_eq!(shown, ["Approve, Key one, front: false"]);
        assert_eq!(status, Status::Failed("cancelled"));

        let (shown, status) = play(vec![agreed()], true);
        assert_eq!(shown, ["Approve, Key one, front: false", "waiting"]);
        assert_eq!(status, Status::Failed("cancelled"));
    }

    /// Shows the real screens with synthetic content, to look at them and to try
    /// them. Agree to the first three with any PIN, let the fourth wait for five
    /// seconds, and close the last one. AppKit needs the main thread, which tests
    /// only get with `--test-threads=1`:
    ///
    /// ```sh
    /// cargo test -p workfort shows_synthetic_requests -- --ignored --test-threads=1
    /// ```
    #[cfg(any(target_os = "macos", windows))]
    #[test]
    #[ignore = "needs a display and a person"]
    fn shows_synthetic_requests() {
        #[cfg(target_os = "macos")]
        use crate::hardware_key::dialog_macos::AppKit as Native;
        #[cfg(windows)]
        use crate::hardware_key::dialog_windows::Win32 as Native;

        fn look(screen: Native) {
            let line = |name: &str, value: &str| (name.to_owned(), value.to_owned());
            let hash = |byte: &str| format!("SHA-256 {}", byte.repeat(32));
            let sign = Review {
                title: "Sign a CA certificate",
                lines: vec![
                    line("For", "synthetic-host"),
                    line("Requested by", "tester@test.invalid"),
                    line(
                        "Certificate for",
                        "CN=Synthetic Online CA,O=<b>WorkFort</b> & Tests",
                    ),
                    line("Signed by", "CN=Synthetic Offline CA 0,O=WorkFort Tests"),
                    line("Valid from", "2026-12-27T08:00:00Z"),
                    line("Valid until", "2027-01-29T08:00:00Z"),
                    line("May issue", "end certificates only, no further CAs"),
                    line("Key usage", "sign certificates and revocation lists"),
                    line("Public key", &hash("5e")),
                    line("Serial number", &"3c".repeat(16)),
                    line("Name limits", "only agents.test.invalid"),
                    line("Checked against", "synthetic-online-ca"),
                ],
                keys: vec!["Key one".into(), "Key two".into()],
                key: 0,
                expires_at: 0,
            };
            let approve = Review {
                title: "Approve",
                lines: vec![
                    line("For", "synthetic-host"),
                    line("Requested by", "tester@test.invalid"),
                    line("Action", "Bootstrap a synthetic host"),
                ],
                ..sign.clone()
            };
            // Too long for the window, so its details scroll.
            let long = Review {
                lines: (1..=40)
                    .map(|n| line(&format!("Line {n}"), "synthetic"))
                    .collect(),
                ..sign.clone()
            };
            let by_app = !Native::system_asks_fido_pin();
            for (review, asks_pin) in [(sign, true), (approve, by_app), (long, true)] {
                let answer = screen.ask(&review, asks_pin, true);
                assert!(matches!(answer, Answer::Agreed(_)));
            }
            let cancel = Cancel::default();
            let text = format!("{TOUCH}\n\n{KEEP}");
            let pause = std::time::Duration::from_secs(5);
            let waited = screen.wait(&text, &cancel, move |_| std::thread::sleep(pause));
            assert_eq!(waited, Some(()));
            screen.report(&Error::OutcomeUnknown.to_string(), true);
        }

        #[cfg(windows)]
        look(Native);
        #[cfg(target_os = "macos")]
        {
            let main = objc2::MainThreadMarker::new().expect("--test-threads=1");
            let app = objc2_app_kit::NSApplication::sharedApplication(main);
            app.setActivationPolicy(objc2_app_kit::NSApplicationActivationPolicy::Regular);
            std::thread::spawn(|| {
                let looked = std::panic::catch_unwind(|| look(Native));
                std::process::exit(looked.is_err().into());
            });
            app.run();
        }
    }
}
