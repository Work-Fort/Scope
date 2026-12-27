// SPDX-License-Identifier: Apache-2.0
//! FIDO keys on USB through IOKit. macOS lets every program of the person at the
//! machine use them. `ASAuthorization` can't stand in: it only takes RP IDs that
//! are domain names tied to the app.

use std::collections::VecDeque;
use std::ffi::c_void;
use std::ptr;

use core_foundation::base::{kCFAllocatorDefault, CFIndex, CFRetain, CFType, TCFType};
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::runloop::{
    kCFRunLoopRunHandledSource, kCFRunLoopRunTimedOut, CFRunLoopGetCurrent, CFRunLoopRef,
    CFRunLoopRunInMode,
};
use core_foundation::set::{CFSetGetCount, CFSetGetValues, CFSetRef};
use core_foundation::string::{CFString, CFStringRef};

use crate::ctap_hid::{HidReports, REPORT};
use crate::{Error, Result};

const POLL_SECONDS: f64 = 0.1;
/// Reports nobody reads yet. A message has at most 129.
const MAX_QUEUE: usize = 256;

type Object = *mut c_void;
type IoReturn = i32;
type ReportCallback = extern "C" fn(*mut c_void, IoReturn, *mut c_void, u32, u32, *mut u8, CFIndex);
type RemovalCallback = extern "C" fn(*mut c_void, IoReturn, *mut c_void);

const OUTPUT_REPORT: u32 = 1;
const NOT_PRIVILEGED: u32 = 0xe000_02c1;
const EXCLUSIVE_ACCESS: u32 = 0xe000_02c5;
const NOT_PERMITTED: u32 = 0xe000_02e2;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOHIDManagerCreate(allocator: *const c_void, options: u32) -> Object;
    fn IOHIDManagerSetDeviceMatching(manager: Object, matching: CFDictionaryRef);
    fn IOHIDManagerCopyDevices(manager: Object) -> CFSetRef;
    fn IOHIDDeviceOpen(device: Object, options: u32) -> IoReturn;
    fn IOHIDDeviceClose(device: Object, options: u32) -> IoReturn;
    fn IOHIDDeviceScheduleWithRunLoop(device: Object, run_loop: CFRunLoopRef, mode: CFStringRef);
    fn IOHIDDeviceUnscheduleFromRunLoop(device: Object, run_loop: CFRunLoopRef, mode: CFStringRef);
    fn IOHIDDeviceRegisterInputReportCallback(
        device: Object,
        report: *mut u8,
        len: CFIndex,
        callback: Option<ReportCallback>,
        context: *mut c_void,
    );
    fn IOHIDDeviceRegisterRemovalCallback(
        device: Object,
        callback: Option<RemovalCallback>,
        context: *mut c_void,
    );
    fn IOHIDDeviceSetReport(
        device: Object,
        kind: u32,
        id: CFIndex,
        report: *const u8,
        len: CFIndex,
    ) -> IoReturn;
}

/// Written by IOKit and the callbacks, which only run inside
/// `CFRunLoopRunInMode`. Behind a raw pointer, because IOKit holds one too.
struct Inbox {
    buffer: [u8; REPORT],
    reports: VecDeque<[u8; REPORT]>,
    removed: bool,
}

/// Stays on the thread that opened it: the raw pointers make it `!Send`.
pub struct Hid {
    device: CFType,
    // Owns the devices.
    _manager: CFType,
    inbox: *mut Inbox,
    run_loop: CFRunLoopRef,
    /// Only this device is served in it, so nothing else runs while waiting.
    mode: CFString,
}

/// Opens the only FIDO key. With several, the person has to unplug the others.
pub fn open() -> Result<Hid> {
    let number = |name: &str, value: i32| {
        let name = CFString::new(name);
        (name.as_CFType(), CFNumber::from(value).as_CFType())
    };
    let matching = CFDictionary::from_CFType_pairs(&[
        number("DeviceUsagePage", 0xf1d0),
        number("DeviceUsage", 0x01),
    ]);
    // SAFETY: a new manager, owned by `manager` from here on.
    let manager = unsafe {
        let manager = IOHIDManagerCreate(kCFAllocatorDefault, 0);
        if manager.is_null() {
            return Err(Error::Unsupported("the system's HID service"));
        }
        IOHIDManagerSetDeviceMatching(manager, matching.as_concrete_TypeRef());
        CFType::wrap_under_create_rule(manager)
    };
    let device = only_device(&manager)?;

    // SAFETY: a valid device.
    let opened = unsafe { IOHIDDeviceOpen(device.as_CFTypeRef().cast_mut(), 0) };
    match opened as u32 {
        0 => {}
        NOT_PRIVILEGED | NOT_PERMITTED => return Err(Error::NoPermission),
        EXCLUSIVE_ACCESS => return Err(Error::Unsupported("the key is in use by another program")),
        _ => return Err(Error::Removed),
    }
    let hid = Hid {
        device,
        _manager: manager,
        inbox: Box::into_raw(Box::new(Inbox {
            buffer: [0; REPORT],
            reports: VecDeque::new(),
            removed: false,
        })),
        // SAFETY: every thread has a run loop.
        run_loop: unsafe { CFRunLoopGetCurrent() },
        mode: CFString::new("com.workfort.hardware-key"),
    };
    // SAFETY: the inbox lives until `drop` has ended the callbacks.
    unsafe {
        IOHIDDeviceRegisterInputReportCallback(
            hid.raw(),
            ptr::addr_of_mut!((*hid.inbox).buffer).cast(),
            REPORT as CFIndex,
            Some(on_report),
            hid.inbox.cast(),
        );
        IOHIDDeviceRegisterRemovalCallback(hid.raw(), Some(on_removal), hid.inbox.cast());
        IOHIDDeviceScheduleWithRunLoop(hid.raw(), hid.run_loop, hid.mode.as_concrete_TypeRef());
    }
    Ok(hid)
}

fn only_device(manager: &CFType) -> Result<CFType> {
    // SAFETY: a valid manager; the set is ours, and null if there is no device.
    unsafe {
        let set = IOHIDManagerCopyDevices(manager.as_CFTypeRef().cast_mut());
        if set.is_null() {
            return Err(Error::NoDevice);
        }
        let owned = CFType::wrap_under_create_rule(set.cast());
        match CFSetGetCount(set) {
            0 => Err(Error::NoDevice),
            1 => {
                let mut device = ptr::null();
                CFSetGetValues(set, &mut device);
                let device = CFType::wrap_under_create_rule(CFRetain(device));
                drop(owned);
                Ok(device)
            }
            _ => Err(Error::Unsupported("more than one key at a time")),
        }
    }
}

extern "C" fn on_report(
    inbox: *mut c_void,
    result: IoReturn,
    _: *mut c_void,
    _: u32,
    _: u32,
    report: *mut u8,
    len: CFIndex,
) {
    let len = usize::try_from(len).unwrap_or(0).min(REPORT);
    if result != 0 || len == 0 {
        return;
    }
    let mut copy = [0; REPORT];
    // SAFETY: IOKit passes `len` valid bytes and the inbox registered with it.
    // Nothing else uses the inbox while the run loop runs.
    unsafe {
        ptr::copy_nonoverlapping(report, copy.as_mut_ptr(), len);
        let reports = &mut (*inbox.cast::<Inbox>()).reports;
        if reports.len() < MAX_QUEUE {
            reports.push_back(copy);
        }
    }
}

extern "C" fn on_removal(inbox: *mut c_void, _: IoReturn, _: *mut c_void) {
    // SAFETY: as in `on_report`.
    unsafe { (*inbox.cast::<Inbox>()).removed = true };
}

impl Hid {
    fn raw(&self) -> Object {
        self.device.as_CFTypeRef().cast_mut()
    }

    fn next(&mut self) -> Option<[u8; REPORT]> {
        // SAFETY: the callbacks only run inside `CFRunLoopRunInMode`, not now.
        unsafe { (*self.inbox).reports.pop_front() }
    }
}

impl HidReports for Hid {
    fn write(&mut self, report: &[u8; REPORT]) -> Result<()> {
        // SAFETY: an open device and a buffer of the length given. These keys
        // don't use report numbers, so it is 0 and not part of the buffer.
        let sent = unsafe {
            IOHIDDeviceSetReport(
                self.raw(),
                OUTPUT_REPORT,
                0,
                report.as_ptr(),
                REPORT as CFIndex,
            )
        };
        if sent == 0 {
            Ok(())
        } else {
            Err(Error::Removed)
        }
    }

    fn read(&mut self) -> Result<Option<[u8; REPORT]>> {
        if let Some(report) = self.next() {
            return Ok(Some(report));
        }
        // SAFETY: this thread's run loop, in a mode of our own.
        let ran = unsafe { CFRunLoopRunInMode(self.mode.as_concrete_TypeRef(), POLL_SECONDS, 1) };
        if let Some(report) = self.next() {
            return Ok(Some(report));
        }
        // SAFETY: as in `next`.
        let removed = unsafe { (*self.inbox).removed };
        // Without a device to serve, the run loop returns at once.
        if removed || (ran != kCFRunLoopRunTimedOut && ran != kCFRunLoopRunHandledSource) {
            return Err(Error::Removed);
        }
        Ok(None)
    }
}

impl Drop for Hid {
    fn drop(&mut self) {
        // SAFETY: on the thread that opened it. After this IOKit has no pointer
        // to the inbox any more.
        unsafe {
            let buffer = ptr::addr_of_mut!((*self.inbox).buffer).cast();
            IOHIDDeviceRegisterInputReportCallback(
                self.raw(),
                buffer,
                REPORT as CFIndex,
                None,
                ptr::null_mut(),
            );
            IOHIDDeviceRegisterRemovalCallback(self.raw(), None, ptr::null_mut());
            IOHIDDeviceUnscheduleFromRunLoop(
                self.raw(),
                self.run_loop,
                self.mode.as_concrete_TypeRef(),
            );
            IOHIDDeviceClose(self.raw(), 0);
            drop(Box::from_raw(self.inbox));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Goes through IOKit for real. Holds with and without a key.
    #[test]
    fn says_what_is_missing() {
        match open().map(drop) {
            Err(Error::NoDevice | Error::NoPermission | Error::Unsupported(_)) | Ok(()) => {}
            Err(other) => panic!("{other:?}"),
        }
    }
}
