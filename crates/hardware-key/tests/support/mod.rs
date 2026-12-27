// SPDX-License-Identifier: Apache-2.0
//! Synthetic test data and keys in software. Nothing here is, or resembles, a
//! production key.
#![allow(dead_code)]

pub mod pki;
pub mod secrets;
pub mod service;
pub mod virtual_fido;
pub mod virtual_piv;

use hardware_key::piv::Pin;
use zeroize::Zeroizing;

pub const NOW: u64 = 1_800_000_000;
pub const PIN: &str = "271828";

pub fn pin(text: &str) -> Pin {
    Pin::new(Zeroizing::new(text.as_bytes().to_vec()))
}

/// What the software key does when it is asked for the private key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Touch {
    Given,
    TimesOut,
    /// Pulled away before it did anything the app can know of.
    Removed,
    /// Cancelled on the screen while the key waits.
    Cancelled,
}
