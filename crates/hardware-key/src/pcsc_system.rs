// SPDX-License-Identifier: Apache-2.0
//! Smart cards on macOS and Windows, through the system's PC/SC.

use pcsc::{Card, Context, Disposition, Error as Pcsc, Protocols, Scope, ShareMode};
use zeroize::Zeroizing;

use crate::transport::ApduTransport;
use crate::{Error, Result};

/// Held exclusively, and reset when dropped, so the PIN doesn't stay accepted.
pub struct PcscCard(Option<Card>);

/// Opens the only YubiKey. With several, the person has to unplug the others.
pub fn open() -> Result<PcscCard> {
    let context = Context::establish(Scope::User).map_err(error)?;
    let readers = context.list_readers_owned().map_err(error)?;
    let mut keys = readers.iter().filter(|r| is_key(&r.to_string_lossy()));
    let reader = keys.next().ok_or(Error::NoDevice)?;
    if keys.next().is_some() {
        return Err(Error::Unsupported("more than one key at a time"));
    }
    context
        .connect(reader, ShareMode::Exclusive, Protocols::T1)
        .map(|card| PcscCard(Some(card)))
        .map_err(error)
}

fn is_key(reader: &str) -> bool {
    reader.to_ascii_lowercase().contains("yubikey")
}

fn error(e: Pcsc) -> Error {
    match e {
        Pcsc::NoService | Pcsc::ServiceStopped => {
            Error::Unsupported("the smart card service is off")
        }
        Pcsc::NoReadersAvailable | Pcsc::UnknownReader | Pcsc::NoSmartcard => Error::NoDevice,
        Pcsc::SharingViolation => Error::Unsupported("the key is in use by another program"),
        Pcsc::NoAccess => Error::NoPermission,
        _ => Error::Removed,
    }
}

impl ApduTransport for PcscCard {
    fn transmit(&mut self, apdu: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let card = self.0.as_ref().ok_or(Error::Removed)?;
        let mut buffer = Zeroizing::new([0; pcsc::MAX_BUFFER_SIZE]);
        let answer = card.transmit(apdu, &mut buffer[..]).map_err(error)?;
        Ok(Zeroizing::new(answer.to_vec()))
    }
}

impl Drop for PcscCard {
    fn drop(&mut self) {
        if let Some(card) = self.0.take() {
            let _ = card.disconnect(Disposition::ResetCard);
        }
    }
}
