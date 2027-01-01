// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

#include "host_darwin.h"
#include "_cgo_export.h"

static NSString *text(const char *s) { return [NSString stringWithUTF8String:s]; }

#ifndef WF_APP_STORE // see appstore_darwin.go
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
#else
static void no_script_paste(WKPreferences *preferences) {}
#endif

// WFWindow is one window with its WebView, and all that the WebView may ask.
@interface WFWindow : NSObject <NSWindowDelegate, WKNavigationDelegate, WKUIDelegate>
@property(nonatomic) uintptr_t number;
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) WKWebView *view;
@property(nonatomic, copy) NSString *preview; // host:port of the page's previews, or ""
@property(nonatomic, copy) NSString *previewKey;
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

// Lets the page's own previews in, without which their server answers nobody: see
// loopback.Previews. Only that server's address gets the key, once for each answer.
- (void)webView:(WKWebView *)view didReceiveAuthenticationChallenge:(NSURLAuthenticationChallenge *)challenge completionHandler:(void (^)(NSURLSessionAuthChallengeDisposition, NSURLCredential *))done {
	NSURLProtectionSpace *space = challenge.protectionSpace;
	NSString *host = [NSString stringWithFormat:@"%@:%ld", space.host, (long)space.port];
	if (!self.preview.length || space.isProxy || ![space.authenticationMethod isEqualToString:NSURLAuthenticationMethodHTTPBasic] || ![host isEqualToString:self.preview]) {
		done(NSURLSessionAuthChallengePerformDefaultHandling, nil);
		return;
	}
	if (challenge.previousFailureCount > 0) {
		done(NSURLSessionAuthChallengeCancelAuthenticationChallenge, nil);
		return;
	}
	done(NSURLSessionAuthChallengeUseCredential, [NSURLCredential credentialWithUser:@"preview" password:self.previewKey persistence:NSURLCredentialPersistenceForSession]);
}

// What WebKit can't show would become a download.
- (void)webView:(WKWebView *)view decidePolicyForNavigationResponse:(WKNavigationResponse *)response decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
	decide(response.canShowMIMEType ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)view createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)action windowFeatures:(WKWindowFeatures *)features {
	return nil;
}

// The camera only, and for the page itself: WebKit and macOS then ask the user.
- (void)webView:(WKWebView *)view requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)origin initiatedByFrame:(WKFrameInfo *)frame type:(WKMediaCaptureType)type decisionHandler:(void (^)(WKPermissionDecision))decide API_AVAILABLE(macos(12.0)) {
	if (type != WKMediaCaptureTypeCamera || !frame.isMainFrame) {
		decide(WKPermissionDecisionDeny);
		return;
	}
	NSString *address = [NSString stringWithFormat:@"%@://%@:%ld", origin.protocol, origin.host, (long)origin.port];
	decide(wfCamera(self.number, (char *)address.UTF8String) ? WKPermissionDecisionPrompt : WKPermissionDecisionDeny);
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

// The close button only: wf_close goes on without asking.
- (BOOL)windowShouldClose:(NSWindow *)window {
	if (!wfClosing(self.number))
		return YES;
	[window orderOut:nil];
	return NO;
}

- (void)report {
	if (self.window.miniaturized)
		return;
	NSRect r = [self.window contentRectForFrameRect:self.window.frame];
	wfMoved(self.number, (int)r.origin.x, (int)r.origin.y, (int)r.size.width, (int)r.size.height, self.window.zoomed);
}

- (void)windowDidBecomeKey:(NSNotification *)notification { wfFocused(self.number); }
- (void)windowDidMove:(NSNotification *)notification { [self report]; }
- (void)windowDidEndLiveResize:(NSNotification *)notification { [self report]; }
- (void)windowDidResize:(NSNotification *)notification {
	if (!self.window.inLiveResize)
		[self report];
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

// WFApp is what the Dock and the menu ask of the application.
@interface WFApp : NSObject <NSApplicationDelegate>
@end

@implementation WFApp
- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
	wfReopened();
	return NO;
}
// Go ends the application: it has a server and a database to close.
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
	wfQuitAsked();
	return NSTerminateCancel;
}
@end

static WFApp *delegate;

static NSMenu *submenu(NSMenu *bar, NSString *title) {
	NSMenuItem *item = [bar addItemWithTitle:title action:nil keyEquivalent:@""];
	item.submenu = [[NSMenu alloc] initWithTitle:title];
	return item.submenu;
}

// Without a menu Cmd+C, Cmd+V and Cmd+Q do nothing.
static NSMenu *menu(void) {
	NSMenu *bar = [[NSMenu alloc] init];
	NSMenu *app = submenu(bar, @"WorkFort");
	[app addItemWithTitle:@"Hide WorkFort" action:@selector(hide:) keyEquivalent:@"h"];
	[app addItem:[NSMenuItem separatorItem]];
	[app addItemWithTitle:@"Quit WorkFort" action:@selector(terminate:) keyEquivalent:@"q"];
	NSMenu *edit = submenu(bar, @"Edit");
	[edit addItemWithTitle:@"Undo" action:@selector(undo:) keyEquivalent:@"z"];
	[edit addItemWithTitle:@"Redo" action:@selector(redo:) keyEquivalent:@"Z"];
	[edit addItem:[NSMenuItem separatorItem]];
	[edit addItemWithTitle:@"Cut" action:@selector(cut:) keyEquivalent:@"x"];
	[edit addItemWithTitle:@"Copy" action:@selector(copy:) keyEquivalent:@"c"];
	[edit addItemWithTitle:@"Paste" action:@selector(paste:) keyEquivalent:@"v"];
	[edit addItemWithTitle:@"Select All" action:@selector(selectAll:) keyEquivalent:@"a"];
	NSMenu *window = submenu(bar, @"Window");
	[window addItemWithTitle:@"Minimize" action:@selector(performMiniaturize:) keyEquivalent:@"m"];
	[window addItemWithTitle:@"Close" action:@selector(performClose:) keyEquivalent:@"w"];
	return bar;
}

void wf_run(void) {
	@autoreleasepool {
		[NSApplication sharedApplication];
		[NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
		delegate = [[WFApp alloc] init];
		NSApp.delegate = delegate;
		NSApp.mainMenu = menu();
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

void *wf_open(uintptr_t id, const char *title, wf_look look, const char *origin, const char *boot_header, const char *boot, const char *script, const char *preview, const char *preview_key, const char *preview_script) {
	@autoreleasepool {
		WKWebViewConfiguration *configuration = [[WKWebViewConfiguration alloc] init];
		// A store of its own, in memory: other cookies, other processes.
		configuration.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
		configuration.preferences.javaScriptCanOpenWindowsAutomatically = NO;
		no_script_paste(configuration.preferences);
		// No addScriptMessageHandler and no setURLSchemeHandler: see webview.go.
		[configuration.userContentController addUserScript:[[WKUserScript alloc] initWithSource:text(script) injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
		if (*preview)
			[configuration.userContentController addUserScript:[[WKUserScript alloc] initWithSource:text(preview_script) injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO]];

		WFWindow *out = [[WFWindow alloc] init];
		out.number = id;
		out.preview = text(preview);
		out.previewKey = text(preview_key);
		NSRect frame = NSMakeRect(0, 0, look.w, look.h);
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
		if (look.min_w > 0 && look.min_h > 0)
			out.window.contentMinSize = NSMakeSize(look.min_w, look.min_h);
		[out.window center];
		if (look.placed) {
			NSRect place = [out.window frameRectForContentRect:NSMakeRect(look.x, look.y, look.w, look.h)];
			for (NSScreen *screen in NSScreen.screens) // a screen may be gone since
				if (NSIntersectsRect(screen.visibleFrame, place)) {
					[out.window setFrame:place display:NO];
					break;
				}
		}
		if (look.maximized && !out.window.zoomed)
			[out.window zoom:nil];
		if (look.background && !look.hidden)
			[out.window orderFrontRegardless]; // in front, without the keyboard
		else if (!look.hidden)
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

void wf_show(void *window) {
	@autoreleasepool {
		NSWindow *w = ((__bridge WFWindow *)window).window;
		if (w.miniaturized)
			[w deminiaturize:nil];
		[NSApp activateIgnoringOtherApps:YES];
		[w makeKeyAndOrderFront:nil];
	}
}

void wf_hide(void *window) {
	@autoreleasepool {
		[((__bridge WFWindow *)window).window orderOut:nil];
	}
}

// wf_pick asks for one folder, or for any number of files.
void wf_pick(const char *title, int folder) {
	@autoreleasepool {
		NSOpenPanel *panel = [NSOpenPanel openPanel];
		panel.message = text(title);
		panel.canChooseFiles = !folder;
		panel.canChooseDirectories = !!folder;
		panel.canCreateDirectories = !!folder;
		panel.allowsMultipleSelection = !folder;
		[panel beginWithCompletionHandler:^(NSModalResponse response) {
			if (response == NSModalResponseOK)
				for (NSURL *url in panel.URLs)
					wfPicked((char *)url.fileSystemRepresentation);
			wfPicked(NULL);
		}];
	}
}

void wf_set_title(void *window, const char *title) {
	@autoreleasepool {
		((__bridge WFWindow *)window).window.title = [NSString stringWithUTF8String:title] ?: @"WorkFort";
	}
}

void wf_resize(void *window, int width, int height) {
	@autoreleasepool {
		NSWindow *w = ((__bridge WFWindow *)window).window;
		if (w.zoomed || (w.styleMask & NSWindowStyleMaskFullScreen))
			return;
		// The top edge stays: AppKit counts from the bottom.
		NSRect old = w.frame, now = [w frameRectForContentRect:NSMakeRect(0, 0, width, height)];
		now.origin = NSMakePoint(old.origin.x, NSMaxY(old) - now.size.height);
		[w setFrame:[w constrainFrameRect:now toScreen:w.screen] display:YES];
	}
}

void wf_reload(void *window) {
	@autoreleasepool {
		[((__bridge WFWindow *)window).view reload];
	}
}

// wf_status: 1 visible, 2 minimised, 4 with the keyboard.
int wf_status(void *window) {
	NSWindow *w = ((__bridge WFWindow *)window).window;
	return (w.visible || w.miniaturized ? 1 : 0) | (w.miniaturized ? 2 : 0) | (w.keyWindow && NSApp.active ? 4 : 0);
}

void wf_attention(int on) {
	static NSInteger request = 0;
	if (request)
		[NSApp cancelUserAttentionRequest:request];
	request = on ? [NSApp requestUserAttention:NSCriticalRequest] : 0;
}
