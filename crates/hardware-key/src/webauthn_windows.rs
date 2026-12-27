// SPDX-License-Identifier: Apache-2.0
//! FIDO keys on Windows, through `webauthn.dll`. Windows gives only
//! administrators access to the keys themselves; this way needs no such rights.
//! Windows then asks for the PIN and the touch in a window of its own.
//!
//! This is no browser and claims no web origin. Windows signs the hash of the
//! bytes it is given, whatever they are, so the credential, the signed statement
//! and its check are the same as over CTAP2 ([`crate::fido`]).

use std::ffi::c_void;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;
use std::{ptr, slice, thread};

use windows_sys::core::{GUID, HRESULT, PCWSTR};
use windows_sys::Win32::Foundation::{HMODULE, HWND};
use windows_sys::Win32::Networking::WindowsWebServices::*;
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};

use crate::fido::{Assertion, RP_ID};
use crate::transport::{Cancel, SystemFido};
use crate::{Error, Result};

const TOUCH_MS: u32 = 60_000;
const POLL: Duration = Duration::from_millis(100);

type GetAssertion = unsafe extern "system" fn(
    HWND,
    PCWSTR,
    *const WEBAUTHN_CLIENT_DATA,
    *const WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS,
    *mut *mut WEBAUTHN_ASSERTION,
) -> HRESULT;
type FreeAssertion = unsafe extern "system" fn(*const WEBAUTHN_ASSERTION);
type GetCancellationId = unsafe extern "system" fn(*mut GUID) -> HRESULT;
type CancelOperation = unsafe extern "system" fn(*const GUID) -> HRESULT;

/// Loaded at run time: Windows before version 1903 doesn't have it, and WorkFort
/// has to start there too.
pub struct WebAuthn {
    get_assertion: GetAssertion,
    free_assertion: FreeAssertion,
    get_cancellation_id: GetCancellationId,
    cancel_operation: CancelOperation,
    window: isize,
}

/// `window` is the native window (`HWND`) that Windows puts its own on top of.
pub fn open(window: isize) -> Result<WebAuthn> {
    const MISSING: Error = Error::Unsupported("security keys on this version of Windows");
    // SAFETY: a constant name, only looked up in the system's folder. The
    // library stays loaded for good.
    let library: HMODULE = unsafe {
        LoadLibraryExW(
            windows_sys::w!("webauthn.dll"),
            ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };
    if library.is_null() {
        return Err(MISSING);
    }
    // SAFETY: a valid library and a name that ends with a zero byte.
    let symbol = |name: &std::ffi::CStr| {
        unsafe { GetProcAddress(library, name.as_ptr().cast()) }.ok_or(MISSING)
    };
    type Symbol = unsafe extern "system" fn() -> isize;
    // SAFETY: the types are those of webauthn.h, for the functions of version 1.
    unsafe {
        Ok(WebAuthn {
            get_assertion: std::mem::transmute::<Symbol, GetAssertion>(symbol(
                c"WebAuthNAuthenticatorGetAssertion",
            )?),
            free_assertion: std::mem::transmute::<Symbol, FreeAssertion>(symbol(
                c"WebAuthNFreeAssertion",
            )?),
            get_cancellation_id: std::mem::transmute::<Symbol, GetCancellationId>(symbol(
                c"WebAuthNGetCancellationId",
            )?),
            cancel_operation: std::mem::transmute::<Symbol, CancelOperation>(symbol(
                c"WebAuthNCancelCurrentOperation",
            )?),
            window,
        })
    }
}

fn check(result: HRESULT) -> Result<()> {
    match result as u32 {
        0 => Ok(()),
        // NTE_USER_CANCELLED, ERROR_CANCELLED
        0x8009_0036 | 0x8007_04c7 => Err(Error::Cancelled),
        // ERROR_TIMEOUT
        0x8007_05b4 => Err(Error::TouchTimeout),
        // NTE_DEVICE_NOT_FOUND
        0x8009_0035 => Err(Error::NoDevice),
        // NTE_NOT_FOUND: the key doesn't have this credential.
        0x8009_0011 => Err(Error::WrongKey),
        // NTE_NOT_SUPPORTED, NTE_INVALID_PARAMETER, ERROR_NOT_SUPPORTED
        0x8009_0029 | 0x8009_0027 | 0x8007_0032 => {
            Err(Error::Unsupported("this approval on this Windows or key"))
        }
        // Whether the key has signed isn't known.
        _ => Err(Error::Device(0)),
    }
}

impl SystemFido for WebAuthn {
    fn assert(
        &mut self,
        credential_id: &[u8],
        client_data: &[u8],
        cancel: &Cancel,
    ) -> Result<Assertion> {
        let mut cancellation = GUID::from_u128(0);
        // SAFETY: writes one GUID.
        check(unsafe { (self.get_cancellation_id)(&mut cancellation) })
            .map_err(|_| Error::Unsupported("cancelling on this version of Windows"))?;
        cancel.check()?;

        let cancel_operation = self.cancel_operation;
        let (finished, running) = mpsc::channel::<()>();
        thread::scope(|scope| {
            scope.spawn(move || {
                // Again and again, because Windows may not have begun yet.
                while running.recv_timeout(POLL) == Err(RecvTimeoutError::Timeout) {
                    if cancel.is_cancelled() {
                        // SAFETY: a valid GUID from Windows.
                        unsafe { cancel_operation(&cancellation) };
                    }
                }
            });
            let result = self.ask(credential_id, client_data, cancellation);
            drop(finished);
            result
        })
    }
}

impl WebAuthn {
    fn ask(
        &self,
        credential_id: &[u8],
        client_data: &[u8],
        mut cancellation: GUID,
    ) -> Result<Assertion> {
        let rp_id: Vec<u16> = RP_ID.encode_utf16().chain([0]).collect();
        // Windows only reads what the `*mut` pointers below point to.
        let client_data = WEBAUTHN_CLIENT_DATA {
            dwVersion: WEBAUTHN_CLIENT_DATA_CURRENT_VERSION,
            cbClientDataJSON: client_data.len() as u32,
            pbClientDataJSON: client_data.as_ptr().cast_mut(),
            pwszHashAlgId: WEBAUTHN_HASH_ALGORITHM_SHA_256,
        };
        let mut credential = WEBAUTHN_CREDENTIAL_EX {
            dwVersion: WEBAUTHN_CREDENTIAL_EX_CURRENT_VERSION,
            cbId: credential_id.len() as u32,
            pbId: credential_id.as_ptr().cast_mut(),
            pwszCredentialType: WEBAUTHN_CREDENTIAL_TYPE_PUBLIC_KEY,
            // No phone and no Windows Hello instead of the key.
            dwTransports: WEBAUTHN_CTAP_TRANSPORT_USB,
        };
        let mut credentials = [ptr::from_mut(&mut credential)];
        let mut allowed = WEBAUTHN_CREDENTIAL_LIST {
            cCredentials: 1,
            ppCredentials: credentials.as_mut_ptr(),
        };
        let options = WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS {
            // The first version with `pAllowCredentialList`. Later fields
            // aren't read.
            dwVersion: WEBAUTHN_AUTHENTICATOR_GET_ASSERTION_OPTIONS_VERSION_4,
            dwTimeoutMilliseconds: TOUCH_MS,
            dwAuthenticatorAttachment: WEBAUTHN_AUTHENTICATOR_ATTACHMENT_CROSS_PLATFORM,
            dwUserVerificationRequirement: WEBAUTHN_USER_VERIFICATION_REQUIREMENT_REQUIRED,
            pCancellationId: &mut cancellation,
            pAllowCredentialList: &mut allowed,
            ..Default::default()
        };
        let mut answer: *mut WEBAUTHN_ASSERTION = ptr::null_mut();
        // SAFETY: everything pointed to lives until this returns.
        check(unsafe {
            (self.get_assertion)(
                self.window as *mut c_void,
                rp_id.as_ptr(),
                &client_data,
                &options,
                &mut answer,
            )
        })?;
        if answer.is_null() {
            return Err(Error::Device(0));
        }
        // SAFETY: a valid answer, copied before it is freed, once.
        let (id, assertion) = unsafe {
            let given = &*answer;
            let copied = (
                bytes(given.Credential.pbId, given.Credential.cbId),
                Assertion {
                    authenticator_data: bytes(given.pbAuthenticatorData, given.cbAuthenticatorData),
                    signature: bytes(given.pbSignature, given.cbSignature),
                },
            );
            (self.free_assertion)(answer);
            copied
        };
        // Some versions leave out the ID when only one credential was allowed.
        if !id.is_empty() && id != credential_id {
            return Err(Error::WrongKey);
        }
        Ok(assertion)
    }
}

/// # Safety
/// `start` is null or has `len` valid bytes.
unsafe fn bytes(start: *const u8, len: u32) -> Vec<u8> {
    if start.is_null() {
        return Vec::new();
    }
    // SAFETY: promised by the caller.
    unsafe { slice::from_raw_parts(start, len as usize) }.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Loads the real library, but opens no window and asks no key.
    #[test]
    fn finds_the_functions_or_says_so() {
        match open(0).map(drop) {
            Ok(()) | Err(Error::Unsupported(_)) => {}
            Err(other) => panic!("{other:?}"),
        }
    }

    #[test]
    fn only_a_clear_answer_says_that_the_key_did_not_sign() {
        assert_eq!(check(0), Ok(()));
        assert_eq!(check(0x8009_0036_u32 as i32), Err(Error::Cancelled));
        assert_eq!(check(0x8007_05b4_u32 as i32), Err(Error::TouchTimeout));
        assert_eq!(check(0x8000_ffff_u32 as i32), Err(Error::Device(0)));
    }
}
