// SPDX-License-Identifier: Apache-2.0
//! Using a hardware key inside the WorkFort application. See `docs/hardware-key.md`.
//!
//! This crate knows no app shell, web view or phone API. A shell gives it three
//! things: a [`BindingSource`] that fetches the authenticated request, a
//! transport that moves bytes to the key, and a native screen that shows a
//! [`Review`] and returns the person's [`Consent`].
//!
//! Three capabilities, which never stand in for one another:
//! - [`fido`]: a fresh challenge signed by a separately enrolled native credential.
//! - [`certificate`]: a P-384 PIV signature over a checked `TBSCertificate`.
//! - [`unlock`]: a P-256 PIV key agreement that re-seals one secret.
//!
//! Web content can only name a request ([`RequestId`]) and read its [`Status`].

pub mod binding;
pub mod ccid;
pub mod ceremony;
pub mod certificate;
pub mod ctap_hid;
mod error;
pub mod fido;
#[cfg(target_os = "macos")]
pub mod hid_macos;
#[cfg(target_os = "linux")]
pub mod hidraw_linux;
pub mod journal;
#[cfg(target_os = "linux")]
#[path = "pcsc_linux.rs"]
pub mod pcsc;
#[cfg(any(target_os = "macos", windows))]
#[path = "pcsc_system.rs"]
pub mod pcsc;
pub mod piv;
pub mod transport;
pub mod unlock;
#[cfg(windows)]
pub mod webauthn_windows;

pub use binding::{Binding, BindingSource, Operation, Outcome, RemoteOutcome, RequestId};
pub use ceremony::{Ceremony, Clock, Consent, Prepared, Review, Status, SystemClock};
pub use error::{Error, Result};
pub use transport::{ApduTransport, Cancel, CtapTransport, Device, SystemFido};
