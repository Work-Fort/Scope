// SPDX-License-Identifier: Apache-2.0
use std::fmt;

pub type Result<T> = std::result::Result<T, Error>;

/// Why an operation stopped. No variant carries a PIN, key material or
/// decrypted data, so an error can be logged and shown.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// The person cancelled.
    Cancelled,
    /// The key was unplugged or left the NFC field.
    Removed,
    /// Nobody touched the key in time.
    TouchTimeout,
    /// No key is connected.
    NoDevice,
    /// The system or the app may not use the key's interface.
    NoPermission,
    /// The key or the system lacks something the operation needs.
    Unsupported(&'static str),
    /// This isn't the key the request names.
    WrongKey,
    /// The key refused the PIN. It is never sent a second time.
    WrongPin { retries: Option<u8> },
    /// The key accepts no PIN any more until it is unblocked.
    PinBlocked,
    /// The request expired, or changed after it was shown.
    Stale(&'static str),
    /// The request isn't what it has to be.
    Rejected(&'static str),
    /// The key may have acted, but the result is unknown. Only the
    /// authenticated status of the request can settle it.
    OutcomeUnknown,
    /// This request was already carried out.
    AlreadyDone,
    /// The request couldn't be fetched, or the result not delivered.
    Service(&'static str),
    /// The key answered something unexpected.
    Device(u16),
    /// Local state couldn't be read or written.
    Storage,
}

impl Error {
    /// A fixed word for the status that web content may read.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::Removed => "removed",
            Self::TouchTimeout => "touch_timeout",
            Self::NoDevice => "no_device",
            Self::NoPermission => "no_permission",
            Self::Unsupported(_) => "unsupported",
            Self::WrongKey => "wrong_key",
            Self::WrongPin { .. } => "wrong_pin",
            Self::PinBlocked => "pin_blocked",
            Self::Stale(_) => "stale",
            Self::Rejected(_) => "rejected",
            Self::OutcomeUnknown => "outcome_unknown",
            Self::AlreadyDone => "already_done",
            Self::Service(_) => "service",
            Self::Device(_) => "device",
            Self::Storage => "storage",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => f.write_str("Cancelled."),
            Self::Removed => f.write_str("The key was removed before it finished."),
            Self::TouchTimeout => f.write_str("The key wasn't touched in time."),
            Self::NoDevice => f.write_str("No hardware key found."),
            Self::NoPermission => f.write_str("WorkFort may not use the hardware key."),
            Self::Unsupported(what) => write!(f, "Not supported: {what}."),
            Self::WrongKey => f.write_str("This isn't the key that the request names."),
            Self::WrongPin { retries: Some(n) } => write!(f, "Wrong PIN. {n} tries left."),
            Self::WrongPin { retries: None } => f.write_str("Wrong PIN."),
            Self::PinBlocked => f.write_str("The key's PIN is blocked."),
            Self::Stale(why) => write!(f, "The request is out of date: {why}."),
            Self::Rejected(why) => write!(f, "The request was refused: {why}."),
            Self::OutcomeUnknown => f.write_str(
                "It isn't known whether the key finished. WorkFort won't repeat it; check the request's status.",
            ),
            Self::AlreadyDone => f.write_str("This request was already completed."),
            Self::Service(why) => write!(f, "The service didn't answer: {why}."),
            Self::Device(status) => write!(f, "The key reported error {status:04x}."),
            Self::Storage => f.write_str("WorkFort couldn't save the state of the request."),
        }
    }
}

impl std::error::Error for Error {}
