// SPDX-License-Identifier: Apache-2.0

//go:build desktop

// Package webviewtest asks a real window for a permission as the engine does, so that
// a test needs no camera or location service. For tests only.
package webviewtest

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>
#import <WebKit/WebKit.h>

// Stand-ins for WKSecurityOrigin and WKFrameInfo, which only WebKit can make: they have
// what our delegate reads.
@interface WFTestOrigin : NSObject
@property(nonatomic, copy) NSString *protocol;
@property(nonatomic, copy) NSString *host;
@property(nonatomic) NSInteger port;
@end
@implementation WFTestOrigin
@end

@interface WFTestFrame : NSObject
@property(nonatomic, getter=isMainFrame) BOOL mainFrame;
@end
@implementation WFTestFrame
@end

enum { NO_ANSWER, DENIED, PROMPTED, GRANTED };

static int ask(void *window, const char *protocol, const char *host, int port, int main, int devices) {
	WKWebView *view = [(__bridge NSObject *)window valueForKey:@"view"];
	WFTestOrigin *origin = [[WFTestOrigin alloc] init];
	origin.protocol = [NSString stringWithUTF8String:protocol];
	origin.host = [NSString stringWithUTF8String:host];
	origin.port = port;
	WFTestFrame *frame = [[WFTestFrame alloc] init];
	frame.mainFrame = main != 0;
	__block int answer = NO_ANSWER;
	if (@available(macOS 12.0, *)) {
		WKMediaCaptureType types[] = {WKMediaCaptureTypeCamera, WKMediaCaptureTypeMicrophone, WKMediaCaptureTypeCameraAndMicrophone};
		[view.UIDelegate webView:view requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)(id)origin initiatedByFrame:(WKFrameInfo *)(id)frame type:types[devices] decisionHandler:^(WKPermissionDecision decision) {
			answer = decision == WKPermissionDecisionDeny ? DENIED : decision == WKPermissionDecisionPrompt ? PROMPTED : GRANTED;
		}];
	}
	return answer;
}
*/
import "C"

import "unsafe"

// Devices are what a page asks for.
type Devices int

const (
	Camera Devices = iota
	Microphone
	CameraAndMicrophone
)

// Answer is what the window's delegate says.
type Answer int

const (
	None     Answer = C.NO_ANSWER
	Denied   Answer = C.DENIED
	Prompted Answer = C.PROMPTED // WebKit and macOS ask the user
	Granted  Answer = C.GRANTED
)

// AskPermission asks the delegate of a window's WKWebView, for a page or a frame at an
// origin. Call it on the main thread.
func AskPermission(window unsafe.Pointer, protocol, host string, port int, mainFrame bool, devices Devices) Answer {
	p, h := C.CString(protocol), C.CString(host)
	defer C.free(unsafe.Pointer(p))
	defer C.free(unsafe.Pointer(h))
	var main C.int
	if mainFrame {
		main = 1
	}
	return Answer(C.ask(window, p, h, C.int(port), main, C.int(devices)))
}
