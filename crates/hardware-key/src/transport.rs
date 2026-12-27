// SPDX-License-Identifier: Apache-2.0
//! What a platform has to provide: moving bytes to a key and back.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use zeroize::Zeroizing;

use crate::fido::Assertion;
use crate::{Error, Result};

/// Set from the native screen, read between and during steps with the key.
#[derive(Clone, Default)]
pub struct Cancel(Arc<AtomicBool>);

impl Cancel {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }
}

/// A smart card connection: PC/SC, Android `IsoDep`, or [`crate::ccid`].
/// Answers include the two status bytes. A lost key is [`Error::Removed`].
pub trait ApduTransport {
    fn transmit(&mut self, apdu: &[u8]) -> Result<Zeroizing<Vec<u8>>>;
}

/// A CTAP2 connection: [`crate::ctap_hid`], or [`crate::fido::NfcCtap`].
pub trait CtapTransport {
    /// Sends one CTAP2 command and returns its answer, status byte first.
    fn exchange(&mut self, request: &[u8], cancel: &Cancel) -> Result<Zeroizing<Vec<u8>>>;
}

/// A system that keeps FIDO keys to itself and asks for PIN and touch in a window
/// of its own: Windows ([`crate::webauthn_windows`]).
pub trait SystemFido {
    /// One assertion for [`crate::fido::RP_ID`] by exactly this credential, with
    /// PIN and touch, over the SHA-256 hash of `client_data`.
    fn assert(
        &mut self,
        credential_id: &[u8],
        client_data: &[u8],
        cancel: &Cancel,
    ) -> Result<Assertion>;
}

/// The connected key, by the interface that the operation needs.
pub enum Device<'a> {
    Piv(&'a mut dyn ApduTransport),
    Fido(&'a mut dyn CtapTransport),
    /// Takes no PIN from the app.
    SystemFido(&'a mut dyn SystemFido),
}
