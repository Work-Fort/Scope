// SPDX-License-Identifier: Apache-2.0

//go:build desktop

// Package webviewtest asks a real window for a permission as the engine does, so that
// a test needs no camera or location service. For tests only.
package webviewtest

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#import <WebKit/WebKit.h>

static void ask(void *window, int *allowed, int *denied) {
	WKWebView *view = [(__bridge NSObject *)window valueForKey:@"view"];
	WKSecurityOrigin *origin = nil; // our delegate looks at neither
	WKFrameInfo *frame = nil;
	__block int yes = 0, no = 0;
	if (@available(macOS 12.0, *)) {
		for (WKMediaCaptureType type = WKMediaCaptureTypeCamera; type <= WKMediaCaptureTypeCameraAndMicrophone; type++)
			[view.UIDelegate webView:view requestMediaCapturePermissionForOrigin:origin initiatedByFrame:frame type:type decisionHandler:^(WKPermissionDecision decision) {
				if (decision == WKPermissionDecisionDeny) no++; else yes++;
			}];
	}
	*allowed = yes;
	*denied = no;
}
*/
import "C"

import "unsafe"

// AskPermission returns how often the delegate of a window's WKWebView allowed and
// denied camera, microphone, and both. Call it on the main thread.
func AskPermission(window unsafe.Pointer) (allowed, denied int) {
	var a, d C.int
	C.ask(window, &a, &d)
	return int(a), int(d)
}
