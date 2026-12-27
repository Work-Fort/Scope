// SPDX-License-Identifier: Apache-2.0
//! The native screen on Linux: GTK widgets, no web view. It shows the checked
//! request as plain text, takes the PIN, and waits for the key.

use std::cell::Cell;
use std::sync::Arc;
use std::time::Duration;

use gtk::glib::{self, MainContext};
use gtk::prelude::*;
use gtk::{Align, ButtonsType, DialogFlags, MessageType, Orientation, ResponseType};
use hardware_key::ctap_hid::CtapHid;
use hardware_key::piv::Pin;
use hardware_key::{
    hidraw_linux, pcsc, Cancel, Ceremony, Consent, Device, Error, Prepared, RequestId, Result,
    Review,
};
use zeroize::Zeroizing;

/// Another key was chosen in the list.
const OTHER_KEY: ResponseType = ResponseType::Other(1);
/// A click or key press meant for something else can't agree this soon.
const PAUSE: Duration = Duration::from_secs(1);

const WIDTH: i32 = 560;
/// So that the whole window fits on a screen with 768 lines.
const MAX_DETAILS: i32 = 480;

thread_local! {
    static OPEN: Cell<bool> = const { Cell::new(false) };
}

/// Runs on the GTK thread. One request at a time: another one is ignored, and
/// can be opened again afterwards.
pub fn show(ceremony: Arc<Ceremony>, id: RequestId) {
    if OPEN.replace(true) {
        return;
    }
    MainContext::default().spawn_local(async move {
        if let Some(result) = run(&ceremony, &id).await {
            report(&result).await;
        }
        OPEN.set(false);
    });
}

/// Off the GTK thread: fetching and talking to the key both block.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(work).await.ok()
}

/// `None` if the person closed the screen.
async fn run(ceremony: &Arc<Ceremony>, id: &RequestId) -> Option<Result<()>> {
    let mut key = 0;
    loop {
        let (worker, wanted) = (ceremony.clone(), id.clone());
        let prepared = match blocking(move || worker.prepare(&wanted, key)).await? {
            Ok(prepared) => prepared,
            Err(e) => return Some(Err(e)),
        };
        match ask(prepared.review()).await {
            Answer::Agreed(pin) => {
                let consent = prepared.consent();
                return wait_for_key(ceremony.clone(), prepared, consent, pin).await;
            }
            Answer::OtherKey(other) => key = other,
            Answer::Closed => {
                ceremony.dismiss(prepared);
                return None;
            }
        }
    }
}

enum Answer {
    Agreed(Pin),
    OtherKey(usize),
    Closed,
}

fn label(text: &str) -> gtk::Label {
    // `new` takes plain text: markup in a request stays visible as such.
    let label = gtk::Label::new(Some(text));
    label.set_halign(Align::Start);
    label.set_xalign(0.0);
    label.set_line_wrap(true);
    label.set_line_wrap_mode(gtk::pango::WrapMode::WordChar);
    label.set_max_width_chars(60);
    // A hyphen at a line's end would look like a part of the fingerprint.
    let attributes = gtk::pango::AttrList::new();
    attributes.insert(gtk::pango::AttrInt::new_insert_hyphens(false));
    label.set_attributes(Some(&attributes));
    label
}

fn grid() -> gtk::Grid {
    gtk::Grid::builder()
        .row_spacing(8)
        .column_spacing(16)
        .margin(16)
        .build()
}

/// Adds a row. `names` keeps the first columns of both grids equally wide.
fn attach(
    grid: &gtk::Grid,
    names: &gtk::SizeGroup,
    row: i32,
    name: &str,
    value: &impl IsA<gtk::Widget>,
) {
    let name = label(name);
    name.set_valign(Align::Start);
    name.style_context().add_class("dim-label");
    names.add_widget(&name);
    grid.attach(&name, 0, row, 1, 1);
    grid.attach(value, 1, row, 1, 1);
}

async fn ask(review: &Review) -> Answer {
    let dialog = gtk::Dialog::with_buttons(
        Some(&format!("{} - WorkFort", review.title)),
        None::<&gtk::Window>,
        DialogFlags::empty(),
        &[
            ("Cancel", ResponseType::Cancel),
            (review.title, ResponseType::Accept),
        ],
    );
    dialog.set_default_size(WIDTH, -1);
    // Someone may be typing elsewhere.
    dialog.set_focus_on_map(false);
    dialog.set_default_response(ResponseType::Accept);

    // Only the details scroll. With the fields among them, GTK would scroll to
    // the first field and hide what has to be read.
    let names = gtk::SizeGroup::new(gtk::SizeGroupMode::Horizontal);
    let details = grid();
    for (row, (name, value)) in (0..).zip(&review.lines) {
        attach(&details, &names, row, name, &label(value));
    }
    let keys = gtk::ComboBoxText::new();
    for key in &review.keys {
        keys.append_text(key);
    }
    keys.set_active(u32::try_from(review.key).ok());
    let pin = gtk::Entry::builder()
        .visibility(false)
        .input_purpose(gtk::InputPurpose::Password)
        .activates_default(true)
        .hexpand(true)
        .build();
    let fields = grid();
    attach(&fields, &names, 0, "Hardware key", &keys);
    attach(&fields, &names, 1, "PIN of the key", &pin);

    let scroll = gtk::ScrolledWindow::builder()
        .hscrollbar_policy(gtk::PolicyType::Never)
        .overlay_scrolling(false)
        .child(&details)
        .build();
    let content = dialog.content_area();
    content.pack_start(&scroll, true, true, 0);
    content.pack_start(&fields, false, false, 0);
    content.show_all();
    // GTK may open the window at its minimum height, so that has to be enough.
    let (_, height) = details.preferred_height_for_width(WIDTH);
    scroll.set_min_content_height(height.min(MAX_DETAILS));

    let ready = std::rc::Rc::new(Cell::new(false));
    dialog.set_response_sensitive(ResponseType::Accept, false);
    let update = {
        let (dialog, pin, ready) = (dialog.downgrade(), pin.downgrade(), ready.clone());
        move || {
            if let (Some(dialog), Some(pin)) = (dialog.upgrade(), pin.upgrade()) {
                let agreeable = ready.get() && pin.text_length() > 0;
                dialog.set_response_sensitive(ResponseType::Accept, agreeable);
            }
        }
    };
    let changed = update.clone();
    pin.connect_changed(move |_| changed());
    glib::timeout_add_local_once(PAUSE, move || {
        ready.set(true);
        update();
    });
    let chosen = dialog.downgrade();
    keys.connect_changed(move |_| {
        if let Some(dialog) = chosen.upgrade() {
            dialog.response(OTHER_KEY);
        }
    });

    dialog.show_all();
    let response = dialog.run_future().await;
    let typed = Zeroizing::new(pin.text().as_bytes().to_vec());
    // GTK overwrites the text that it removes from an entry.
    pin.set_text("");
    let other = keys.active().map(|k| k as usize);
    // SAFETY: nothing uses the dialog or its children after this.
    unsafe { dialog.destroy() };
    match (response, other) {
        (ResponseType::Accept, _) => Answer::Agreed(Pin::new(typed)),
        (OTHER_KEY, Some(key)) => Answer::OtherKey(key),
        _ => Answer::Closed,
    }
}

fn waiting() -> gtk::Dialog {
    let dialog = gtk::Dialog::with_buttons(
        Some("Using your key - WorkFort"),
        None::<&gtk::Window>,
        DialogFlags::empty(),
        &[("Cancel", ResponseType::Cancel)],
    );
    // Only as large as its text.
    dialog.set_resizable(false);
    let content = gtk::Box::new(Orientation::Vertical, 8);
    content.set_margin(16);
    content.add(&label("If your hardware key blinks, touch it."));
    content.add(&label(
        "Keep it plugged in until this closes. To stop a key that is already blinking, wait or unplug it.",
    ));
    dialog.content_area().add(&content);
    dialog
}

async fn wait_for_key(
    ceremony: Arc<Ceremony>,
    prepared: Prepared,
    consent: Consent,
    pin: Pin,
) -> Option<Result<()>> {
    let dialog = waiting();
    let cancel = Cancel::default();
    let pressed = cancel.clone();
    dialog.connect_response(move |dialog, _| {
        pressed.cancel();
        dialog.set_response_sensitive(ResponseType::Cancel, false);
    });
    // Closing the window cancels too, but it stays until the key has answered.
    dialog.connect_delete_event(|dialog, _| {
        dialog.response(ResponseType::Cancel);
        glib::Propagation::Stop
    });
    dialog.show_all();
    let result = blocking(move || {
        with_device(prepared.uses_fido(), |device| {
            ceremony.execute(prepared, consent, device, pin, &cancel)
        })
    })
    .await;
    // SAFETY: nothing uses the dialog or its children after this.
    unsafe { dialog.destroy() };
    result
}

fn with_device(fido: bool, work: impl FnOnce(Device<'_>) -> Result<()>) -> Result<()> {
    if fido {
        work(Device::Fido(&mut CtapHid::open(hidraw_linux::open()?)?))
    } else {
        work(Device::Piv(&mut pcsc::open()?))
    }
}

async fn report(result: &Result<()>) {
    let (kind, text) = match result {
        Ok(()) => (MessageType::Info, "Done.".to_owned()),
        Err(Error::Cancelled) => return,
        Err(e) => (MessageType::Error, e.to_string()),
    };
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        DialogFlags::empty(),
        kind,
        ButtonsType::Close,
        &text,
    );
    dialog.set_title("Hardware key - WorkFort");
    dialog.run_future().await;
    // SAFETY: nothing uses the dialog after this.
    unsafe { dialog.destroy() };
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Shows the screens with synthetic content, to look at them and to try
    /// them. Agree to both requests with any PIN, then close the other two:
    ///
    /// ```sh
    /// broadwayd :5 &    # then open http://127.0.0.1:8085
    /// GDK_BACKEND=broadway BROADWAY_DISPLAY=:5 cargo test -p workfort \
    ///   shows_a_synthetic_request -- --ignored
    /// ```
    #[test]
    #[ignore = "needs a display and a person"]
    fn shows_a_synthetic_request() {
        gtk::init().unwrap();
        let line = |name: &str, value: &str| (name.to_owned(), value.to_owned());
        let sign = Review {
            title: "Sign a CA certificate",
            lines: vec![
                line("For", "synthetic-host"),
                line("Requested by", "tester@test.invalid"),
                line(
                    "Certificate for",
                    "CN=Synthetic Online CA,O=<b>WorkFort</b> Tests",
                ),
                line("Signed by", "CN=Synthetic Offline CA 0,O=WorkFort Tests"),
                line("Valid from", "2026-12-27T08:00:00Z"),
                line("Valid until", "2027-01-29T08:00:00Z"),
                line("May issue", "end certificates only, no further CAs"),
                line("Key usage", "sign certificates and revocation lists"),
                line("Public key", &format!("SHA-256 {}", "5e".repeat(32))),
                line("Serial number", &"3c".repeat(16)),
                line("Name limits", "only agents.test.invalid"),
                line("Checked against", "synthetic-online-ca"),
            ],
            keys: vec!["Key one".into(), "Key two".into()],
            key: 0,
            expires_at: 0,
        };
        let unlock = Review {
            title: "Unlock a secret",
            lines: vec![
                line("For", "synthetic-host"),
                line("Requested by", "tester@test.invalid"),
                line("Document", "synthetic.json"),
                line("Secret", "db → password"),
                line("Sealed for", "age1pq1synthetic0recipie…nt0synthetic"),
                line(
                    "Recipient fingerprint",
                    &format!("SHA-256 {}", "c4".repeat(32)),
                ),
                line(
                    "Document fingerprint",
                    &format!("SHA-256 {}", "a7".repeat(32)),
                ),
                line("Touch", "The key may answer without a touch"),
            ],
            ..sign.clone()
        };
        let context = MainContext::default();
        for review in [sign, unlock] {
            let Answer::Agreed(_) = context.block_on(ask(&review)) else {
                panic!("not agreed");
            };
        }
        let dialog = waiting();
        dialog.show_all();
        context.block_on(dialog.run_future());
        // SAFETY: nothing uses the dialog after this.
        unsafe { dialog.destroy() };
        context.block_on(report(&Err(Error::OutcomeUnknown)));
    }
}
