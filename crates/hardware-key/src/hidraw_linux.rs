// SPDX-License-Identifier: Apache-2.0
//! FIDO keys on USB through the kernel's `hidraw`. systemd gives the person at
//! the machine access to them (its `fido_id` udev rule).

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

use crate::ctap_hid::{HidReports, REPORT};
use crate::{Error, Result};

const POLL_MS: i32 = 100;

pub struct Hidraw(File);

/// Opens the only FIDO key. With several, the person has to unplug the others.
pub fn open() -> Result<Hidraw> {
    let mut found = devices(Path::new("/sys/class/hidraw"));
    match (found.pop(), found.pop()) {
        (None, _) => Err(Error::NoDevice),
        (Some(_), Some(_)) => Err(Error::Unsupported("more than one key at a time")),
        (Some(path), None) => OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .map(Hidraw)
            .map_err(|e| match e.kind() {
                ErrorKind::PermissionDenied => Error::NoPermission,
                _ => Error::Removed,
            }),
    }
}

fn devices(class: &Path) -> Vec<PathBuf> {
    let entries = fs::read_dir(class).into_iter().flatten().flatten();
    entries
        .filter(|e| fs::read(e.path().join("device/report_descriptor")).is_ok_and(|d| is_fido(&d)))
        .map(|e| Path::new("/dev").join(e.file_name()))
        .collect()
}

/// Whether the report descriptor's first usage page is FIDO's (0xf1d0).
fn is_fido(descriptor: &[u8]) -> bool {
    descriptor.starts_with(&[0x06, 0xd0, 0xf1])
}

fn lost(_: std::io::Error) -> Error {
    Error::Removed
}

impl HidReports for Hidraw {
    fn write(&mut self, report: &[u8; REPORT]) -> Result<()> {
        // The first byte is the report number, which these keys don't use.
        let mut numbered = zeroize::Zeroizing::new([0; REPORT + 1]);
        numbered[1..].copy_from_slice(report);
        self.0.write_all(&numbered[..]).map_err(lost)
    }

    fn read(&mut self) -> Result<Option<[u8; REPORT]>> {
        let mut poll = libc::pollfd {
            fd: self.0.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd, and the count says one.
        match unsafe { libc::poll(&mut poll, 1, POLL_MS) } {
            0 => return Ok(None),
            n if n < 0 => {
                let error = std::io::Error::last_os_error();
                return match error.kind() {
                    ErrorKind::Interrupted => Ok(None),
                    _ => Err(Error::Removed),
                };
            }
            _ => {}
        }
        let mut report = [0; REPORT];
        self.0.read_exact(&mut report).map_err(lost)?;
        Ok(Some(report))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_only_fido_interfaces() {
        let class = tempfile::tempdir().unwrap();
        for (name, descriptor) in [
            ("hidraw0", &[0x05, 0x01, 0x09, 0x06][..]),
            ("hidraw1", &[0x06, 0xd0, 0xf1, 0x09, 0x01][..]),
        ] {
            let device = class.path().join(name).join("device");
            fs::create_dir_all(&device).unwrap();
            fs::write(device.join("report_descriptor"), descriptor).unwrap();
        }
        assert_eq!(devices(class.path()), [Path::new("/dev/hidraw1")]);
        assert!(devices(Path::new("/nonexistent")).is_empty());
    }
}
