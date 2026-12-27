// SPDX-License-Identifier: Apache-2.0
//! The native screen on Windows: plain Win32 windows on the thread of
//! [`flow`](super::flow), no web view. For FIDO2, Windows itself asks for the PIN.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::ptr::{null, null_mut};
use std::sync::Once;
use std::time::{Duration, Instant};

use hardware_key::piv::Pin;
use hardware_key::{pcsc, webauthn_windows, Cancel, Device, Result, Review};
use windows_sys::core::PCWSTR;
use windows_sys::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    CreateFontIndirectW, DeleteObject, DrawTextW, GetDC, GetSysColor, GetSysColorBrush, ReleaseDC,
    SelectObject, SetBkColor, SetTextColor, COLOR_GRAYTEXT, COLOR_WINDOW, COLOR_WINDOWTEXT,
    DT_CALCRECT, DT_EDITCONTROL, DT_NOPREFIX, DT_WORDBREAK, HFONT,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::{SetScrollInfo, EM_SETLIMITTEXT};
use windows_sys::Win32::UI::HiDpi::{
    GetDpiForSystem, SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_SYSTEM_AWARE,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetFocus, VK_NEXT, VK_PRIOR};
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use zeroize::Zeroizing;

use super::flow::{Answer, Screen, Window, KEY_LABEL, PIN_LABEL, SYSTEM_PIN};

/// A click or key press meant for something else can't agree this soon.
const PAUSE: Duration = Duration::from_secs(1);

// Sizes at 96 dpi.
const WIDTH: i32 = 560;
const MARGIN: i32 = 16;
const NAMES: i32 = 140;
const VALUES: i32 = WIDTH - 3 * MARGIN - NAMES - 24;
const ROW_GAP: i32 = 8;
const FIELD: i32 = 26;
const BUTTON_HEIGHT: i32 = 30;
/// So that the whole window fits on a screen with 768 lines.
const MAX_DETAILS: i32 = 480;
/// More than the longest PIN of any key: 63 bytes.
const MAX_PIN: usize = 64;

const ACCEPT: i32 = IDOK;
const CLOSE: i32 = IDCANCEL;
const PIN: i32 = 100;
const KEYS: i32 = 101;
/// Texts drawn in the dimmed colour.
const NAME: i32 = 102;
const TIMER: usize = 1;
const DONE: u32 = WM_APP + 1;

const WINDOW_CLASS: PCWSTR = windows_sys::w!("WorkFortHardwareKey");
const DETAILS_CLASS: PCWSTR = windows_sys::w!("WorkFortHardwareKeyDetails");

enum Event {
    /// A button, or a change in a field.
    Command(i32, u32),
    Close,
    Pause,
    Done,
}

thread_local! {
    static EVENTS: RefCell<VecDeque<Event>> = const { RefCell::new(VecDeque::new()) };
}

fn wide(text: &str) -> Zeroizing<Vec<u16>> {
    Zeroizing::new(text.encode_utf16().chain([0]).collect())
}

fn instance() -> HINSTANCE {
    // SAFETY: null names this program.
    unsafe { GetModuleHandleW(null()) }
}

fn low(value: usize) -> i32 {
    (value & 0xffff) as i32
}

/// Handles the messages of both classes. What the person did goes to
/// [`Shown::next`].
unsafe extern "system" fn on_message(window: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    let event = match message {
        WM_COMMAND => Event::Command(low(w), (w >> 16) as u32 & 0xffff),
        WM_CLOSE => Event::Close,
        WM_TIMER => Event::Pause,
        DONE => Event::Done,
        WM_VSCROLL => {
            // SAFETY: a scroll message for this very window.
            unsafe { scroll(window, Scroll::Bar(low(w))) };
            return 0;
        }
        WM_CTLCOLORSTATIC => {
            // SAFETY: Windows passes the device context and the control.
            unsafe {
                let dim = GetDlgCtrlID(l as HWND) == NAME;
                let text = if dim {
                    COLOR_GRAYTEXT
                } else {
                    COLOR_WINDOWTEXT
                };
                SetTextColor(w as _, GetSysColor(text));
                SetBkColor(w as _, GetSysColor(COLOR_WINDOW));
                return GetSysColorBrush(COLOR_WINDOW) as LRESULT;
            }
        }
        // SAFETY: the unchanged arguments.
        _ => return unsafe { DefWindowProcW(window, message, w, l) },
    };
    EVENTS.with_borrow_mut(|events| events.push_back(event));
    // `GetMessageW` doesn't return for a message that was sent, not posted, as
    // screen readers do. This wakes it.
    // SAFETY: a valid window.
    unsafe { PostMessageW(window, WM_NULL, 0, 0) };
    0
}

enum Scroll {
    Bar(i32),
    /// Pages, down if positive.
    Pages(i32),
    /// Turns of the wheel in 1/120, up if positive.
    Wheel(i32),
}

/// # Safety
/// `details` is a window of [`DETAILS_CLASS`] of this thread.
unsafe fn scroll(details: HWND, how: Scroll) {
    let mut info = SCROLLINFO {
        cbSize: size_of::<SCROLLINFO>() as u32,
        fMask: SIF_ALL,
        ..Default::default()
    };
    // SAFETY: a valid window and a structure that says its size.
    unsafe {
        if GetScrollInfo(details, SB_VERT, &mut info) == 0 {
            return;
        }
        let page = info.nPage as i32;
        let line = (page / 10).max(1);
        info.nPos = match how {
            Scroll::Bar(SB_LINEUP) => info.nPos - line,
            Scroll::Bar(SB_LINEDOWN) => info.nPos + line,
            Scroll::Bar(SB_PAGEUP) => info.nPos - page,
            Scroll::Bar(SB_PAGEDOWN) => info.nPos + page,
            Scroll::Bar(SB_THUMBTRACK | SB_THUMBPOSITION) => info.nTrackPos,
            Scroll::Bar(SB_TOP) => 0,
            Scroll::Bar(SB_BOTTOM) => info.nMax,
            Scroll::Bar(_) => return,
            Scroll::Pages(n) => info.nPos + n * page,
            Scroll::Wheel(n) => info.nPos - n * 3 * line / 120,
        };
        let mut before = SCROLLINFO {
            fMask: SIF_POS,
            ..info
        };
        GetScrollInfo(details, SB_VERT, &mut before);
        info.fMask = SIF_POS;
        // Keeps the position within the range and says what it became.
        let after = SetScrollInfo(details, SB_VERT, &info, 1);
        let flags = SW_SCROLLCHILDREN | SW_INVALIDATE | SW_ERASE;
        ScrollWindowEx(
            details,
            0,
            before.nPos - after,
            null(),
            null(),
            null_mut(),
            null_mut(),
            flags,
        );
    }
}

fn register() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        for (name, color) in [(WINDOW_CLASS, COLOR_WINDOW), (DETAILS_CLASS, COLOR_WINDOW)] {
            // SAFETY: constant names, and a procedure that lives forever.
            unsafe {
                let class = WNDCLASSW {
                    lpfnWndProc: Some(on_message),
                    hInstance: instance(),
                    hCursor: LoadCursorW(null_mut(), IDC_ARROW),
                    hbrBackground: GetSysColorBrush(color),
                    lpszClassName: name,
                    ..Default::default()
                };
                RegisterClassW(&class);
            }
        }
    });
}

/// A window being built or shown, on the thread that made it.
struct Shown {
    window: HWND,
    details: HWND,
    font: HFONT,
    dpi: i32,
}

impl Drop for Shown {
    fn drop(&mut self) {
        // SAFETY: made in `new` on this thread, and nothing uses them any more.
        unsafe {
            DestroyWindow(self.window);
            DeleteObject(self.font);
        }
        EVENTS.with_borrow_mut(VecDeque::clear);
    }
}

impl Shown {
    fn new(title: &str) -> Self {
        register();
        EVENTS.with_borrow_mut(VecDeque::clear);
        // SAFETY: plain calls with valid arguments. `metrics` says its size.
        unsafe {
            // Windows scales this window itself on a screen with another scale.
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_SYSTEM_AWARE);
            let mut metrics = NONCLIENTMETRICSW {
                cbSize: size_of::<NONCLIENTMETRICSW>() as u32,
                ..Default::default()
            };
            let size = metrics.cbSize;
            SystemParametersInfoW(SPI_GETNONCLIENTMETRICS, size, (&raw mut metrics).cast(), 0);
            let window = CreateWindowExW(
                WS_EX_DLGMODALFRAME | WS_EX_CONTROLPARENT,
                WINDOW_CLASS,
                wide(&format!("{title} - WorkFort")).as_ptr(),
                WS_POPUP | WS_CAPTION | WS_SYSMENU | WS_CLIPCHILDREN,
                0,
                0,
                0,
                0,
                null_mut(),
                null_mut(),
                instance(),
                null(),
            );
            Self {
                window,
                details: null_mut(),
                font: CreateFontIndirectW(&metrics.lfMessageFont),
                dpi: GetDpiForSystem() as i32,
            }
        }
    }

    fn px(&self, size: i32) -> i32 {
        size * self.dpi / 96
    }

    /// The height of a text in pixels, wrapped as its control wraps it.
    fn height(&self, text: &str, width: i32) -> i32 {
        let mut area = RECT {
            right: width,
            ..Default::default()
        };
        let text = wide(text);
        // SAFETY: a zero-terminated text and a device context that is given back.
        unsafe {
            let context = GetDC(self.window);
            let old = SelectObject(context, self.font);
            let how = DT_CALCRECT | DT_WORDBREAK | DT_EDITCONTROL | DT_NOPREFIX;
            DrawTextW(context, text.as_ptr(), -1, &mut area, how);
            SelectObject(context, old);
            ReleaseDC(self.window, context);
        }
        area.bottom
    }

    /// Adds a control; `area` is x, y, width and height in pixels.
    fn add(
        &self,
        parent: HWND,
        class: PCWSTR,
        text: &str,
        style: u32,
        id: i32,
        area: (i32, i32, i32, i32),
    ) -> HWND {
        let (x, y, width, height) = area;
        // SAFETY: a valid parent and zero-terminated names.
        unsafe {
            let control = CreateWindowExW(
                0,
                class,
                wide(text).as_ptr(),
                WS_CHILD | WS_VISIBLE | style,
                x,
                y,
                width,
                height,
                parent,
                id as usize as HMENU,
                instance(),
                null(),
            );
            SendMessageW(control, WM_SETFONT, self.font as WPARAM, 0);
            control
        }
    }

    /// Plain text: no `&` shortcuts, and long words are broken, not cut off.
    fn text(&self, parent: HWND, text: &str, id: i32, area: (i32, i32, i32, i32)) {
        const SS_EDITCONTROL: u32 = 0x2000;
        const SS_NOPREFIX: u32 = 0x80;
        let style = SS_EDITCONTROL | SS_NOPREFIX;
        self.add(parent, windows_sys::w!("STATIC"), text, style, id, area);
    }

    /// The rows of the review. Only they scroll. Returns the height.
    fn add_details(&mut self, lines: &[(String, String)]) -> i32 {
        let (names, values) = (self.px(NAMES), self.px(VALUES));
        let heights: Vec<_> = lines
            .iter()
            .map(|(name, value)| self.height(name, names).max(self.height(value, values)))
            .collect();
        let gap = self.px(ROW_GAP);
        let margin = self.px(MARGIN);
        let all = 2 * margin + heights.iter().map(|h| h + gap).sum::<i32>() - gap;
        let shown = all.min(self.px(MAX_DETAILS));
        self.details = self.add(
            self.window,
            DETAILS_CLASS,
            "",
            WS_VSCROLL | WS_CLIPCHILDREN,
            0,
            (0, 0, self.px(WIDTH), shown),
        );
        let range = SCROLLINFO {
            cbSize: size_of::<SCROLLINFO>() as u32,
            fMask: SIF_RANGE | SIF_PAGE,
            nMax: all - 1,
            nPage: shown as u32,
            ..Default::default()
        };
        // SAFETY: a valid window and a structure that says its size. The bar
        // hides if everything fits.
        unsafe { SetScrollInfo(self.details, SB_VERT, &range, 1) };
        let mut y = margin;
        for ((name, value), height) in lines.iter().zip(heights) {
            self.text(self.details, name, NAME, (margin, y, names, height));
            let x = 2 * margin + names;
            self.text(self.details, value, 0, (x, y, values, height));
            y += height + gap;
        }
        shown
    }

    /// Adds the buttons from the right, the last one first, and gives the window
    /// its size in the middle of the screen.
    fn finish(&self, buttons: &[(i32, &str)], width: i32, mut y: i32, front: bool) {
        let margin = self.px(MARGIN);
        let mut x = width - margin;
        let button_height = self.px(BUTTON_HEIGHT);
        let mut areas = vec![];
        for (_, label) in buttons.iter().rev() {
            // About 7 pixels per letter at 96 dpi.
            let button = self.px((label.len() as i32 * 7 + 32).max(88));
            x -= button;
            areas.push((x, y, button, button_height));
            x -= self.px(8);
        }
        // In reading order, which is also the order of the Tab key.
        for (n, ((id, label), area)) in buttons.iter().zip(areas.iter().rev()).enumerate() {
            let default = if n == 0 {
                BS_DEFPUSHBUTTON
            } else {
                BS_PUSHBUTTON
            };
            let style = WS_TABSTOP | default as u32;
            self.add(
                self.window,
                windows_sys::w!("BUTTON"),
                label,
                style,
                *id,
                *area,
            );
        }
        y += button_height + margin;

        // SAFETY: the window of this thread, and structures of the right type.
        unsafe {
            let mut frame = RECT {
                right: width,
                bottom: y,
                ..Default::default()
            };
            let style = GetWindowLongPtrW(self.window, GWL_STYLE) as u32;
            let extended = GetWindowLongPtrW(self.window, GWL_EXSTYLE) as u32;
            AdjustWindowRectEx(&mut frame, style, 0, extended);
            let (w, h) = (frame.right - frame.left, frame.bottom - frame.top);
            let mut screen = RECT::default();
            SystemParametersInfoW(SPI_GETWORKAREA, 0, (&raw mut screen).cast(), 0);
            let x = screen.left + (screen.right - screen.left - w) / 2;
            let y = screen.top + ((screen.bottom - screen.top - h) / 2).max(0);
            let flags = SWP_SHOWWINDOW | if front { 0 } else { SWP_NOACTIVATE };
            SetWindowPos(self.window, HWND_TOP, x, y, w, h, flags);
            if front {
                SetForegroundWindow(self.window);
            }
        }
    }

    fn control(&self, id: i32) -> HWND {
        // SAFETY: a valid window. Null if there is no such control.
        unsafe { GetDlgItem(self.window, id) }
    }

    fn enable(&self, id: i32, on: bool) {
        // SAFETY: a control of this window.
        unsafe { EnableWindow(self.control(id), on.into()) };
    }

    fn focus(&self, id: i32) {
        // SAFETY: a control of this window, on its thread.
        unsafe { SetFocus(self.control(id)) };
    }

    /// Waits for what the person does. `None` if the thread has to end.
    fn next(&self) -> Option<Event> {
        loop {
            if let Some(event) = EVENTS.with_borrow_mut(VecDeque::pop_front) {
                return Some(event);
            }
            let mut message = MSG::default();
            // SAFETY: messages of this thread, handled the usual way.
            unsafe {
                if GetMessageW(&mut message, null_mut(), 0, 0) <= 0 {
                    return None;
                }
                let how = match (message.message, message.wParam) {
                    (WM_KEYDOWN, w) if w == VK_PRIOR as usize => Some(Scroll::Pages(-1)),
                    (WM_KEYDOWN, w) if w == VK_NEXT as usize => Some(Scroll::Pages(1)),
                    // The upper half is signed.
                    (WM_MOUSEWHEEL, w) => Some(Scroll::Wheel(((w >> 16) as u16 as i16).into())),
                    _ => None,
                };
                match how {
                    Some(how) if !self.details.is_null() => scroll(self.details, how),
                    _ if IsDialogMessageW(self.window, &message) != 0 => {}
                    _ => {
                        TranslateMessage(&message);
                        DispatchMessageW(&message);
                    }
                }
            }
        }
    }

    fn pin_length(&self) -> i32 {
        // SAFETY: the PIN field of this window.
        unsafe { GetWindowTextLengthW(self.control(PIN)) }
    }

    /// Takes the PIN out of its field.
    fn take_pin(&self) -> Pin {
        let field = self.control(PIN);
        let mut text = Zeroizing::new([0u16; MAX_PIN + 1]);
        // SAFETY: the buffer has the length given. The second text is as long as
        // the PIN, to overwrite it in the field.
        let len = unsafe {
            let len = GetWindowTextW(field, text.as_mut_ptr(), text.len() as i32);
            SetWindowTextW(field, wide(&"0".repeat(MAX_PIN)).as_ptr());
            SetWindowTextW(field, windows_sys::w!(""));
            len as usize
        };
        // Large enough from the start, so that no copy is left behind.
        let mut pin = Zeroizing::new(Vec::with_capacity(MAX_PIN * 3));
        for c in char::decode_utf16(text[..len].iter().copied()) {
            let mut bytes = Zeroizing::new([0; 4]);
            let c = c.unwrap_or(char::REPLACEMENT_CHARACTER);
            pin.extend_from_slice(c.encode_utf8(&mut bytes[..]).as_bytes());
        }
        Pin::new(pin)
    }

    /// A window with nothing but a text and one button.
    fn message(title: &str, text: &str, button: &str, front: bool) -> Self {
        let shown = Self::new(title);
        let (margin, width) = (shown.px(MARGIN), shown.px(420));
        let height = shown.height(text, width - 2 * margin);
        shown.text(
            shown.window,
            text,
            0,
            (margin, margin, width - 2 * margin, height),
        );
        shown.finish(&[(CLOSE, button)], width, height + 2 * margin, front);
        shown
    }
}

pub struct Win32;

impl Screen for Win32 {
    fn ask(&self, review: &Review, asks_pin: bool, front: bool) -> Answer {
        let mut shown = Shown::new(review.title);
        let margin = shown.px(MARGIN);
        let mut y = shown.add_details(&review.lines) + margin;

        let (names, field) = (shown.px(NAMES), shown.px(FIELD));
        let (x, width) = (2 * margin + names, shown.px(VALUES));
        let label = |text, y| {
            let top = y + shown.px(4);
            shown.text(shown.window, text, NAME, (margin, top, names, field));
        };
        label(KEY_LABEL, y);
        let style = WS_TABSTOP | WS_VSCROLL | CBS_DROPDOWNLIST as u32;
        // The height includes the open list.
        let area = (x, y, width, field * 8);
        let keys = shown.add(
            shown.window,
            windows_sys::w!("COMBOBOX"),
            "",
            style,
            KEYS,
            area,
        );
        for key in &review.keys {
            // SAFETY: a zero-terminated text, which the list copies.
            unsafe { SendMessageW(keys, CB_ADDSTRING, 0, wide(key).as_ptr() as LPARAM) };
        }
        // SAFETY: selecting reports no change.
        unsafe { SendMessageW(keys, CB_SETCURSEL, review.key, 0) };
        y += field + margin;

        label(PIN_LABEL, y);
        if asks_pin {
            let style = WS_TABSTOP | WS_BORDER | (ES_PASSWORD | ES_AUTOHSCROLL) as u32;
            let area = (x, y, width, field);
            let pin = shown.add(shown.window, windows_sys::w!("EDIT"), "", style, PIN, area);
            // SAFETY: the field just made.
            unsafe { SendMessageW(pin, EM_SETLIMITTEXT, MAX_PIN, 0) };
        } else {
            let area = (x, y + shown.px(4), width, field);
            shown.text(shown.window, SYSTEM_PIN, 0, area);
        }
        y += field + margin;

        let buttons = [(ACCEPT, review.title), (CLOSE, "Cancel")];
        shown.finish(&buttons, shown.px(WIDTH), y, front);
        shown.enable(ACCEPT, false);
        if front {
            shown.focus(if asks_pin { PIN } else { KEYS });
        }
        let since = Instant::now();
        // SAFETY: a timer of this window, which ends with it.
        unsafe { SetTimer(shown.window, TIMER, PAUSE.as_millis() as u32 + 50, None) };

        loop {
            let agreeable = || since.elapsed() >= PAUSE && (!asks_pin || shown.pin_length() > 0);
            match shown.next() {
                // Also checked here: Enter works without the button.
                Some(Event::Command(ACCEPT, BN_CLICKED)) if agreeable() => {
                    return Answer::Agreed(if asks_pin {
                        shown.take_pin()
                    } else {
                        Pin::new(Zeroizing::default())
                    });
                }
                Some(Event::Command(KEYS, CBN_SELCHANGE)) => {
                    // SAFETY: the list of this window.
                    let chosen = unsafe { SendMessageW(keys, CB_GETCURSEL, 0, 0) };
                    match usize::try_from(chosen) {
                        Ok(key) if key != review.key => {
                            if asks_pin {
                                drop(shown.take_pin());
                            }
                            return Answer::OtherKey(key);
                        }
                        _ => {}
                    }
                }
                Some(Event::Command(PIN, EN_CHANGE) | Event::Pause) => {
                    shown.enable(ACCEPT, agreeable());
                }
                None | Some(Event::Command(CLOSE, BN_CLICKED) | Event::Close) => {
                    if asks_pin {
                        drop(shown.take_pin());
                    }
                    return Answer::Closed;
                }
                Some(_) => {}
            }
        }
    }

    fn wait<T: Send + 'static>(
        &self,
        text: &str,
        cancel: &Cancel,
        work: impl FnOnce(Window) -> T + Send + 'static,
    ) -> Option<T> {
        /// Reports the end also if the work panics.
        struct Finished(Window);
        impl Drop for Finished {
            fn drop(&mut self) {
                // SAFETY: the window stays until this message has come.
                unsafe { PostMessageW(self.0 as HWND, DONE, 0, 0) };
            }
        }

        // Without the focus on Cancel: Enter may still be held down.
        let shown = Shown::message("Using your key", text, "Cancel", true);
        let window = shown.window as Window;
        let worker = std::thread::spawn(move || {
            let _finished = Finished(window);
            work(window)
        });
        loop {
            match shown.next() {
                None => cancel.cancel(),
                Some(Event::Done) => {}
                Some(Event::Command(CLOSE, BN_CLICKED) | Event::Close) => {
                    cancel.cancel();
                    shown.enable(CLOSE, false);
                    continue;
                }
                Some(_) => continue,
            }
            return worker.join().ok();
        }
    }

    fn report(&self, text: &str, front: bool) {
        let shown = Shown::message("Hardware key", text, "Close", front);
        if front {
            shown.focus(CLOSE);
        }
        while !matches!(
            shown.next(),
            None | Some(Event::Command(CLOSE | ACCEPT, BN_CLICKED) | Event::Close)
        ) {}
    }

    fn system_asks_fido_pin() -> bool {
        true
    }

    fn with_device(
        fido: bool,
        window: Window,
        work: impl FnOnce(Device<'_>) -> Result<()>,
    ) -> Result<()> {
        if fido {
            work(Device::SystemFido(&mut webauthn_windows::open(window)?))
        } else {
            work(Device::Piv(&mut pcsc::open()?))
        }
    }
}
