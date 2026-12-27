// SPDX-License-Identifier: Apache-2.0
//! The acceptance matrix, with keys in software: every capability over every
//! transport's framing, through each way it can go wrong. Real devices are a
//! separate, manual check (docs/hardware-key.md).

mod support;

use std::sync::{Arc, Mutex};

use hardware_key::ccid::Ccid;
use hardware_key::ceremony::Pinned;
use hardware_key::ctap_hid::CtapHid;
use hardware_key::fido::{Approval, NfcCtap};
use hardware_key::journal::FileJournal;
use hardware_key::piv::TouchRule;
use hardware_key::unlock::{AgeJson, UnlockProfile};
use hardware_key::{
    Cancel, Ceremony, Device, Error, Operation, Outcome, RemoteOutcome, RequestId, Result, Status,
};
use support::pki::{self, Pki, DAY};
use support::secrets::{Secrets, Sops, OTHER_SECRET, SECRET};
use support::service::{Service, TestClock};
use support::virtual_fido::{Hid, Nfc, System, VirtualFido};
use support::virtual_piv::{Usb, VirtualPiv};
use support::{pin, Touch, NOW, PIN};

#[derive(Clone, Copy, Debug, PartialEq)]
enum What {
    Approve,
    Sign,
    Unlock,
}

/// `Card` is NFC on Android and PC/SC on a computer: both move plain APDUs.
#[derive(Clone, Copy, Debug)]
enum Via {
    Card,
    Usb,
}

const ALL: [(What, Via); 6] = [
    (What::Approve, Via::Card),
    (What::Approve, Via::Usb),
    (What::Sign, Via::Card),
    (What::Sign, Via::Usb),
    (What::Unlock, Via::Card),
    (What::Unlock, Via::Usb),
];

struct Bench {
    what: What,
    via: Via,
    piv: [VirtualPiv; 2],
    fido: [VirtualFido; 2],
    pki: Pki,
    secrets: Secrets,
    unlock_profiles: Vec<UnlockProfile>,
    service: Service,
    clock: TestClock,
    folder: tempfile::TempDir,
    ceremony: Ceremony,
}

fn id() -> RequestId {
    RequestId::parse("req_1").unwrap()
}

fn ceremony(
    folder: &tempfile::TempDir,
    service: &Service,
    clock: &TestClock,
    pki: &Pki,
    secrets: &Secrets,
    unlock_profiles: &[UnlockProfile],
) -> Ceremony {
    let pinned = Pinned {
        profiles: vec![pki.profile.clone()],
        unlock_profiles: unlock_profiles.to_vec(),
        recipients: vec![
            secrets.sops.recipient.clone(),
            secrets.other_recipient.to_public().to_string(),
        ],
        formats: vec![Box::new(AgeJson), Box::new(Sops)],
    };
    let journal = FileJournal::open(folder.path()).unwrap();
    Ceremony::new(service.clone(), journal, clock.clone(), pinned)
}

impl Bench {
    fn new(what: What, via: Via) -> Self {
        let piv = [VirtualPiv::new(1001), VirtualPiv::new(1002)];
        let fido = [VirtualFido::new("one"), VirtualFido::new("two")];
        let pki = Pki::new(&[piv[0].sign_point(), piv[1].sign_point()]);
        let secrets = Secrets::new(&[piv[0].unlock_point(), piv[1].unlock_point()]);
        let operation = match what {
            What::Approve => Operation::Approve {
                approval: Approval {
                    action: "Bootstrap a synthetic host".into(),
                    challenge: rand::random(),
                },
                keys: vec![fido[0].key("Key one"), fido[1].key("Key two")],
            },
            What::Sign => Operation::SignCertificate {
                choices: vec![
                    pki.request(0, piv[0].sign_key("Key one")),
                    pki.request(1, piv[1].sign_key("Key two")),
                ],
            },
            What::Unlock => Operation::Unlock {
                unlock: secrets.sops.clone(),
                keys: vec![piv[0].unlock_key("Key one"), piv[1].unlock_key("Key two")],
            },
        };
        let service = Service::new(operation);
        let clock = TestClock(Arc::new(Mutex::new(NOW)));
        let folder = tempfile::tempdir().unwrap();
        let ceremony = ceremony(&folder, &service, &clock, &pki, &secrets, &[]);
        Self {
            what,
            via,
            piv,
            fido,
            pki,
            secrets,
            unlock_profiles: vec![],
            service,
            clock,
            folder,
            ceremony,
        }
    }

    /// The app was killed and started again.
    fn restart(&mut self) {
        self.ceremony = ceremony(
            &self.folder,
            &self.service,
            &self.clock,
            &self.pki,
            &self.secrets,
            &self.unlock_profiles,
        );
    }

    /// Enrolls a slot of the first key in the app itself, with this rule.
    fn enroll(&mut self, key: hardware_key::piv::PivKey, touch: TouchRule) {
        self.unlock_profiles = vec![UnlockProfile {
            serial: key.serial,
            slot: key.slot,
            public_key: key.public_key,
            touch,
        }];
        self.restart();
    }

    fn run(&mut self, enrolled: usize, connected: usize, code: &str) -> Result<()> {
        let cancel = Cancel::default();
        self.run_with(enrolled, connected, code, &cancel)
    }

    fn run_with(
        &mut self,
        enrolled: usize,
        connected: usize,
        code: &str,
        cancel: &Cancel,
    ) -> Result<()> {
        let prepared = self.ceremony.prepare(&id(), enrolled)?;
        let consent = prepared.consent();
        self.piv[connected].cancel = cancel.clone();
        self.fido[connected].cancel = cancel.clone();
        let (piv, fido) = (&mut self.piv[connected], &mut self.fido[connected]);
        let ceremony = &self.ceremony;
        let go =
            |device: Device<'_>| ceremony.execute(prepared, consent, device, pin(code), cancel);
        match (self.what, self.via) {
            (What::Approve, Via::Card) => go(Device::Fido(&mut NfcCtap::open(Nfc::new(fido))?)),
            (What::Approve, Via::Usb) => go(Device::Fido(&mut CtapHid::open(Hid::new(fido))?)),
            (_, Via::Card) => go(Device::Piv(piv)),
            (_, Via::Usb) => go(Device::Piv(&mut Ccid::open(Usb::new(piv))?)),
        }
    }

    fn touch(&mut self, touch: Touch) {
        self.piv.iter_mut().for_each(|k| k.touch = touch);
        self.fido.iter_mut().for_each(|k| k.touch = touch);
    }

    fn pins_seen(&self) -> usize {
        self.piv.iter().map(|k| k.pins_seen).sum::<usize>()
            + self.fido.iter().map(|k| k.pins_seen).sum::<usize>()
    }

    fn key_uses(&self) -> usize {
        self.piv.iter().map(|k| k.key_uses).sum::<usize>()
            + self.fido.iter().map(|k| k.key_uses).sum::<usize>()
    }

    fn delivered(&self) -> Vec<Outcome> {
        self.service.with(|s| s.delivered.clone())
    }
}

fn fingerprint(text: &str) -> String {
    use sha2::Digest;
    let hash = sha2::Sha256::digest(text);
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    format!("SHA-256 {hex}")
}

/// Runs a check for every capability over every transport.
fn each(check: impl Fn(&mut Bench)) {
    for (what, via) in ALL {
        eprintln!("{what:?} via {via:?}");
        check(&mut Bench::new(what, via));
    }
}

#[test]
fn completes_and_delivers_once() {
    each(|b| {
        assert_eq!(b.ceremony.status(&id()), Status::None);
        b.run(0, 0, PIN).unwrap();
        assert_eq!(b.ceremony.status(&id()), Status::Completed);
        assert_eq!((b.pins_seen(), b.key_uses()), (1, 1));
        let delivered = b.delivered();
        match (&b.what, &delivered[..]) {
            (What::Approve, [Outcome::Approved { .. }]) => {}
            (What::Sign, [Outcome::Certificate { der }]) => {
                let tbs = b.pki.tbs(0, &b.piv[0].sign_point()).der();
                assert_eq!(der[4..4 + tbs.len()], tbs);
            }
            (What::Unlock, [Outcome::Sealed { recipient, sealed }]) => {
                assert_eq!(*recipient, b.secrets.recipient.to_public().to_string());
                let secret = age::decrypt(&b.secrets.recipient, sealed).unwrap();
                // Only the selected secret: not the others, and not the identity.
                assert_eq!(secret, SECRET.as_bytes());
            }
            other => panic!("unexpected {other:?}"),
        }
        // Also after a restart, it doesn't run again.
        b.restart();
        assert_eq!(b.ceremony.status(&id()), Status::Completed);
        assert_eq!(b.run(0, 0, PIN), Err(Error::AlreadyDone));
        assert_eq!(b.key_uses(), 1);
    });
}

#[test]
fn a_wrong_key_gets_no_pin() {
    each(|b| {
        assert_eq!(b.run(0, 1, PIN), Err(Error::WrongKey));
        assert_eq!((b.pins_seen(), b.key_uses()), (0, 0));
        assert_eq!(
            b.piv[1].slots_read, 0,
            "no slot of an unknown key is probed"
        );
        assert_eq!(b.ceremony.status(&id()), Status::Failed("wrong_key"));
        // The right one still can.
        b.run(0, 0, PIN).unwrap();
    });
}

#[test]
fn the_second_key_recovers() {
    each(|b| {
        b.run(1, 1, PIN).unwrap();
        assert_eq!(b.delivered().len(), 1);
        assert_eq!(b.piv[0].commands, 0);
    });
}

#[test]
fn a_wrong_pin_is_sent_once() {
    each(|b| {
        let left = if b.what == What::Approve { 7 } else { 2 };
        assert_eq!(
            b.run(0, 0, "000000"),
            Err(Error::WrongPin {
                retries: Some(left)
            })
        );
        assert_eq!((b.pins_seen(), b.key_uses()), (1, 0));
        assert!(b.delivered().is_empty());
        b.run(0, 0, PIN).unwrap();
    });
}

#[test]
fn a_blocked_pin_is_reported() {
    each(|b| {
        b.piv[0].retries = 0;
        b.fido[0].retries = 0;
        assert_eq!(b.run(0, 0, PIN), Err(Error::PinBlocked));
        assert_eq!(b.key_uses(), 0);
    });
}

#[test]
fn cancelling_before_or_during_the_touch_delivers_nothing() {
    each(|b| {
        let cancel = Cancel::default();
        cancel.cancel();
        assert_eq!(b.run_with(0, 0, PIN, &cancel), Err(Error::Cancelled));
        assert_eq!(b.pins_seen(), 0);

        b.touch(Touch::Cancelled);
        assert_eq!(b.run(0, 0, PIN), Err(Error::Cancelled));
        assert!(b.delivered().is_empty());
        assert_eq!(b.ceremony.status(&id()), Status::Failed("cancelled"));

        let prepared = b.ceremony.prepare(&id(), 0).unwrap();
        b.ceremony.dismiss(prepared);
        assert_eq!(b.ceremony.status(&id()), Status::Failed("cancelled"));
    });
}

#[test]
fn no_touch_ends_without_a_result() {
    each(|b| {
        b.touch(Touch::TimesOut);
        assert_eq!(b.run(0, 0, PIN), Err(Error::TouchTimeout));
        assert_eq!(b.key_uses(), 0);
        b.touch(Touch::Given);
        b.run(0, 0, PIN).unwrap();
    });
}

#[test]
fn removal_before_the_key_is_asked_can_start_over() {
    for via in [Via::Card, Via::Usb] {
        for what in [What::Sign, What::Unlock] {
            // Each command up to and with the PIN; the sixth asks the key.
            for command in 1..=5 {
                let mut b = Bench::new(what, via);
                b.piv[0].remove_at = Some(command);
                assert_eq!(b.run(0, 0, PIN), Err(Error::Removed), "{command}");
                b.piv[0].remove_at = None;
                b.piv[0].commands = 0;
                b.run(0, 0, PIN).unwrap();
            }
            let mut b = Bench::new(what, via);
            b.piv[0].remove_at = Some(6);
            assert_eq!(b.run(0, 0, PIN), Err(Error::OutcomeUnknown));
        }
    }
}

#[test]
fn removal_after_the_key_is_asked_is_never_repeated() {
    each(|b| {
        b.touch(Touch::Removed);
        assert_eq!(b.run(0, 0, PIN), Err(Error::OutcomeUnknown));
        assert_eq!(b.key_uses(), 1);
        b.touch(Touch::Given);
        // Not now, not with the other key, and not after a restart.
        assert_eq!(b.run(0, 0, PIN), Err(Error::OutcomeUnknown));
        b.restart();
        assert_eq!(b.ceremony.status(&id()), Status::Failed("outcome_unknown"));
        assert_eq!(b.run(1, 1, PIN), Err(Error::OutcomeUnknown));
        assert_eq!((b.pins_seen(), b.key_uses()), (1, 1));
        // The service's word settles it.
        b.service.with(|s| s.remote = RemoteOutcome::Closed);
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Stale(_))));
        b.service.with(|s| s.remote = RemoteOutcome::Completed);
        assert_eq!(b.run(0, 0, PIN), Err(Error::AlreadyDone));
        assert_eq!(b.ceremony.status(&id()), Status::Completed);
        assert_eq!(b.key_uses(), 1);
    });
}

#[test]
fn a_lost_answer_is_settled_by_the_request_id() {
    each(|b| {
        b.service.with(|s| s.loses_answer = true);
        assert_eq!(b.run(0, 0, PIN), Err(Error::OutcomeUnknown));
        b.restart();
        assert_eq!(b.run(0, 0, PIN), Err(Error::AlreadyDone));
        assert_eq!((b.delivered().len(), b.key_uses()), (1, 1));
    });
}

#[test]
fn stale_requests_are_refused() {
    each(|b| {
        // Expired before it is shown.
        b.service.with(|s| s.binding.expires_at = NOW);
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Stale(_))));
        b.service.with(|s| s.binding.expires_at = NOW + 300);
        // Expired while it is shown.
        let prepared = b.ceremony.prepare(&id(), 0).unwrap();
        *b.clock.0.lock().unwrap() = NOW + 300;
        let consent = prepared.consent();
        let result = b.ceremony.execute(
            prepared,
            consent,
            Device::Piv(&mut b.piv[0]),
            pin(PIN),
            &Cancel::default(),
        );
        assert!(matches!(result, Err(Error::Stale(_))));
        *b.clock.0.lock().unwrap() = NOW;
        // Changed after it was shown.
        b.service.with(|s| s.change_at = Some(s.fetches + 2));
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Stale(_))));
        // Another request comes back.
        b.service.with(|s| s.binding.request_id = "req_2".into());
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Stale(_))));
        assert_eq!((b.pins_seen(), b.key_uses()), (0, 0));
    });
}

#[test]
fn consent_is_for_one_review_only() {
    let mut b = Bench::new(What::Sign, Via::Card);
    let other = b.ceremony.prepare(&id(), 1).unwrap().consent();
    let prepared = b.ceremony.prepare(&id(), 0).unwrap();
    let result = b.ceremony.execute(
        prepared,
        other,
        Device::Piv(&mut b.piv[0]),
        pin(PIN),
        &Cancel::default(),
    );
    assert!(matches!(result, Err(Error::Stale(_))));
    assert_eq!(b.piv[0].commands, 0);
}

#[test]
fn capabilities_never_stand_in_for_each_other() {
    each(|b| {
        let prepared = b.ceremony.prepare(&id(), 0).unwrap();
        let consent = prepared.consent();
        let cancel = Cancel::default();
        let result = if b.what == What::Approve {
            b.ceremony.execute(
                prepared,
                consent,
                Device::Piv(&mut b.piv[0]),
                pin(PIN),
                &cancel,
            )
        } else {
            let mut hid = CtapHid::open(Hid::new(&mut b.fido[0])).unwrap();
            b.ceremony
                .execute(prepared, consent, Device::Fido(&mut hid), pin(PIN), &cancel)
        };
        assert!(matches!(result, Err(Error::Unsupported(_))));
        assert_eq!((b.pins_seen(), b.key_uses()), (0, 0));
    });
}

#[test]
fn unsuitable_keys_are_refused_before_the_pin() {
    for (what, via) in ALL {
        let mut b = Bench::new(what, via);
        b.piv[0].has_piv = false;
        b.fido[0].has_pin = false;
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Unsupported(_))));
        b.piv[0].has_piv = true;
        for policy in [0, 1, 3, 4] {
            b.piv[0].touch_policy = policy;
            assert!(matches!(b.run(0, 0, PIN), Err(Error::Unsupported(_))));
        }
        assert_eq!((b.pins_seen(), b.key_uses()), (0, 0));
    }
}

#[test]
fn a_cached_touch_needs_an_enrolled_unlock_profile() {
    for via in [Via::Card, Via::Usb] {
        let mut b = Bench::new(What::Unlock, via);
        b.piv[0].touch_policy = 3;
        let key = b.piv[0].unlock_key("Key one");
        // Not without a profile, not with one that doesn't say so, and not with
        // one for another key, slot or public key.
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Unsupported(_))));
        b.enroll(key.clone(), TouchRule::Always);
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Unsupported(_))));
        let mut others = [key.clone(), key.clone(), key.clone()];
        others[0].serial += 1;
        others[1].slot += 1;
        others[2].public_key = b.piv[1].unlock_point();
        for other in others {
            b.enroll(other, TouchRule::AlwaysOrCached);
            assert!(matches!(b.run(0, 0, PIN), Err(Error::Unsupported(_))));
        }
        b.enroll(key, TouchRule::AlwaysOrCached);
        // "Never" stays refused, and so do policies that don't exist.
        for policy in [0, 1, 4] {
            b.piv[0].touch_policy = policy;
            assert!(matches!(b.run(0, 0, PIN), Err(Error::Unsupported(_))));
        }
        assert_eq!((b.pins_seen(), b.key_uses()), (0, 0));
        b.piv[0].touch_policy = 3;
        b.run(0, 0, PIN).unwrap();
        assert_eq!(b.delivered().len(), 1);
    }
    // A profile that is left out of the settings' touch rule means "always".
    let profile: UnlockProfile =
        serde_json::from_str(r#"{"serial":1,"slot":130,"public_key":[4]}"#).unwrap();
    assert_eq!(profile.touch, TouchRule::Always);
}

#[test]
fn signing_never_takes_a_cached_touch() {
    for via in [Via::Card, Via::Usb] {
        let mut b = Bench::new(What::Sign, via);
        b.piv[0].touch_policy = 3;
        // Not even with an unlock profile for the signing slot.
        b.enroll(b.piv[0].sign_key("Key one"), TouchRule::AlwaysOrCached);
        assert!(matches!(b.run(0, 0, PIN), Err(Error::Unsupported(_))));
        assert_eq!((b.pins_seen(), b.key_uses()), (0, 0));
    }
}

/// While the key answers without a touch, the native screen is what is left.
#[test]
fn each_unlock_in_the_cache_window_needs_its_own_confirmation() {
    let second = RequestId::parse("req_2").unwrap();
    let bench = || {
        let mut b = Bench::new(What::Unlock, Via::Card);
        b.piv[0].touch_policy = 3;
        b.enroll(b.piv[0].unlock_key("Key one"), TouchRule::AlwaysOrCached);
        let first = b.ceremony.prepare(&id(), 0).unwrap();
        let old_consent = first.consent();
        b.ceremony.dismiss(first);
        b.run(0, 0, PIN).unwrap();
        assert_eq!((b.piv[0].touches, b.key_uses()), (1, 1));
        // Another request, for another recipient.
        let recipient = b.secrets.other_recipient.to_public().to_string();
        b.service.with(|s| {
            s.binding.request_id = "req_2".into();
            s.remote = RemoteOutcome::Pending;
            s.delivered.clear();
            match &mut s.binding.operation {
                Operation::Unlock { unlock, .. } => unlock.recipient = recipient.clone(),
                _ => unreachable!(),
            }
        });
        b.piv[0].commands = 0;
        (b, old_consent, recipient)
    };
    let review_names = |b: &Bench, recipient: &str| {
        let prepared = b.ceremony.prepare(&second, 0).unwrap();
        let lines = &prepared.review().lines;
        let fingerprint = fingerprint(recipient);
        assert!(lines.contains(&("Recipient fingerprint".into(), fingerprint)));
        assert!(lines.iter().any(|(name, _)| name == "Touch"));
        prepared
    };

    // The first confirmation doesn't count for the second request.
    let (mut b, old_consent, recipient) = bench();
    let prepared = review_names(&b, &recipient);
    let cancel = Cancel::default();
    let key = Device::Piv(&mut b.piv[0]);
    let result = b
        .ceremony
        .execute(prepared, old_consent, key, pin(PIN), &cancel);
    assert!(matches!(result, Err(Error::Stale(_))));
    assert_eq!((b.piv[0].commands, b.delivered().len()), (0, 0));

    // Closing the second screen, or cancelling right after agreeing, doesn't
    // reach the key.
    let prepared = review_names(&b, &recipient);
    b.ceremony.dismiss(prepared);
    assert_eq!(b.ceremony.status(&second), Status::Failed("cancelled"));
    let prepared = review_names(&b, &recipient);
    let consent = prepared.consent();
    cancel.cancel();
    let key = Device::Piv(&mut b.piv[0]);
    let result = b
        .ceremony
        .execute(prepared, consent, key, pin(PIN), &cancel);
    assert_eq!(result, Err(Error::Cancelled));
    assert_eq!((b.piv[0].commands, b.key_uses()), (0, 1));
    assert!(b.delivered().is_empty());

    // With its own confirmation and PIN it runs, and the key asks for no touch.
    let prepared = review_names(&b, &recipient);
    let consent = prepared.consent();
    let key = Device::Piv(&mut b.piv[0]);
    b.ceremony
        .execute(prepared, consent, key, pin(PIN), &Cancel::default())
        .unwrap();
    assert_eq!((b.piv[0].touches, b.key_uses(), b.pins_seen()), (1, 2, 2));
    let [Outcome::Sealed { sealed, .. }] = &b.delivered()[..] else {
        panic!()
    };
    let secret = age::decrypt(&b.secrets.other_recipient, sealed).unwrap();
    assert_eq!(secret, SECRET.as_bytes());
}

#[test]
fn fido_works_with_the_older_pin_protocol() {
    for via in [Via::Card, Via::Usb] {
        let mut b = Bench::new(What::Approve, via);
        b.fido[0].protocol = 1;
        assert_eq!(
            b.run(0, 0, "0000"),
            Err(Error::WrongPin { retries: Some(7) })
        );
        b.run(0, 0, PIN).unwrap();
    }
}

/// Approves through a system that asks for the PIN itself, as Windows does.
fn run_by_system(b: &mut Bench, enrolled: usize, connected: usize) -> Result<()> {
    let prepared = b.ceremony.prepare(&id(), enrolled)?;
    let consent = prepared.consent();
    let cancel = Cancel::default();
    b.fido[connected].cancel = cancel.clone();
    let mut system = System(&mut b.fido[connected]);
    let device = Device::SystemFido(&mut system);
    b.ceremony
        .execute(prepared, consent, device, pin(""), &cancel)
}

#[test]
fn the_system_may_ask_for_the_pin_of_an_approval() {
    let mut b = Bench::new(What::Approve, Via::Usb);
    assert_eq!(run_by_system(&mut b, 0, 1), Err(Error::WrongKey));
    b.touch(Touch::Cancelled);
    assert_eq!(run_by_system(&mut b, 0, 0), Err(Error::Cancelled));
    b.touch(Touch::TimesOut);
    assert_eq!(run_by_system(&mut b, 0, 0), Err(Error::TouchTimeout));
    assert!(b.delivered().is_empty());
    b.touch(Touch::Given);
    run_by_system(&mut b, 0, 0).unwrap();
    assert!(matches!(b.delivered()[..], [Outcome::Approved { .. }]));
    assert_eq!(run_by_system(&mut b, 0, 0), Err(Error::AlreadyDone));
    assert_eq!(b.key_uses(), 1);

    // The answer has to pass the same check as over CTAP2.
    let mut b = Bench::new(What::Approve, Via::Usb);
    b.fido[0].skips_verification = true;
    assert!(matches!(
        run_by_system(&mut b, 0, 0),
        Err(Error::Rejected(_))
    ));

    // A lost answer is never asked for again.
    let mut b = Bench::new(What::Approve, Via::Usb);
    b.touch(Touch::Removed);
    assert_eq!(run_by_system(&mut b, 0, 0), Err(Error::OutcomeUnknown));
    b.touch(Touch::Given);
    assert_eq!(run_by_system(&mut b, 0, 0), Err(Error::OutcomeUnknown));
    assert_eq!(b.key_uses(), 1);

    // It only stands for FIDO2.
    for what in [What::Sign, What::Unlock] {
        let mut b = Bench::new(what, Via::Usb);
        assert!(matches!(
            run_by_system(&mut b, 0, 0),
            Err(Error::Unsupported(_))
        ));
        assert_eq!(b.key_uses(), 0);
    }
}

#[test]
fn a_key_never_gets_an_empty_pin() {
    each(|b| {
        assert!(matches!(b.run(0, 0, ""), Err(Error::Rejected(_))));
        assert_eq!((b.pins_seen(), b.key_uses()), (0, 0));
    });
}

#[test]
fn an_approval_needs_the_pin_the_touch_and_a_fresh_counter() {
    let mut b = Bench::new(What::Approve, Via::Usb);
    b.fido[0].skips_verification = true;
    assert!(matches!(b.run(0, 0, PIN), Err(Error::Rejected(_))));
    // A copy of the key that is behind the original.
    let mut b = Bench::new(What::Approve, Via::Usb);
    b.fido[0].count = 2;
    assert!(matches!(b.run(0, 0, PIN), Err(Error::Rejected(_))));
    // Another key with the same credential ID.
    let mut b = Bench::new(What::Approve, Via::Usb);
    b.fido[0].credential = VirtualFido::new("three").credential;
    assert!(matches!(b.run(0, 0, PIN), Err(Error::Rejected(_))));
    assert!(b.delivered().is_empty());
}

#[test]
fn the_review_shows_the_checked_content() {
    let shown = |b: &Bench| {
        let review = b.ceremony.prepare(&id(), 0).unwrap().review().clone();
        assert_eq!(review.keys, ["Key one", "Key two"]);
        review
            .lines
            .iter()
            .map(|(k, v)| format!("{k}: {v}\n"))
            .collect::<String>()
    };
    let b = Bench::new(What::Sign, Via::Card);
    let text = shown(&b);
    for part in [
        "Synthetic Online CA",
        "Synthetic Offline CA 0",
        "synthetic-host",
        "tester@test.invalid",
        "no further CAs",
        "only agents.test.invalid",
    ] {
        assert!(text.contains(part), "{part} in {text}");
    }
    let b = Bench::new(What::Unlock, Via::Card);
    let text = shown(&b);
    assert!(text.contains("db → password") && text.contains("age1pq1"));
    assert!(!text.contains(SECRET) && !text.contains(OTHER_SECRET));
    // Short enough to read, and the fingerprint tells recipients apart.
    let recipient = &b.secrets.sops.recipient;
    assert!(text.contains(&fingerprint(recipient)) && !text.contains(recipient));
    assert!(text.lines().all(|l| l.chars().count() < 120), "{text}");
    let b = Bench::new(What::Approve, Via::Card);
    b.service
        .with(|s| s.binding.target = "safe\u{202e}tsoh\n".into());
    assert!(shown(&b).contains("safe⟨U+202E⟩tsoh⟨U+000A⟩"));
}

/// Every way a certificate can differ from its pinned profile.
#[test]
fn certificates_that_differ_from_the_profile_are_refused() {
    type Change = fn(&mut pki::Tbs);
    let changes: &[(&str, Change)] = &[
        ("subject", |t| t.subject = pki::name("CN=Someone else")),
        ("issuer", |t| {
            t.issuer = pki::name("CN=Synthetic Root,O=WorkFort Tests")
        }),
        ("public key", |t| *t.public_key.last_mut().unwrap() ^= 1),
        ("too long", |t| t.until += 60),
        ("not yet valid", |t| t.from = NOW + 3600),
        ("expired", |t| {
            (t.from, t.until) = (NOW - 2 * DAY, NOW - DAY)
        }),
        ("short serial number", |t| t.serial = vec![1]),
        ("path length", |t| {
            t.extensions[0] = pki::basic_constraints(Some(1))
        }),
        ("no path length", |t| {
            t.extensions[0] = pki::basic_constraints(None)
        }),
        ("key usage", |t| {
            t.extensions[1] = pki::extension(15, true, &[0x03, 0x02, 0x01, 0x86])
        }),
        ("usage not critical", |t| {
            t.extensions[1] = pki::extension(15, false, &[0x03, 0x02, 0x01, 0x06])
        }),
        ("issuer's key ID", |t| {
            t.extensions[3] = pki::extension(35, false, &pki::tlv(0x30, &pki::tlv(0x80, &[7; 20])))
        }),
        ("name limits", |t| {
            t.extensions[4] = pki::extension(30, true, &pki::name_constraints("test.invalid"))
        }),
        ("no name limits", |t| drop(t.extensions.pop())),
        ("twice", |t| t.extensions.push(t.extensions[0].clone())),
        ("other names", |t| {
            t.extensions.push(pki::extension(
                17,
                false,
                &pki::tlv(0x30, &pki::tlv(0x82, b"x.invalid")),
            ))
        }),
        ("unknown", |t| {
            t.extensions.push(pki::extension(99, false, &[0x05, 0x00]))
        }),
        ("unknown, critical", |t| {
            t.extensions.push(pki::extension(99, true, &[0x05, 0x00]))
        }),
    ];
    let set = |b: &Bench, change: &dyn Fn(&mut hardware_key::certificate::CertificateRequest)| {
        b.service.with(|s| match &mut s.binding.operation {
            Operation::SignCertificate { choices } => change(&mut choices[0]),
            _ => unreachable!(),
        });
    };
    let mut b = Bench::new(What::Sign, Via::Card);
    let good = b.pki.tbs(0, &b.piv[0].sign_point());
    let refused = |b: &mut Bench, name: &str| {
        let result = b.run(0, 0, PIN);
        assert!(
            matches!(result, Err(Error::Rejected(_))),
            "{name}: {result:?}"
        );
        assert_eq!(
            b.piv[0].commands, 0,
            "{name}: refused before the key is used"
        );
    };
    for (name, change) in changes {
        let mut tbs = good.clone();
        change(&mut tbs);
        set(&b, &|r| r.tbs = tbs.der());
        refused(&mut b, name);
    }
    set(&b, &|r| r.tbs = [good.der(), vec![0]].concat());
    refused(&mut b, "trailing data");
    let (csr, wrong_csr) = (
        b.pki.csr(),
        b.pki.csr_signed_by(&p384::ecdsa::SigningKey::from(
            p384::SecretKey::from_slice(&[7; 48]).unwrap(),
        )),
    );
    set(&b, &|r| (r.tbs, r.csr) = (good.der(), wrong_csr.clone()));
    refused(&mut b, "no proof of possession");
    // The CSR's own bytes, in place of the certificate.
    set(&b, &|r| (r.tbs, r.csr) = (csr.clone(), csr.clone()));
    refused(&mut b, "CSR instead of a certificate");
    let second = b.piv[1].sign_key("Key two");
    set(&b, &|r| (r.tbs, r.key) = (good.der(), second.clone()));
    refused(&mut b, "a key of another issuer");
    let first = b.piv[0].sign_key("Key one");
    set(&b, &|r| r.key = first.clone());
    b.run(0, 0, PIN).unwrap();
}

/// The card holds another key than the certificate's issuer.
#[test]
fn a_replaced_signing_key_is_refused() {
    let mut b = Bench::new(What::Sign, Via::Card);
    b.piv[0].sign = VirtualPiv::new(1).sign;
    assert_eq!(b.run(0, 0, PIN), Err(Error::WrongKey));
    assert_eq!(b.pins_seen(), 0);
}

#[test]
fn unlock_requests_are_checked_before_the_key_is_used() {
    type Change = fn(&mut hardware_key::unlock::SecretUnlock, &mut Vec<hardware_key::piv::PivKey>);
    let changes: &[Change] = &[
        |u, _| u.recipient = age::pq::Identity::generate().to_public().to_string(),
        |u, _| u.format = "unknown".into(),
        |u, _| u.selector.clear(),
        |u, _| u.wrapped_identity.truncate(20),
        |_, k| k[0].slot = 0x9c,
        |_, k| k[0].slot = 0x9b,
        |_, k| k[0].public_key.truncate(33),
        |u, k| u.wrapped_identity = support::secrets::wrap("x", &[k[1].public_key.clone()]),
    ];
    for (i, change) in changes.iter().enumerate() {
        let mut b = Bench::new(What::Unlock, Via::Card);
        b.service.with(|s| match &mut s.binding.operation {
            Operation::Unlock { unlock, keys } => change(unlock, keys),
            _ => unreachable!(),
        });
        assert!(b.run(0, 0, PIN).is_err(), "{i}");
        assert_eq!(b.piv[0].commands, 0, "{i}");
    }
}

#[test]
fn both_document_formats_give_only_the_selected_secret() {
    for (selector, expected) in [
        (vec!["db", "password"], Some(SECRET)),
        (vec!["db"], None),
        (vec!["db", "missing"], None),
    ] {
        for json in [true, false] {
            let mut b = Bench::new(What::Unlock, Via::Card);
            let mut wanted = if json {
                b.secrets.age_json.clone()
            } else {
                b.secrets.sops.clone()
            };
            wanted.selector = selector.iter().map(|s| (*s).into()).collect();
            b.service.with(|s| match &mut s.binding.operation {
                Operation::Unlock { unlock, .. } => *unlock = wanted,
                _ => unreachable!(),
            });
            let result = b.run(0, 0, PIN);
            let Some(expected) = expected else {
                assert!(matches!(result, Err(Error::Rejected(_))));
                assert!(b.delivered().is_empty());
                continue;
            };
            result.unwrap();
            let [Outcome::Sealed { sealed, .. }] = &b.delivered()[..] else {
                panic!()
            };
            assert_eq!(
                age::decrypt(&b.secrets.recipient, sealed).unwrap(),
                expected.as_bytes()
            );
        }
    }
}

/// Web content can pass in an ID, and nothing that looks like anything else.
#[test]
fn only_an_opaque_id_gets_in() {
    for bad in [
        "",
        "https://x.invalid/a",
        "00 A4 04 00",
        "slot:83",
        "../req",
        "a/b",
        "{\"slot\":131}",
        "req\n1",
        "é",
        &"a".repeat(65),
    ] {
        assert!(RequestId::parse(bad).is_err(), "{bad:?}");
    }
    let b = Bench::new(What::Sign, Via::Card);
    // An ID that would be a valid command is still only looked up.
    let hex = RequestId::parse("00A4040005A000000308").unwrap();
    assert!(matches!(b.ceremony.prepare(&hex, 0), Err(Error::Stale(_))));
    // Asking for the status starts nothing.
    let fetches = b.service.with(|s| s.fetches);
    b.ceremony.status(&id());
    assert_eq!(b.service.with(|s| s.fetches), fetches);
}

#[test]
fn nothing_secret_is_written_or_printed() {
    each(|b| {
        b.touch(Touch::Removed);
        let error = b.run(0, 0, PIN).unwrap_err();
        let mut seen = format!(
            "{error} {error:?} {:?} {:?}",
            pin(PIN),
            b.ceremony.status(&id())
        );
        for entry in std::fs::read_dir(b.folder.path()).unwrap() {
            let path = entry.unwrap().path();
            seen += &path.to_string_lossy();
            seen += &std::fs::read_to_string(path).unwrap();
        }
        for secret in [PIN, SECRET, OTHER_SECRET, &b.secrets.identity] {
            assert!(!seen.contains(secret));
        }
    });
}

/// A USB answer that fills its last packet is followed by an empty one.
#[test]
fn usb_answers_may_fill_their_last_packet() {
    struct Echo;
    impl hardware_key::ApduTransport for Echo {
        fn transmit(&mut self, apdu: &[u8]) -> Result<zeroize::Zeroizing<Vec<u8>>> {
            Ok(zeroize::Zeroizing::new(apdu.to_vec()))
        }
    }
    use hardware_key::ApduTransport;
    let mut key = Echo;
    let mut usb = Usb::new(&mut key);
    let mut card = Ccid::open(&mut usb).unwrap();
    for len in [53, 54, 55, 118, 119, 200] {
        let data = vec![len as u8; len];
        assert_eq!(*card.transmit(&data).unwrap(), data);
    }
    assert_eq!(usb.empty_packets, 2);
}
