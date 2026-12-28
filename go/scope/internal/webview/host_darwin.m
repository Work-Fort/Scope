// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

#include "host_darwin.h"
#include "_cgo_export.h"

static NSString *text(const char *s) { return [NSString stringWithUTF8String:s]; }

// WebKit's switches for features. Not in its public headers: see no_script_paste.
@interface WKPreferences (WFFeatures)
+ (NSArray *)_features;
- (void)_setEnabled:(BOOL)value forFeature:(id)feature;
@end

// no_script_paste makes WebKit refuse a script that reads the clipboard. By default a
// script that runs after a click opens a menu with Paste, and the page's process stands
// still until the user has answered. The user's own Cmd+V doesn't need this. Without the
// switch (before macOS 13.3) WebKit's menu stays: a read still takes the user's choice.
static void no_script_paste(WKPreferences *preferences) {
	if (![WKPreferences respondsToSelector:@selector(_features)] || ![preferences respondsToSelector:@selector(_setEnabled:forFeature:)])
		return;
	for (id feature in [WKPreferences _features]) {
		if ([[feature valueForKey:@"key"] isEqual:@"DOMPasteAccessRequestsEnabled"])
			[preferences _setEnabled:NO forFeature:feature];
	}
}

// WFWindow is one window with its WebView, and all that the WebView may ask.
@interface WFWindow : NSObject <NSWindowDelegate, WKNavigationDelegate, WKUIDelegate>
@property(nonatomic) uintptr_t number;
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *view;
@end

@implementation WFWindow

- (BOOL)allow:(WKNavigationAction *)action {
	NSString *address = action.request.URL.absoluteString ?: @"";
	return wfNavigate(self.number, (char *)address.UTF8String) != 0;
}

- (void)webView:(WKWebView *)view decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
	// Without a target frame it is a new window.
	BOOL allow = [self allow:action];
	decide(allow && action.targetFrame != nil && !action.shouldPerformDownload ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}

// What WebKit can't show would become a download.
- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
	decide(response.canShowMIMEType ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
	return nil;
}

- (void)webView:(WKWebView *)view requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame type:(WKMediaCaptureType)type decisionHandler:(void (^)(WKPermissionDecision))decide API_AVAILABLE(macos(12.0)) {
	decide(WKPermissionDecisionDeny);
}

// The user's own choice of files, for <input type="file">.
- (void)webView:(WKWebView *)view runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))done {
	NSOpenPanel *panel = [NSOpenPanel openPanel];
	panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
	panel.canChooseDirectories = parameters.allowsDirectories;
	[panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse response) {
		done(response == NSModalResponseOK ? panel.URLs : nil);
	}];
}

- (void)windowWillClose:(NSNotification *)notification {
	self.view.navigationDelegate = nil;
	self.view.UIDelegate = nil;
	[self.view stopLoading];
	self.window.delegate = nil;
	self.window.contentView = [[NSView alloc] init]; // ends the page
	self.view = nil;
	wfClosed(self.number);
	CFTypeRef owned = (__bridge CFTypeRef)self; // by wf_open
	dispatch_async(dispatch_get_main_queue(), ^{ CFRelease(owned); });
}

@end

void wf_run(void) {
	@autoreleasepool {
		[NSApplication sharedApplication];
		[NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
	}
	[NSApp run];
}

void wf_quit(void) {
	[NSApp stop:nil];
	// stop takes effect after the next event.
	[NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0 context:nil subtype:0 data1:0 data2:0] atStart:YES];
}

void wf_post(uintptr_t id) {
	dispatch_async(dispatch_get_main_queue(), ^{ wfRun(id); });
}

void *wf_open(uintptr_t id, const char *title, int w, int h, const char *origin, const char *boot_header, const char *boot, const char *script) {
	@autoreleasepool {
		WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
		// A store of its own, in memory: other cookies, other processes.
		configuration.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
		configuration.preferences.javaScriptCanOpenWindowsAutomatically = NO;
		no_script_paste(configuration.preferences);
		// No addScriptMessageHandler and no setURLSchemeHandler: see webview.go.
		[configuration.userContentController addUserScript:[[WKUserScript alloc] initWithSource:text(script) injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];

		WFWindow *out = [[WFWindow alloc] init];
		out.number = id;
		NSRect frame = NSMakeRect(0, 0, w, h);
		out.view = [[WKWebView alloc] initWithFrame:frame configuration:configuration];
		out.view.navigationDelegate = out;
		out.view.UIDelegate = out;
		out.view.allowsLinkPreview = NO;
		if (@available(macOS 13.3, *))
			out.view.inspectable = NO;

		out.window = [[NSWindow alloc] initWithContentRect:frame styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
		out.window.releasedWhenClosed = NO;
		out.window.title = text(title);
		out.window.contentView = out.view;
		out.window.delegate = out;
		[out.window center];
		[out.window makeKeyAndOrderFront:nil];

		NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:text(origin)]];
		[request setValue:text(boot) forHTTPHeaderField:text(boot_header)];
		[out.view loadRequest:request];
		return (void *)CFBridgingRetain(out);
	}
}

void wf_eval(void *window, const char *script) {
	@autoreleasepool {
		[((__bridge WFWindow *)window).view evaluateJavaScript:text(script) completionHandler:nil];
	}
}

void wf_close(void *window) {
	@autoreleasepool {
		[((__bridge WFWindow *)window).window close];
	}
}
