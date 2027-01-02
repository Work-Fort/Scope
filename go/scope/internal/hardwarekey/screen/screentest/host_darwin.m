// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#import <Cocoa/Cocoa.h>

#include "screentest.h"

// find returns the first view of this class below v, with this text if there is one.
static id find(NSView *v, Class class, NSString *text) {
	if ([v isKindOfClass:class]) {
		if (text == nil)
			return v;
		NSString *own = [v isKindOfClass:NSButton.class] ? ((NSButton *)v).title : ((NSControl *)v).stringValue;
		if ([own isEqualToString:text])
			return v;
	}
	for (NSView *child in v.subviews) {
		id found = find(child, class, text);
		if (found != nil)
			return found;
	}
	return nil;
}

static int use(NSString *title, int what, NSString *text, int number) {
	NSWindow *w = nil;
	for (NSWindow *each in NSApp.windows)
		if (each.visible && [each.title isEqualToString:title])
			w = each;
	if (w == nil)
		return 0;
	NSView *v = w.contentView;
	switch (what) {
	case IS_OPEN:
		return 1;
	case SHOWS:
		return find(v, NSTextField.class, text) != nil;
	case IS_ENABLED:
		return ((NSButton *)find(v, NSButton.class, text)).enabled;
	case CLICK: {
		NSButton *b = find(v, NSButton.class, text);
		return b != nil && [NSApp sendAction:b.action to:b.target from:b];
	}
	case TYPE_PIN: {
		NSSecureTextField *f = find(v, NSSecureTextField.class, nil);
		f.stringValue = text;
		[f.delegate controlTextDidChange:[NSNotification notificationWithName:NSControlTextDidChangeNotification object:f]];
		return f != nil;
	}
	case CHOOSE: {
		NSPopUpButton *b = find(v, NSPopUpButton.class, nil);
		[b selectItemAtIndex:number];
		return b != nil && [NSApp sendAction:b.action to:b.target from:b];
	}
	case CLOSE_WINDOW:
		[w performClose:nil];
		return 1;
	case IS_WORKING:
		return find(v, NSProgressIndicator.class, nil) != nil;
	case SAVE: {
		NSBitmapImageRep *picture = [v bitmapImageRepForCachingDisplayInRect:v.bounds];
		[v cacheDisplayInRect:v.bounds toBitmapImageRep:picture];
		return [[picture representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:text atomically:NO];
	}
	}
	return 0;
}

int hkt_do(const char *window, int what, const char *text, int number) {
	__block int result = 0;
	NSString *title = @(window), *t = @(text);
	dispatch_sync(dispatch_get_main_queue(), ^{ result = use(title, what, t, number); });
	return result;
}

int hkt_run(void) {
	[NSApplication sharedApplication];
	[NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
	[NSApp run];
	return 1;
}

void hkt_quit(void) {
	dispatch_async(dispatch_get_main_queue(), ^{
		[NSApp stop:nil];
		// The loop looks at it only after an event.
		[NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined location:NSZeroPoint modifierFlags:0 timestamp:0
		                                windowNumber:0 context:nil subtype:0 data1:0 data2:0]
		         atStart:YES];
	});
}
