// SPDX-License-Identifier: Apache-2.0
//! Runs one synthetic request with a real, dedicated test key. See
//! "Checking real devices" in docs/hardware-key.md. Never use a key that also
//! holds real credentials.
//!
//!   device_check sign    <public key PEM> <serial> <slot in hex>
//!   device_check unlock  <public key PEM> <serial> <slot in hex> [cached]
//!   device_check approve <public key PEM> <credential ID in base64>

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
#[path = "../tests/support/mod.rs"]
mod support;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn main() {
    eprintln!("Only for computers.");
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    computer::main()
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod computer {
    use std::error::Error;
    use std::io::Write;
    use std::process::Command;
    use std::sync::{Arc, Mutex};

    use base64::prelude::{Engine, BASE64_STANDARD};
    use hardware_key::ceremony::Pinned;
    #[cfg(not(windows))]
    use hardware_key::ctap_hid::CtapHid;
    use hardware_key::fido::{Approval, FidoKey};
    #[cfg(target_os = "macos")]
    use hardware_key::hid_macos as hid;
    #[cfg(target_os = "linux")]
    use hardware_key::hidraw_linux as hid;
    use hardware_key::journal::FileJournal;
    use hardware_key::piv::{Pin, PivKey, TouchRule};
    use hardware_key::unlock::UnlockProfile;
    use hardware_key::{pcsc, Cancel, Ceremony, Device, Operation, Outcome, RequestId};
    use zeroize::Zeroizing;

    use super::support::pki::Pki;
    use super::support::secrets::{Secrets, Sops, SECRET};
    use super::support::service::{Service, TestClock};
    use super::support::NOW;

    pub fn main() -> Result<(), Box<dyn Error>> {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let arg = |n: usize| {
            args.get(n)
                .ok_or("see the top of device_check.rs for its use")
        };
        let pem = std::fs::read_to_string(arg(1)?)?;
        let body: String = pem.lines().filter(|l| !l.starts_with("---")).collect();
        let spki = BASE64_STANDARD.decode(body.trim())?;
        // The point is the last part of a SubjectPublicKeyInfo.
        let len = if arg(0)? == "sign" { 97 } else { 65 };
        let public_key = spki[spki.len().checked_sub(len).ok_or("not the right key")?..].to_vec();
        let piv = || -> Result<PivKey, Box<dyn Error>> {
            Ok(PivKey {
                label: "Test key".into(),
                serial: arg(2)?.parse()?,
                slot: u8::from_str_radix(arg(3)?, 16)?,
                public_key: public_key.clone(),
            })
        };

        let approve = arg(0)? == "approve";
        let pki = Pki::new(std::slice::from_ref(&public_key));
        let wrapped_to = if len == 65 {
            vec![public_key.clone()]
        } else {
            vec![]
        };
        let secrets = (!wrapped_to.is_empty()).then(|| Secrets::new(&wrapped_to));
        let operation = match (arg(0)?.as_str(), &secrets) {
            ("sign", _) => Operation::SignCertificate {
                choices: vec![pki.request(0, piv()?)],
            },
            ("unlock", Some(secrets)) => Operation::Unlock {
                unlock: secrets.sops.clone(),
                keys: vec![piv()?],
            },
            ("approve", _) => Operation::Approve {
                approval: Approval {
                    action: "Synthetic device check".into(),
                    challenge: rand::random(),
                },
                keys: vec![FidoKey {
                    label: "Test key".into(),
                    credential_id: BASE64_STANDARD.decode(arg(2)?)?,
                    public_key: public_key.clone(),
                    sign_count: 0,
                }],
            },
            _ => return Err("the first argument is sign, unlock or approve".into()),
        };

        let service = Service::new(operation);
        let folder = tempfile::tempdir()?;
        let recipients = secrets.iter().map(|s| s.sops.recipient.clone()).collect();
        // Stands for a key enrolled with a cached touch.
        let unlock_profiles = match args.get(4).map(String::as_str) {
            None => vec![],
            Some("cached") if arg(0)? == "unlock" => vec![UnlockProfile {
                serial: piv()?.serial,
                slot: piv()?.slot,
                public_key: public_key.clone(),
                touch: TouchRule::AlwaysOrCached,
            }],
            Some(_) => return Err("only unlock takes one more argument: cached".into()),
        };
        let pinned = Pinned {
            profiles: vec![pki.profile.clone()],
            unlock_profiles,
            recipients,
            formats: vec![Box::new(Sops)],
        };
        let ceremony = Ceremony::new(
            service.clone(),
            FileJournal::open(folder.path())?,
            // The synthetic certificates are made for this fixed time.
            TestClock(Arc::new(Mutex::new(NOW))),
            pinned,
        );
        let id = RequestId::parse("req_1")?;
        let prepared = ceremony.prepare(&id, 0)?;
        println!("{}", prepared.review().title);
        for (name, value) in &prepared.review().lines {
            println!("  {name}: {value}");
        }
        // Windows asks for it itself.
        let pin = Pin::new(if approve && cfg!(windows) {
            Zeroizing::default()
        } else {
            read_pin()?
        });
        println!("If the key blinks, touch it.");
        let consent = prepared.consent();
        let cancel = Cancel::default();
        let run = |device: Device<'_>| ceremony.execute(prepared, consent, device, pin, &cancel);
        let result = if approve {
            #[cfg(windows)]
            {
                // SAFETY: no arguments. Windows puts its own window on top.
                let window =
                    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
                hardware_key::webauthn_windows::open(window as isize)
                    .and_then(|mut system| run(Device::SystemFido(&mut system)))
            }
            #[cfg(not(windows))]
            hid::open()
                .and_then(CtapHid::open)
                .and_then(|mut key| run(Device::Fido(&mut key)))
        } else {
            pcsc::open().and_then(|mut key| run(Device::Piv(&mut key)))
        };
        println!("Status: {}", ceremony.status(&id).code());
        result?;
        // Certificates and approvals were verified on the way.
        if let (Some(secrets), [Outcome::Sealed { sealed, .. }]) =
            (&secrets, &service.with(|s| s.delivered.clone())[..])
        {
            assert_eq!(age::decrypt(&secrets.recipient, sealed)?, SECRET.as_bytes());
            println!("The recipient opened exactly the selected synthetic secret.");
        }
        Ok(())
    }

    fn read_pin() -> Result<Zeroizing<Vec<u8>>, Box<dyn Error>> {
        print!("PIN of the test key: ");
        std::io::stdout().flush()?;
        // Windows has no `stty`: there the PIN stays visible.
        let _ = Command::new("stty").arg("-echo").status();
        let mut line = Zeroizing::new(String::new());
        let read = std::io::stdin().read_line(&mut line);
        let _ = Command::new("stty").arg("echo").status();
        println!();
        read?;
        Ok(Zeroizing::new(line.trim_end().as_bytes().to_vec()))
    }
}
