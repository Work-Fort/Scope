// SPDX-License-Identifier: Apache-2.0
//! Android: `HardwareKeyActivity` is the native screen, and `HardwareKeyLink`
//! moves the bytes over NFC or USB. Everything else happens here.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use hardware_key::ccid::{BulkPipe, Ccid};
use hardware_key::ctap_hid::{CtapHid, HidReports, REPORT};
use hardware_key::fido::NfcCtap;
use hardware_key::piv::Pin;
use hardware_key::{ApduTransport, Cancel, Ceremony, Device, Error, Prepared, RequestId, Result};
use jni::objects::{JByteArray, JClass, JObject, JString, JValue};
use jni::sys::{jboolean, jint, jlong, jstring};
use jni::JNIEnv;
use serde_json::json;
use zeroize::Zeroizing;

/// One shown request, until it is carried out or dismissed.
struct Shown {
    prepared: Option<Prepared>,
    cancel: Cancel,
}

static SHOWN: OnceLock<Mutex<HashMap<i64, Shown>>> = OnceLock::new();
static NEXT: AtomicI64 = AtomicI64::new(1);

fn shown() -> std::sync::MutexGuard<'static, HashMap<i64, Shown>> {
    SHOWN
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// The Java side of the connection. A call that throws means the key is gone.
struct Link<'a, 'b> {
    env: &'a mut JNIEnv<'b>,
    link: &'a JObject<'b>,
}

impl Link<'_, '_> {
    fn ask_java(&mut self, method: &str, data: &[u8]) -> Result<Option<Zeroizing<Vec<u8>>>> {
        let result = self.try_call(method, data);
        if self.env.exception_check().unwrap_or(true) {
            let _ = self.env.exception_clear();
            return Err(Error::Removed);
        }
        result.map_err(|_| Error::Removed)
    }

    fn try_call(
        &mut self,
        method: &str,
        data: &[u8],
    ) -> jni::errors::Result<Option<Zeroizing<Vec<u8>>>> {
        let array = self.env.byte_array_from_slice(data)?;
        let answer = self
            .env
            .call_method(self.link, method, "([B)[B", &[JValue::Object(&array)]);
        // It may have held the PIN.
        if !self.env.exception_check()? {
            wipe(self.env, &array)?;
        }
        let answer = JByteArray::from(answer?.l()?);
        let bytes = if answer.is_null() {
            None
        } else {
            let bytes = Zeroizing::new(self.env.convert_byte_array(&answer)?);
            wipe(self.env, &answer)?;
            Some(bytes)
        };
        // A long wait for a touch makes many calls within one native frame.
        self.env.delete_local_ref(answer)?;
        self.env.delete_local_ref(array)?;
        Ok(bytes)
    }
}

fn wipe(env: &JNIEnv, array: &JByteArray) -> jni::errors::Result<()> {
    let zeros = vec![0; env.get_array_length(array)? as usize];
    env.set_byte_array_region(array, 0, &zeros)
}

impl ApduTransport for Link<'_, '_> {
    fn transmit(&mut self, apdu: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        self.ask_java("transceive", apdu)?.ok_or(Error::Removed)
    }
}

impl BulkPipe for Link<'_, '_> {
    fn write(&mut self, data: &[u8]) -> Result<()> {
        self.ask_java("write", data).map(drop)
    }

    fn read(&mut self) -> Result<Zeroizing<Vec<u8>>> {
        self.ask_java("read", &[])?.ok_or(Error::Device(0))
    }
}

impl HidReports for Link<'_, '_> {
    fn write(&mut self, report: &[u8; REPORT]) -> Result<()> {
        self.ask_java("write", report).map(drop)
    }

    fn read(&mut self) -> Result<Option<[u8; REPORT]>> {
        match self.ask_java("read", &[])? {
            None => Ok(None),
            Some(report) => report[..]
                .try_into()
                .map(Some)
                .map_err(|_| Error::Device(0)),
        }
    }
}

fn text(env: &mut JNIEnv, text: &JString) -> Option<String> {
    env.get_string(text).ok().map(Into::into)
}

fn ceremony_in(env: &mut JNIEnv, folder: &JString) -> Result<Arc<Ceremony>> {
    let folder = text(env, folder).ok_or(Error::Storage)?;
    super::ceremony(Path::new(&folder))
}

fn answer(env: &JNIEnv, text: impl AsRef<str>) -> jstring {
    env.new_string(text)
        .map_or(std::ptr::null_mut(), |s| s.into_raw())
}

fn failure(e: &Error) -> String {
    json!({ "error": e.to_string(), "code": e.code() }).to_string()
}

/// `HardwareKeyNative.status(folder, id)`: one word.
#[no_mangle]
pub extern "system" fn Java_com_workfort_app_HardwareKeyNative_status(
    mut env: JNIEnv,
    _class: JClass,
    folder: JString,
    id: JString,
) -> jstring {
    let id = text(&mut env, &id).ok_or(Error::Rejected("not a request ID"));
    let word = id
        .and_then(|id| RequestId::parse(&id))
        .and_then(|id| Ok(ceremony_in(&mut env, &folder)?.status(&id).code()))
        .unwrap_or_else(|e| e.code());
    answer(&env, word)
}

/// `HardwareKeyNative.prepare(folder, id, key)`: the review as JSON, or an error.
#[no_mangle]
pub extern "system" fn Java_com_workfort_app_HardwareKeyNative_prepare(
    mut env: JNIEnv,
    _class: JClass,
    folder: JString,
    id: JString,
    key: jint,
) -> jstring {
    let id = text(&mut env, &id).ok_or(Error::Rejected("not a request ID"));
    let prepared = id.and_then(|id| RequestId::parse(&id)).and_then(|id| {
        let key = usize::try_from(key).map_err(|_| Error::Rejected("it names no such key"))?;
        ceremony_in(&mut env, &folder)?.prepare(&id, key)
    });
    let json = match prepared {
        Err(e) => failure(&e),
        Ok(prepared) => {
            let handle = NEXT.fetch_add(1, Ordering::Relaxed);
            let review = prepared.review();
            let json = json!({
                "handle": handle,
                "title": review.title,
                "lines": review.lines,
                "keys": review.keys,
                "key": review.key,
                "fido": prepared.uses_fido(),
            });
            let entry = Shown {
                prepared: Some(prepared),
                cancel: Cancel::default(),
            };
            shown().insert(handle, entry);
            json.to_string()
        }
    };
    answer(&env, json)
}

/// `HardwareKeyNative.execute(folder, handle, pin, link, usb)`: called once the
/// person has agreed and the key is connected. `{}` or an error.
#[no_mangle]
pub extern "system" fn Java_com_workfort_app_HardwareKeyNative_execute<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass,
    folder: JString,
    handle: jlong,
    pin: JByteArray,
    link: JObject<'a>,
    usb: jboolean,
) -> jstring {
    let typed = env.convert_byte_array(&pin).map(Zeroizing::new);
    let _ = wipe(&env, &pin);
    let result = (|| {
        let pin = Pin::new(typed.map_err(|_| Error::Rejected("no PIN"))?);
        let ceremony = ceremony_in(&mut env, &folder)?;
        let (prepared, cancel) = {
            let mut shown = shown();
            let entry = shown.get_mut(&handle);
            let entry = entry.ok_or(Error::Stale("it isn't shown any more"))?;
            let prepared = entry.prepared.take();
            let prepared = prepared.ok_or(Error::Stale("it was already used"))?;
            (prepared, entry.cancel.clone())
        };
        let consent = prepared.consent();
        let fido = prepared.uses_fido();
        let link = Link {
            env: &mut env,
            link: &link,
        };
        let go = |device: Device<'_>| ceremony.execute(prepared, consent, device, pin, &cancel);
        match (fido, usb != 0) {
            (true, true) => go(Device::Fido(&mut CtapHid::open(link)?)),
            (true, false) => go(Device::Fido(&mut NfcCtap::open(link)?)),
            (false, true) => go(Device::Piv(&mut Ccid::open(link)?)),
            (false, false) => {
                let mut link = link;
                go(Device::Piv(&mut link))
            }
        }
    })();
    shown().remove(&handle);
    match result {
        Ok(()) => answer(&env, "{}"),
        Err(e) => answer(&env, failure(&e)),
    }
}

/// `HardwareKeyNative.close(folder, handle)`: the person cancelled, or left.
#[no_mangle]
pub extern "system" fn Java_com_workfort_app_HardwareKeyNative_close(
    mut env: JNIEnv,
    _class: JClass,
    folder: JString,
    handle: jlong,
) {
    let prepared = {
        let mut shown = shown();
        let Some(entry) = shown.get_mut(&handle) else {
            return;
        };
        entry.cancel.cancel();
        let prepared = entry.prepared.take();
        // Otherwise `execute` is running and removes it.
        if prepared.is_some() {
            shown.remove(&handle);
        }
        prepared
    };
    if let (Some(prepared), Ok(ceremony)) = (prepared, ceremony_in(&mut env, &folder)) {
        ceremony.dismiss(prepared);
    }
}
