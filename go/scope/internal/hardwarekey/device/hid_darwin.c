// SPDX-License-Identifier: Apache-2.0
//go:build cgo

#include "hid_darwin.h"

#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/hid/IOHIDKeys.h>
#include <IOKit/hid/IOHIDManager.h>
#include <stdlib.h>
#include <string.h>

enum {
	REPORT = 64,
	QUEUE = 256, // Reports nobody reads yet. A message has at most 129.
};

// Only this device is served in this mode, so nothing else runs while waiting.
#define MODE CFSTR("com.workfort.hardware-key")

struct hk_hid {
	IOHIDManagerRef manager; // owns the devices
	IOHIDDeviceRef device;
	CFRunLoopRef loop;
	// Written by IOKit and the callbacks, which only run inside CFRunLoopRunInMode.
	uint8_t buffer[REPORT];
	uint8_t reports[QUEUE][REPORT];
	int first, count;
	int removed;
};

static void on_report(void *context, IOReturn result, void *sender, IOHIDReportType type, uint32_t id, uint8_t *report, CFIndex len) {
	hk_hid *hid = context;
	if (result != kIOReturnSuccess || len <= 0 || hid->count == QUEUE)
		return;
	uint8_t *to = hid->reports[(hid->first + hid->count++) % QUEUE];
	memset(to, 0, REPORT);
	memcpy(to, report, len < REPORT ? (size_t)len : REPORT);
}

static void on_removal(void *context, IOReturn result, void *sender) { ((hk_hid *)context)->removed = 1; }

static CFDictionaryRef fido_usage(void) {
	int page = 0xf1d0, usage = 0x01;
	CFNumberRef numbers[] = {CFNumberCreate(NULL, kCFNumberIntType, &page), CFNumberCreate(NULL, kCFNumberIntType, &usage)};
	const void *names[] = {CFSTR(kIOHIDDeviceUsagePageKey), CFSTR(kIOHIDDeviceUsageKey)};
	CFDictionaryRef matching = CFDictionaryCreate(NULL, names, (const void **)numbers, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFRelease(numbers[0]);
	CFRelease(numbers[1]);
	return matching;
}

// only_device returns a device of its own reference, or says why not.
static int only_device(IOHIDManagerRef manager, IOHIDDeviceRef *device) {
	CFSetRef all = IOHIDManagerCopyDevices(manager);
	CFIndex count = all == NULL ? 0 : CFSetGetCount(all);
	if (count == 1) {
		const void *one = NULL;
		CFSetGetValues(all, &one);
		*device = (IOHIDDeviceRef)CFRetain(one);
	}
	if (all != NULL)
		CFRelease(all);
	return count == 0 ? HK_HID_NONE : count == 1 ? HK_HID_OK : HK_HID_SEVERAL;
}

int hk_hid_open(hk_hid **out) {
	IOHIDManagerRef manager = IOHIDManagerCreate(kCFAllocatorDefault, kIOHIDOptionsTypeNone);
	if (manager == NULL)
		return HK_HID_NO_SERVICE;
	CFDictionaryRef matching = fido_usage();
	IOHIDManagerSetDeviceMatching(manager, matching);
	CFRelease(matching);
	IOHIDDeviceRef device = NULL;
	int found = only_device(manager, &device);
	if (found != HK_HID_OK) {
		CFRelease(manager);
		return found;
	}
	IOReturn opened = IOHIDDeviceOpen(device, kIOHIDOptionsTypeNone);
	if (opened != kIOReturnSuccess) {
		CFRelease(device);
		CFRelease(manager);
		if (opened == kIOReturnNotPrivileged || opened == kIOReturnNotPermitted)
			return HK_HID_NOT_PERMITTED;
		return opened == kIOReturnExclusiveAccess ? HK_HID_IN_USE : HK_HID_LOST;
	}
	hk_hid *hid = calloc(1, sizeof(hk_hid));
	if (hid == NULL)
		abort();
	hid->manager = manager;
	hid->device = device;
	hid->loop = CFRunLoopGetCurrent();
	IOHIDDeviceRegisterInputReportCallback(device, hid->buffer, REPORT, on_report, hid);
	IOHIDDeviceRegisterRemovalCallback(device, on_removal, hid);
	IOHIDDeviceScheduleWithRunLoop(device, hid->loop, MODE);
	*out = hid;
	return HK_HID_OK;
}

int hk_hid_write(hk_hid *hid, const uint8_t *report) {
	// These keys don't use report numbers, so it is 0 and not part of the buffer.
	return IOHIDDeviceSetReport(hid->device, kIOHIDReportTypeOutput, 0, report, REPORT) == kIOReturnSuccess;
}

static int next(hk_hid *hid, uint8_t *report) {
	if (hid->count == 0)
		return 0;
	uint8_t *from = hid->reports[hid->first];
	memcpy(report, from, REPORT);
	memset(from, 0, REPORT);
	hid->first = (hid->first + 1) % QUEUE;
	hid->count--;
	return 1;
}

int hk_hid_read(hk_hid *hid, uint8_t *report) {
	if (next(hid, report))
		return 1;
	CFRunLoopRunResult ran = CFRunLoopRunInMode(MODE, 0.1, true);
	if (next(hid, report))
		return 1;
	// Without a device to serve, the run loop returns at once.
	if (hid->removed || (ran != kCFRunLoopRunTimedOut && ran != kCFRunLoopRunHandledSource))
		return -1;
	return 0;
}

void hk_hid_close(hk_hid *hid) {
	// After this IOKit has no pointer to hid any more.
	IOHIDDeviceRegisterInputReportCallback(hid->device, hid->buffer, REPORT, NULL, NULL);
	IOHIDDeviceRegisterRemovalCallback(hid->device, NULL, NULL);
	IOHIDDeviceUnscheduleFromRunLoop(hid->device, hid->loop, MODE);
	IOHIDDeviceClose(hid->device, kIOHIDOptionsTypeNone);
	CFRelease(hid->device);
	CFRelease(hid->manager);
	memset(hid, 0, sizeof(*hid));
	free(hid);
}
