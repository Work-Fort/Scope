// SPDX-License-Identifier: Apache-2.0
//! Smart cards on Linux, through pcsc-lite (BSD). It is loaded at run time, so
//! WorkFort neither needs it to build nor to start: without it, only the
//! operations that need it are refused.

use std::ffi::{c_char, c_long, c_ulong, c_void, CStr, CString};
use std::ptr;

use zeroize::Zeroizing;

use crate::transport::ApduTransport;
use crate::{Error, Result};

const SCOPE_USER: c_ulong = 0;
const SHARE_EXCLUSIVE: c_ulong = 1;
const PROTOCOL_T1: c_ulong = 2;
const RESET_CARD: c_ulong = 1;
const MAX_ANSWER: usize = 264;

type Handle = c_long;
type Establish = unsafe extern "C" fn(c_ulong, *const c_void, *const c_void, *mut Handle) -> c_long;
type Release = unsafe extern "C" fn(Handle) -> c_long;
type ListReaders = unsafe extern "C" fn(Handle, *const c_char, *mut c_char, *mut c_ulong) -> c_long;
type Connect = unsafe extern "C" fn(
    Handle,
    *const c_char,
    c_ulong,
    c_ulong,
    *mut Handle,
    *mut c_ulong,
) -> c_long;
type Disconnect = unsafe extern "C" fn(Handle, c_ulong) -> c_long;
type Transmit = unsafe extern "C" fn(
    Handle,
    *const IoRequest,
    *const u8,
    c_ulong,
    *mut IoRequest,
    *mut u8,
    *mut c_ulong,
) -> c_long;

#[repr(C)]
struct IoRequest {
    protocol: c_ulong,
    length: c_ulong,
}

struct Library {
    establish: Establish,
    release: Release,
    list_readers: ListReaders,
    connect: Connect,
    disconnect: Disconnect,
    transmit: Transmit,
}

impl Library {
    fn load() -> Result<Self> {
        const MISSING: Error = Error::Unsupported("pcsc-lite isn't installed");
        // SAFETY: a constant name; the library stays loaded for good.
        let library = unsafe { libc::dlopen(c"libpcsclite.so.1".as_ptr(), libc::RTLD_NOW) };
        if library.is_null() {
            return Err(MISSING);
        }
        let symbol = |name: &CStr| {
            // SAFETY: `library` is a valid handle.
            let address = unsafe { libc::dlsym(library, name.as_ptr()) };
            if address.is_null() {
                Err(MISSING)
            } else {
                Ok(address)
            }
        };
        // SAFETY: the types are those of pcsc-lite's winscard.h, whose ABI is
        // stable within libpcsclite.so.1.
        unsafe {
            Ok(Self {
                establish: std::mem::transmute::<*mut c_void, Establish>(symbol(
                    c"SCardEstablishContext",
                )?),
                release: std::mem::transmute::<*mut c_void, Release>(symbol(
                    c"SCardReleaseContext",
                )?),
                list_readers: std::mem::transmute::<*mut c_void, ListReaders>(symbol(
                    c"SCardListReaders",
                )?),
                connect: std::mem::transmute::<*mut c_void, Connect>(symbol(c"SCardConnect")?),
                disconnect: std::mem::transmute::<*mut c_void, Disconnect>(symbol(
                    c"SCardDisconnect",
                )?),
                transmit: std::mem::transmute::<*mut c_void, Transmit>(symbol(c"SCardTransmit")?),
            })
        }
    }
}

fn check(code: c_long) -> Result<()> {
    match code as u32 {
        0 => Ok(()),
        0x8010_001d | 0x8010_001e => Err(Error::Unsupported("the smart card service is off")),
        0x8010_002e | 0x8010_0009 | 0x8010_000c => Err(Error::NoDevice),
        0x8010_000b => Err(Error::Unsupported("the key is in use by another program")),
        0x8010_006a => Err(Error::NoPermission),
        _ => Err(Error::Removed),
    }
}

struct Context {
    library: Library,
    handle: Handle,
}

impl Drop for Context {
    fn drop(&mut self) {
        // SAFETY: the handle is valid until here.
        unsafe { (self.library.release)(self.handle) };
    }
}

impl Context {
    fn readers(&self) -> Result<Vec<CString>> {
        let mut len: c_ulong = 0;
        // SAFETY: a null buffer asks for the length only.
        check(unsafe {
            (self.library.list_readers)(self.handle, ptr::null(), ptr::null_mut(), &mut len)
        })?;
        let mut names = vec![0u8; len as usize];
        // SAFETY: `names` has `len` bytes.
        check(unsafe {
            (self.library.list_readers)(
                self.handle,
                ptr::null(),
                names.as_mut_ptr().cast(),
                &mut len,
            )
        })?;
        names.truncate(len as usize);
        Ok(names
            .split(|b| *b == 0)
            .filter(|n| !n.is_empty())
            .filter_map(|n| CString::new(n).ok())
            .collect())
    }
}

/// Held exclusively, and reset when dropped, so the PIN doesn't stay accepted.
pub struct PcscCard {
    context: Context,
    card: Handle,
}

/// Opens the only YubiKey. With several, the person has to unplug the others.
pub fn open() -> Result<PcscCard> {
    let library = Library::load()?;
    let mut handle = 0;
    // SAFETY: the reserved arguments have to be null, and `handle` is written.
    check(unsafe { (library.establish)(SCOPE_USER, ptr::null(), ptr::null(), &mut handle) })?;
    let context = Context { library, handle };
    let readers = context.readers()?;
    let mut keys = readers.iter().filter(|r| is_key(&r.to_string_lossy()));
    let reader = keys.next().ok_or(Error::NoDevice)?;
    if keys.next().is_some() {
        return Err(Error::Unsupported("more than one key at a time"));
    }
    let (mut card, mut protocol) = (0, 0);
    // SAFETY: a valid context and name; both results are written.
    check(unsafe {
        (context.library.connect)(
            context.handle,
            reader.as_ptr(),
            SHARE_EXCLUSIVE,
            PROTOCOL_T1,
            &mut card,
            &mut protocol,
        )
    })?;
    Ok(PcscCard { context, card })
}

fn is_key(reader: &str) -> bool {
    reader.to_ascii_lowercase().contains("yubikey")
}

impl ApduTransport for PcscCard {
    fn transmit(&mut self, apdu: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        let request = IoRequest {
            protocol: PROTOCOL_T1,
            length: std::mem::size_of::<IoRequest>() as c_ulong,
        };
        let mut answer = Zeroizing::new(vec![0; MAX_ANSWER]);
        let mut len = answer.len() as c_ulong;
        // SAFETY: both buffers are valid for the lengths given.
        check(unsafe {
            (self.context.library.transmit)(
                self.card,
                &request,
                apdu.as_ptr(),
                apdu.len() as c_ulong,
                ptr::null_mut(),
                answer.as_mut_ptr(),
                &mut len,
            )
        })?;
        answer.truncate(len as usize);
        Ok(answer)
    }
}

impl Drop for PcscCard {
    fn drop(&mut self) {
        // SAFETY: the card handle is valid until here.
        unsafe { (self.context.library.disconnect)(self.card, RESET_CARD) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Holds on machines with and without pcsc-lite, but only without a key.
    #[test]
    fn says_what_is_missing() {
        match open().map(drop) {
            Err(Error::Unsupported(_) | Error::NoDevice | Error::NoPermission) | Ok(()) => {}
            Err(other) => panic!("{other:?}"),
        }
    }

    #[test]
    fn finds_yubikeys_by_reader_name() {
        assert!(is_key("Yubico YubiKey OTP+FIDO+CCID 00 00"));
        assert!(!is_key("Generic Smart Card Reader 00 00"));
    }
}
