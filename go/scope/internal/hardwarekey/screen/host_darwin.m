// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#import <Cocoa/Cocoa.h>

#include "_cgo_export.h"

// A click or key press meant for something else can't agree this soon.
static const NSTimeInterval PAUSE = 1;
static const CGFloat WIDTH = 560, MARGIN = 20, NAMES = 140, ROW_GAP = 8, APART = 16, FIELD = 26, BUTTON = 32, BAR = 20, PART_GAP = 12;
static const CGFloat VALUES = 560 - 3 * 20 - 140;
static const CGFloat MAX_DETAILS = 480; // so that the whole window fits on a screen with 768 lines
static const CGFloat BRIEF_DETAILS = 260;

static NSString *text(const char *s) { return [NSString stringWithUTF8String:s] ?: @""; }

// HKReview is a review being put together.
@interface HKReview : NSObject
@property(nonatomic, copy) NSString *title, *agree, *intro, *keyLabel, *pinLabel, *pinHint;
@property(nonatomic) BOOL brief;
@property(nonatomic, strong) NSMutableArray<NSString *> *names, *values, *keys;
@property(nonatomic, strong) NSMutableArray<NSNumber *> *codes, *aparts; // of each line: whether its value is monospaced, and whether it has more space above
@end

@implementation HKReview
@end

// HKWindow is one window. It hears what the person does and passes it on, once.
@interface HKWindow : NSObject <NSWindowDelegate, NSTextFieldDelegate>
@property(nonatomic) uintptr_t number;
@property(nonatomic) NSInteger key;
@property(nonatomic) BOOL ready, answered, isMessage;
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) NSButton *accept, *close;
@property(nonatomic, strong) NSPopUpButton *list;
@property(nonatomic, strong) NSSecureTextField *pin;
@end

static NSMutableDictionary<NSNumber *, HKWindow *> *windows; // on the main thread

@implementation HKWindow

// Without a PIN field only the pause counts.
- (BOOL)agreeable {
	return self.ready && (self.pin == nil || self.pin.stringValue.length > 0);
}

- (void)update {
	self.accept.enabled = [self agreeable];
}

- (void)pauseIsOver {
	self.ready = YES;
	[self update];
}

- (void)controlTextDidChange:(NSNotification *)notification {
	[self update];
}

- (void)end {
	[NSObject cancelPreviousPerformRequestsWithTarget:self];
	self.window.delegate = nil;
	self.pin.delegate = nil;
	[self.window close];
	[windows removeObjectForKey:@(self.number)];
}

- (void)answer:(int)what key:(NSInteger)key {
	if (self.answered)
		return;
	self.answered = YES;
	if (what == HK_AGREED) {
		const char *pin = self.pin.stringValue.UTF8String ?: "";
		hkAnswered(self.number, what, (int)key, (char *)pin, (int)strlen(pin));
	} else {
		hkAnswered(self.number, what, (int)key, NULL, 0);
	}
	self.pin.stringValue = @"";
	if (self.isMessage) {
		self.close.enabled = NO; // hk_close ends it
		return;
	}
	[self.window orderOut:nil];
	// Not from inside one of its own actions.
	dispatch_async(dispatch_get_main_queue(), ^{ [self end]; });
}

- (void)accept:(id)sender {
	if ([self agreeable])
		[self answer:HK_AGREED key:self.key];
}

- (void)close:(id)sender {
	[self answer:HK_CLOSED key:0];
}

- (void)otherKey:(id)sender {
	NSInteger chosen = self.list.indexOfSelectedItem;
	if (chosen >= 0 && chosen != self.key)
		[self answer:HK_OTHER_KEY key:chosen];
}

- (BOOL)windowShouldClose:(NSWindow *)window {
	[self answer:HK_CLOSED key:0];
	return NO;
}

@end

// label is plain text that wraps: markup in a request stays visible as such.
static NSTextField *label(NSString *text, CGFloat width, BOOL dim, BOOL code, CGFloat *height) {
	NSTextField *l = [NSTextField wrappingLabelWithString:text];
	// Words that are too long are broken, without a hyphen.
	l.lineBreakMode = NSLineBreakByWordWrapping;
	if (dim)
		l.textColor = NSColor.secondaryLabelColor;
	if (code)
		l.font = [NSFont monospacedSystemFontOfSize:NSFont.systemFontSize weight:NSFontWeightRegular];
	*height = ceil([l.cell cellSizeForBounds:NSMakeRect(0, 0, width, 10000)].height);
	return l;
}

// place puts a view in a parent whose y axis points up; y counts from the top.
static void place(NSView *parent, NSView *view, CGFloat x, CGFloat y, CGFloat width, CGFloat height) {
	view.frame = NSMakeRect(x, parent.frame.size.height - y - height, width, height);
	[parent addSubview:view];
}

// details is the rows of the review. Only they scroll.
static NSScrollView *details(HKReview *r) {
	NSMutableArray<NSArray *> *rows = [NSMutableArray array];
	CGFloat all = 2 * MARGIN - ROW_GAP;
	for (NSUInteger i = 0; i < r.names.count; i++) {
		CGFloat a, b;
		NSTextField *name = label(r.names[i], NAMES, YES, NO, &a), *value = label(r.values[i], VALUES, NO, r.codes[i].boolValue, &b);
		[rows addObject:@[name, value, @(a), @(b)]];
		all += MAX(a, b) + ROW_GAP + (r.aparts[i].boolValue ? APART : 0);
	}
	NSView *content = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, WIDTH, all)];
	CGFloat y = MARGIN;
	for (NSUInteger i = 0; i < rows.count; i++) {
		NSArray *row = rows[i];
		if (r.aparts[i].boolValue)
			y += APART;
		CGFloat a = [row[2] doubleValue], b = [row[3] doubleValue];
		place(content, row[0], MARGIN, y, NAMES, a);
		place(content, row[1], 2 * MARGIN + NAMES, y, VALUES, b);
		y += MAX(a, b) + ROW_GAP;
	}
	CGFloat shown = MIN(all, r.brief ? BRIEF_DETAILS : MAX_DETAILS);
	NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:NSMakeRect(0, 0, WIDTH, shown)];
	scroll.scrollerStyle = NSScrollerStyleLegacy; // always visible if there is more to read
	scroll.hasVerticalScroller = all > shown;
	scroll.documentView = content;
	[content scrollPoint:NSMakePoint(0, all)];
	return scroll;
}

// make returns a window with an empty content view of this size.
static HKWindow *make(uintptr_t number, NSString *title, CGFloat width, CGFloat height) {
	HKWindow *w = [HKWindow new];
	w.number = number;
	w.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, width, height)
	                                       styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
	                                         backing:NSBackingStoreBuffered
	                                           defer:NO];
	w.window.releasedWhenClosed = NO;
	w.window.title = [title stringByAppendingString:@" - WorkFort"];
	w.window.delegate = w;
	w.window.contentView = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, width, height)];
	return w;
}

// button adds one at the bottom, left of right, which it moves.
static NSButton *button(HKWindow *w, NSString *title, SEL action, NSString *key, CGFloat *right) {
	NSButton *b = [NSButton buttonWithTitle:title target:w action:action];
	b.keyEquivalent = key;
	[b sizeToFit];
	CGFloat width = MAX(b.frame.size.width, 88);
	*right -= width;
	NSView *content = w.window.contentView;
	place(content, b, *right, content.frame.size.height - MARGIN - BUTTON, width, BUTTON);
	*right -= 8;
	return b;
}

static void show(HKWindow *w, BOOL front) {
	if (windows == nil)
		windows = [NSMutableDictionary dictionary];
	windows[@(w.number)] = w; // AppKit holds it weakly
	[w.window center];
	if (front) {
		[w.window makeKeyAndOrderFront:nil];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
		[NSApplication.sharedApplication activateIgnoringOtherApps:YES]; // its successor needs macOS 14
#pragma clang diagnostic pop
	} else {
		[w.window orderFrontRegardless]; // someone may be typing elsewhere
	}
}

hk_review *hk_review_new(const char *title, const char *agree, int brief, const char *intro, const char *key_label, const char *pin_label, const char *pin_hint) {
	HKReview *r = [HKReview new];
	r.title = text(title);
	r.agree = text(agree);
	r.brief = brief != 0;
	r.intro = text(intro);
	r.keyLabel = text(key_label);
	r.pinLabel = text(pin_label);
	r.pinHint = text(pin_hint);
	r.names = [NSMutableArray array];
	r.values = [NSMutableArray array];
	r.keys = [NSMutableArray array];
	r.codes = [NSMutableArray array];
	r.aparts = [NSMutableArray array];
	return (hk_review *)CFBridgingRetain(r);
}

void hk_review_line(hk_review *review, const char *name, const char *value, int code, int apart) {
	HKReview *r = (__bridge HKReview *)(void *)review;
	[r.names addObject:text(name)];
	[r.values addObject:text(value)];
	[r.codes addObject:@(code != 0)];
	[r.aparts addObject:@(apart != 0)];
}

void hk_review_key(hk_review *review, const char *key) { [((__bridge HKReview *)(void *)review).keys addObject:text(key)]; }

static void ask(uintptr_t number, HKReview *r, int key, BOOL asks_pin, BOOL front) {
	NSScrollView *scroll = details(r);
	CGFloat shown = scroll.frame.size.height, x = 2 * MARGIN + NAMES, top = 0, height;
	NSTextField *intro = nil;
	if (r.intro.length > 0) {
		intro = label(r.intro, WIDTH - 2 * MARGIN, NO, NO, &height);
		top = MARGIN + height;
	}
	CGFloat fields = ((r.keys.count > 0) + asks_pin) * (FIELD + ROW_GAP), hintHeight = 0;
	NSTextField *hint = nil;
	if (asks_pin) {
		hint = label(r.pinHint, VALUES, YES, NO, &hintHeight);
		fields += hintHeight + ROW_GAP;
	}
	HKWindow *w = make(number, r.title, WIDTH, top + shown + MARGIN + fields + BUTTON + 2 * MARGIN);
	w.key = key;
	NSView *content = w.window.contentView;
	if (intro != nil)
		place(content, intro, MARGIN, MARGIN, WIDTH - 2 * MARGIN, top - MARGIN);
	place(content, scroll, 0, top, WIDTH, shown);
	CGFloat y = top + shown + MARGIN;

	if (r.keys.count > 0) {
		NSTextField *name = label(r.keyLabel, NAMES, YES, NO, &height);
		place(content, name, MARGIN, y + 4, NAMES, height);
		w.list = [[NSPopUpButton alloc] initWithFrame:NSZeroRect pullsDown:NO];
		for (NSString *k in r.keys) // not addItemWithTitle: of the button, which drops an earlier equal title
			[w.list.menu addItemWithTitle:k action:nil keyEquivalent:@""];
		[w.list selectItemAtIndex:key];
		w.list.target = w;
		w.list.action = @selector(otherKey:);
		place(content, w.list, x, y, VALUES, FIELD);
		y += FIELD + ROW_GAP;
	}
	if (asks_pin) {
		NSTextField *name = label(r.pinLabel, NAMES, YES, NO, &height);
		place(content, name, MARGIN, y + 4, NAMES, height);
		w.pin = [[NSSecureTextField alloc] initWithFrame:NSZeroRect];
		w.pin.delegate = w;
		place(content, w.pin, x, y, VALUES, FIELD);
		place(content, hint, x, y + FIELD + ROW_GAP, VALUES, hintHeight);
		w.window.initialFirstResponder = w.pin;
	}
	// On macOS the action is on the right.
	CGFloat right = WIDTH - MARGIN;
	w.accept = button(w, r.agree, @selector(accept:), @"\r", &right);
	w.accept.enabled = NO;
	w.close = button(w, @"Cancel", @selector(close:), @"\033", &right);
	[w performSelector:@selector(pauseIsOver) withObject:nil afterDelay:PAUSE];
	show(w, front);
}

void hk_ask(uintptr_t id, hk_review *review, int key, int asks_pin, int front) {
	HKReview *r = CFBridgingRelease(review);
	dispatch_async(dispatch_get_main_queue(), ^{ ask(id, r, key, asks_pin != 0, front != 0); });
}

void hk_message(uintptr_t id, const char *title, const char *body, const char *note, const char *button_title, int working, int failed, int front) {
	NSString *t = text(title), *b = text(body), *n = text(note), *close = text(button_title);
	dispatch_async(dispatch_get_main_queue(), ^{
		CGFloat width = 440, inner = width - 2 * MARGIN, height, below = 0, y = MARGIN;
		NSTextField *l = label(b, inner, NO, NO, &height), *under = nil;
		if (n.length > 0)
			under = label(n, inner, NO, NO, &below);
		CGFloat all = height + (working ? PART_GAP + BAR : 0) + (under != nil ? PART_GAP + below : 0);
		HKWindow *w = make(id, t, width, all + 3 * MARGIN + BUTTON);
		w.isMessage = YES;
		place(w.window.contentView, l, MARGIN, y, inner, height);
		y += height + PART_GAP;
		if (working) { // it says that something goes on, not how far it is
			NSProgressIndicator *bar = [[NSProgressIndicator alloc] initWithFrame:NSZeroRect];
			bar.style = NSProgressIndicatorStyleBar;
			bar.indeterminate = YES;
			place(w.window.contentView, bar, MARGIN, y, inner, BAR);
			if (!NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion)
				[bar startAnimation:nil];
			y += BAR + PART_GAP;
		}
		if (under != nil)
			place(w.window.contentView, under, MARGIN, y, inner, below);
		CGFloat right = width - MARGIN;
		w.close = button(w, close, @selector(close:), @"\033", &right);
		show(w, front != 0);
	});
}

void hk_close(uintptr_t id) {
	dispatch_async(dispatch_get_main_queue(), ^{ [windows[@(id)] end]; });
}
