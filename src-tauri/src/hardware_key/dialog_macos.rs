// SPDX-License-Identifier: Apache-2.0
//! The native screen on macOS: AppKit windows, no web view. AppKit only works on
//! the main thread; [`flow`](super::flow) waits on its own.

use std::cell::{Cell, OnceCell, RefCell};
use std::sync::mpsc::{self, Receiver, Sender};

use dispatch2::DispatchQueue;
use hardware_key::ctap_hid::CtapHid;
use hardware_key::piv::Pin;
use hardware_key::{hid_macos, pcsc, Cancel, Device, Result, Review};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2::{define_class, msg_send, sel, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSButton, NSColor, NSControlTextEditingDelegate,
    NSLineBreakMode, NSPopUpButton, NSScrollView, NSScrollerStyle, NSSecureTextField, NSTextField,
    NSTextFieldDelegate, NSView, NSWindow, NSWindowDelegate, NSWindowStyleMask,
};
use objc2_foundation::{
    NSNotification, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString,
};
use zeroize::Zeroizing;

use super::flow::{Answer, Screen, Window, KEY_LABEL, PIN_LABEL, SYSTEM_PIN};

/// A click or key press meant for something else can't agree this soon.
const PAUSE_SECONDS: f64 = 1.0;

const WIDTH: f64 = 560.0;
const MARGIN: f64 = 20.0;
const NAMES: f64 = 140.0;
/// Leaves room for the scroll bar.
const VALUES: f64 = WIDTH - 3.0 * MARGIN - NAMES;
const ROW_GAP: f64 = 8.0;
const FIELD: f64 = 26.0;
const BUTTON_HEIGHT: f64 = 32.0;
/// So that the whole window fits on a screen with 768 lines.
const MAX_DETAILS: f64 = 480.0;

enum Event {
    Accept,
    Close,
    OtherKey,
    /// The work of `wait` is done.
    Done,
}

struct Ivars {
    events: Sender<Event>,
    ready: Cell<bool>,
    accept: OnceCell<Retained<NSButton>>,
    pin: OnceCell<Retained<NSSecureTextField>>,
}

define_class!(
    // SAFETY: NSObject has no rules for subclasses, and there is no `Drop`.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Ivars]
    /// Hears what the person does and passes it on.
    struct Listener;

    // SAFETY: nothing to uphold.
    unsafe impl NSObjectProtocol for Listener {}

    // SAFETY: the signature is that of the protocol.
    unsafe impl NSWindowDelegate for Listener {
        /// The flow closes the window, after it has read the fields.
        #[unsafe(method(windowShouldClose:))]
        fn window_should_close(&self, _: &NSWindow) -> bool {
            self.send(Event::Close);
            false
        }
    }

    // SAFETY: the signature is that of the protocol.
    unsafe impl NSControlTextEditingDelegate for Listener {
        #[unsafe(method(controlTextDidChange:))]
        fn text_did_change(&self, _: &NSNotification) {
            self.update();
        }
    }

    // SAFETY: nothing to uphold.
    unsafe impl NSTextFieldDelegate for Listener {}

    // SAFETY: actions take the sender and return nothing.
    impl Listener {
        #[unsafe(method(accept:))]
        fn accept(&self, _: Option<&AnyObject>) {
            if self.agreeable() {
                self.send(Event::Accept);
            }
        }

        #[unsafe(method(close:))]
        fn close(&self, _: Option<&AnyObject>) {
            self.send(Event::Close);
        }

        #[unsafe(method(otherKey:))]
        fn other_key(&self, _: Option<&AnyObject>) {
            self.send(Event::OtherKey);
        }

        #[unsafe(method(pauseIsOver:))]
        fn pause_is_over(&self, _: Option<&AnyObject>) {
            self.ivars().ready.set(true);
            self.update();
        }
    }
);

impl Listener {
    fn new(events: Sender<Event>, main: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(main).set_ivars(Ivars {
            events,
            ready: Cell::new(false),
            accept: OnceCell::new(),
            pin: OnceCell::new(),
        });
        // SAFETY: NSObject's `init`.
        unsafe { msg_send![super(this), init] }
    }

    /// The flow may have stopped listening already.
    fn send(&self, event: Event) {
        let _ = self.ivars().events.send(event);
    }

    /// Without a PIN field only the pause counts.
    fn agreeable(&self) -> bool {
        let typed = |pin: &Retained<NSSecureTextField>| pin.stringValue().length() > 0;
        self.ivars().ready.get() && self.ivars().pin.get().is_none_or(typed)
    }

    fn update(&self) {
        if let Some(accept) = self.ivars().accept.get() {
            accept.setEnabled(self.agreeable());
        }
    }
}

/// The open window with what has to be read from it.
struct Shown {
    window: Retained<NSWindow>,
    // AppKit holds the listener weakly.
    listener: Retained<Listener>,
    keys: Option<Retained<NSPopUpButton>>,
    close: Retained<NSButton>,
}

thread_local! {
    /// On the main thread. There is one request at a time, so one window.
    static SHOWN: RefCell<Option<Shown>> = const { RefCell::new(None) };
}

/// Runs on the main thread and waits for it. `None` if it panicked.
fn on_main<T: Send + 'static>(
    work: impl FnOnce(MainThreadMarker) -> T + Send + 'static,
) -> Option<T> {
    let (done, result) = mpsc::channel();
    DispatchQueue::main().exec_async(move || {
        if let Some(main) = MainThreadMarker::new() {
            let _ = done.send(work(main));
        }
    });
    result.recv().ok()
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> NSRect {
    NSRect::new(NSPoint::new(x, y), NSSize::new(width, height))
}

/// Plain text that wraps: markup in a request stays visible as such.
fn label(
    text: &str,
    width: f64,
    dim: bool,
    main: MainThreadMarker,
) -> (Retained<NSTextField>, f64) {
    let label = NSTextField::wrappingLabelWithString(&NSString::from_str(text), main);
    // Words that are too long are broken, without a hyphen.
    label.setLineBreakMode(NSLineBreakMode::ByWordWrapping);
    if dim {
        label.setTextColor(Some(&NSColor::secondaryLabelColor()));
    }
    let height = label
        .cell()
        .map_or(0.0, |cell| {
            cell.cellSizeForBounds(rect(0.0, 0.0, width, 10_000.0))
                .height
        })
        .ceil();
    (label, height)
}

/// Places a view in a parent whose y axis points up; `y` counts from the top.
fn place(parent: &NSView, height: f64, view: &NSView, area: NSRect) {
    let mut area = area;
    area.origin.y = height - area.origin.y - area.size.height;
    view.setFrame(area);
    parent.addSubview(view);
}

/// The rows of the review. Only they scroll.
fn details(lines: &[(String, String)], main: MainThreadMarker) -> (Retained<NSScrollView>, f64) {
    let rows: Vec<_> = lines
        .iter()
        .map(|(name, value)| {
            (
                label(name, NAMES, true, main),
                label(value, VALUES, false, main),
            )
        })
        .collect();
    let height = |row: &((_, f64), (_, f64))| row.0 .1.max(row.1 .1);
    let all = 2.0 * MARGIN - ROW_GAP + rows.iter().map(|r| height(r) + ROW_GAP).sum::<f64>();
    let content = NSView::initWithFrame(NSView::alloc(main), rect(0.0, 0.0, WIDTH, all));
    let mut y = MARGIN;
    for row in &rows {
        let ((name, name_height), (value, value_height)) = row;
        place(&content, all, name, rect(MARGIN, y, NAMES, *name_height));
        let x = 2.0 * MARGIN + NAMES;
        place(&content, all, value, rect(x, y, VALUES, *value_height));
        y += height(row) + ROW_GAP;
    }

    let shown = all.min(MAX_DETAILS);
    let scroll =
        NSScrollView::initWithFrame(NSScrollView::alloc(main), rect(0.0, 0.0, WIDTH, shown));
    // Always visible if there is more to read.
    scroll.setScrollerStyle(NSScrollerStyle::Legacy);
    scroll.setHasVerticalScroller(all > shown);
    scroll.setDocumentView(Some(&content));
    content.scrollPoint(NSPoint::new(0.0, all));
    (scroll, shown)
}

/// What a window has besides its listener.
struct Content {
    title: &'static str,
    size: NSSize,
    /// Its views, with `y` counted from the top.
    parts: Vec<(Retained<NSView>, NSRect)>,
    /// The titles of its buttons.
    close: &'static str,
    accept: Option<&'static str>,
    keys: Option<Retained<NSPopUpButton>>,
    pin: Option<Retained<NSSecureTextField>>,
}

/// Opens a window.
fn open(new: Content, listener: Retained<Listener>, front: bool, main: MainThreadMarker) {
    let Content {
        title,
        size,
        parts,
        close,
        accept,
        keys,
        pin,
    } = new;
    // SAFETY: a new window. It isn't released when closed, `Retained` does that.
    let window = unsafe {
        let window = NSWindow::initWithContentRect_styleMask_backing_defer(
            NSWindow::alloc(main),
            NSRect::new(NSPoint::ZERO, size),
            NSWindowStyleMask::Titled | NSWindowStyleMask::Closable,
            NSBackingStoreType::Buffered,
            false,
        );
        window.setReleasedWhenClosed(false);
        window
    };
    window.setTitle(&NSString::from_str(&format!("{title} - WorkFort")));
    window.setDelegate(Some(ProtocolObject::from_ref(&*listener)));
    let content = NSView::initWithFrame(NSView::alloc(main), NSRect::new(NSPoint::ZERO, size));
    for (view, area) in &parts {
        place(&content, size.height, view, *area);
    }

    let mut right = size.width - MARGIN;
    let mut button = |title: &str, action, key: &str| {
        // SAFETY: the listener has these actions, and outlives the window.
        let button = unsafe {
            NSButton::buttonWithTitle_target_action(
                &NSString::from_str(title),
                Some(&listener),
                Some(action),
                main,
            )
        };
        button.setKeyEquivalent(&NSString::from_str(key));
        button.sizeToFit();
        let width = button.frame().size.width.max(88.0);
        right -= width;
        let y = size.height - MARGIN - BUTTON_HEIGHT;
        place(
            &content,
            size.height,
            &button,
            rect(right, y, width, BUTTON_HEIGHT),
        );
        right -= 8.0;
        button
    };
    // On macOS the action is on the right.
    if let Some(title) = accept {
        let accept = button(title, sel!(accept:), "\r");
        accept.setEnabled(false);
        let _ = listener.ivars().accept.set(accept);
    }
    let close = button(close, sel!(close:), "\u{1b}");
    if let Some(pin) = pin {
        // SAFETY: the field holds it weakly.
        unsafe { pin.setDelegate(Some(ProtocolObject::from_ref(&*listener))) };
        window.setInitialFirstResponder(Some(&pin));
        let _ = listener.ivars().pin.set(pin);
    }
    window.setContentView(Some(&content));
    window.center();
    if front {
        window.makeKeyAndOrderFront(None);
        // Its successor `activate` needs macOS 14.
        #[allow(deprecated)]
        NSApplication::sharedApplication(main).activateIgnoringOtherApps(true);
    } else {
        // Someone may be typing elsewhere.
        window.orderFrontRegardless();
    }
    // SAFETY: the listener has this method, and is kept until it ran.
    unsafe {
        let _: () = msg_send![
            &*listener,
            performSelector: sel!(pauseIsOver:),
            withObject: None::<&AnyObject>,
            afterDelay: PAUSE_SECONDS,
        ];
    }
    let shown = Shown {
        window,
        listener,
        keys,
        close,
    };
    SHOWN.replace(Some(shown));
}

/// Closes the window. Returns the typed PIN and the chosen key.
fn close() -> Option<(Zeroizing<Vec<u8>>, usize)> {
    on_main(|_| {
        let shown = SHOWN.take()?;
        let mut pin = Zeroizing::default();
        if let Some(field) = shown.listener.ivars().pin.get() {
            pin = Zeroizing::new(field.stringValue().to_string().into_bytes());
            field.setStringValue(&NSString::new());
        }
        let key = shown.keys.as_ref().map(|k| k.indexOfSelectedItem());
        shown.window.setDelegate(None);
        shown.window.close();
        Some((pin, key.and_then(|k| usize::try_from(k).ok()).unwrap_or(0)))
    })?
}

/// A window with nothing but a text and one button.
fn message(
    title: &'static str,
    text: &str,
    button: &'static str,
    front: bool,
) -> (Sender<Event>, Receiver<Event>) {
    let (events, received) = mpsc::channel();
    let (heard, text) = (events.clone(), text.to_owned());
    on_main(move |main| {
        let width = 440.0;
        let (label, height) = label(&text, width - 2.0 * MARGIN, false, main);
        let size = NSSize::new(width, height + 3.0 * MARGIN + BUTTON_HEIGHT);
        let area = rect(MARGIN, MARGIN, width - 2.0 * MARGIN, height);
        let parts = vec![(Retained::into_super(Retained::into_super(label)), area)];
        let listener = Listener::new(heard, main);
        let new = Content {
            title,
            size,
            parts,
            close: button,
            accept: None,
            keys: None,
            pin: None,
        };
        open(new, listener, front, main);
    });
    (events, received)
}

pub struct AppKit;

impl Screen for AppKit {
    fn ask(&self, review: &Review, asks_pin: bool, front: bool) -> Answer {
        let (events, received) = mpsc::channel();
        let review = review.clone();
        let first = review.key;
        on_main(move |main| {
            let listener = Listener::new(events, main);
            let (scroll, mut y) = details(&review.lines, main);
            let mut parts = vec![(Retained::into_super(scroll), rect(0.0, 0.0, WIDTH, y))];
            y += MARGIN;
            let x = 2.0 * MARGIN + NAMES;
            let mut row = |name: &str, field: Retained<NSView>| {
                let (name, height) = label(name, NAMES, true, main);
                let name = Retained::into_super(Retained::into_super(name));
                parts.push((name, rect(MARGIN, y + 4.0, NAMES, height)));
                parts.push((field, rect(x, y, VALUES, FIELD)));
                y += FIELD + ROW_GAP;
            };

            let keys = NSPopUpButton::initWithFrame_pullsDown(
                NSPopUpButton::alloc(main),
                NSRect::ZERO,
                false,
            );
            for key in &review.keys {
                // Not `addItemWithTitle`, which drops an earlier equal title.
                if let Some(menu) = keys.menu() {
                    // SAFETY: an item without an action.
                    unsafe {
                        menu.addItemWithTitle_action_keyEquivalent(
                            &NSString::from_str(key),
                            None,
                            &NSString::new(),
                        );
                    }
                }
            }
            keys.selectItemAtIndex(review.key as isize);
            // SAFETY: the listener has this action, and outlives the window.
            unsafe {
                keys.setTarget(Some(&listener));
                keys.setAction(Some(sel!(otherKey:)));
            }
            let view =
                Retained::into_super(Retained::into_super(Retained::into_super(keys.clone())));
            row(KEY_LABEL, view);
            let pin = asks_pin.then(|| {
                let pin =
                    NSSecureTextField::initWithFrame(NSSecureTextField::alloc(main), NSRect::ZERO);
                let view =
                    Retained::into_super(Retained::into_super(Retained::into_super(pin.clone())));
                row(PIN_LABEL, view);
                pin
            });
            if pin.is_none() {
                let (text, _) = label(SYSTEM_PIN, VALUES, false, main);
                row(PIN_LABEL, Retained::into_super(Retained::into_super(text)));
            }
            let size = NSSize::new(WIDTH, y + BUTTON_HEIGHT + 2.0 * MARGIN);
            let new = Content {
                title: review.title,
                size,
                parts,
                close: "Cancel",
                accept: Some(review.title),
                keys: Some(keys),
                pin,
            };
            open(new, listener, front, main);
        });
        loop {
            let event = received.recv();
            if matches!(event, Ok(Event::Done)) {
                continue;
            }
            // Only one PIN is ever read, and it leaves the field at once.
            let (pin, key) = close().unwrap_or_default();
            return match event {
                Ok(Event::Accept) if key == first => Answer::Agreed(Pin::new(pin)),
                Ok(Event::OtherKey | Event::Accept) => Answer::OtherKey(key),
                _ => Answer::Closed,
            };
        }
    }

    fn wait<T: Send + 'static>(
        &self,
        text: &str,
        cancel: &Cancel,
        work: impl FnOnce(Window) -> T + Send + 'static,
    ) -> Option<T> {
        /// Reports the end also if the work panics.
        struct Finished(Sender<Event>);
        impl Drop for Finished {
            fn drop(&mut self) {
                let _ = self.0.send(Event::Done);
            }
        }

        let (events, received) = message("Using your key", text, "Cancel", true);
        let finished = Finished(events);
        let worker = std::thread::spawn(move || {
            let _finished = finished;
            work(0)
        });
        while let Ok(Event::Close | Event::Accept | Event::OtherKey) = received.recv() {
            cancel.cancel();
            on_main(|_| {
                SHOWN.with_borrow(|shown| {
                    if let Some(shown) = shown {
                        shown.close.setEnabled(false);
                    }
                })
            });
        }
        close();
        worker.join().ok()
    }

    fn report(&self, text: &str, front: bool) {
        let (events, received) = message("Hardware key", text, "Close", front);
        // So that a window that never opened ends this too.
        drop(events);
        let _ = received.recv();
        close();
    }

    fn system_asks_fido_pin() -> bool {
        false
    }

    fn with_device(
        fido: bool,
        _: Window,
        work: impl FnOnce(Device<'_>) -> Result<()>,
    ) -> Result<()> {
        if fido {
            work(Device::Fido(&mut CtapHid::open(hid_macos::open()?)?))
        } else {
            work(Device::Piv(&mut pcsc::open()?))
        }
    }
}
