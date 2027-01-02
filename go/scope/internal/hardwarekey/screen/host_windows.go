// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package screen

import (
	"runtime"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
	"unicode/utf8"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/device"
)

// Native is plain Win32 windows, each on the thread of the call that shows it. For
// FIDO2, Windows itself asks for the PIN.
type Native struct{}

// A click or key press meant for something else can't agree this soon.
const pause = time.Second

// Sizes at 96 dpi.
const (
	windowWidth  = 560
	messageWidth = 420
	margin       = 16
	namesWidth   = 140
	valuesWidth  = windowWidth - 3*margin - namesWidth - 24 // 24: the scroll bar
	rowGap       = 8
	apart        = 16 // more, above a line that is apart
	fieldHeight  = 26
	buttonHeight = 30
	barHeight    = 16
	maxDetails   = 480 // so that the whole window fits on a screen with 768 lines
	briefDetails = 260
)

const maxPIN = 64 // more than the longest PIN of any key: 63 bytes

// The controls by their IDs.
const (
	acceptID = 1 // IDOK, which Enter sends
	closeID  = 2 // IDCANCEL, which Escape sends
	pinID    = 100
	keysID   = 101
	nameID   = 102 // texts in the dimmed colour
)

// The constants of winuser.h and wingdi.h.
const (
	wmNull, wmClose, wmSetFont, wmKeyDown   = 0, 0x10, 0x30, 0x100
	wmCommand, wmTimer, wmVScroll           = 0x111, 0x113, 0x115
	wmCtlColorStatic, wmMouseWheel          = 0x138, 0x20A
	wmDone                                  = 0x8000 + 1 // our own
	wsPopup, wsChild, wsVisible             = 0x80000000, 0x40000000, 0x10000000
	wsClipChildren, wsCaption, wsBorder     = 0x02000000, 0x00C00000, 0x00800000
	wsVScroll, wsSysMenu, wsTabStop         = 0x00200000, 0x00080000, 0x00010000
	wsDisabled                              = 0x08000000
	wsExDlgModalFrame, wsExControlParent    = 1, 0x10000
	ssNoPrefix, ssEditControl               = 0x80, 0x2000
	esPassword, esAutoHScroll, cbsDropDown  = 0x20, 0x80, 3 // CBS_DROPDOWNLIST
	bsDefPushButton                         = 1
	bnClicked, cbnSelChange, enChange       = 0, 1, 0x300
	emSetLimitText                          = 0xC5
	cbAddString, cbGetCurSel, cbSetCurSel   = 0x143, 0x147, 0x14E
	colorWindow, colorWindowText, colorGray = 5, 8, 17
	dtWordBreak, dtCalcRect                 = 0x10, 0x400
	dtNoPrefix, dtEditControl               = 0x800, 0x2000
	sifRange, sifPage, sifPos, sifAll       = 1, 2, 4, 0x17
	sbVert                                  = 1
	swScrollChildren, swInvalidate, swErase = 1, 2, 4
	spiGetNonClientMetrics, spiGetWorkArea  = 0x29, 0x30
	swpNoActivate, swpShowWindow            = 0x10, 0x40
	vkPrior, vkNext, idcArrow               = 0x21, 0x22, 32512
	spiGetClientAnimation                   = 0x1042
	pbsMarquee, pbmSetMarquee, iccProgress  = 8, 0x400 + 10, 0x20
	progressClassName                       = "msctls_progress32"
	dpiSystemAware                          = ^uintptr(1) // DPI_AWARENESS_CONTEXT_SYSTEM_AWARE, -2
	windowClassName, detailsClassName       = "WorkFortHardwareKey", "WorkFortHardwareKeyDetails"
)

type (
	rect       struct{ left, top, right, bottom int32 }
	scrollInfo struct {
		size, mask       uint32
		min, max         int32
		page             uint32
		pos, trackingPos int32
	}
	winMessage struct {
		window         uintptr
		message        uint32
		wParam, lParam uintptr
		time           uint32
		x, y           int32
		_              uint32
	}
	windowClass struct {
		style                              uint32
		procedure                          uintptr
		classExtra, windowExtra            int32
		instance, icon, cursor, background uintptr
		menu, name                         *uint16
	}
	logFont          [23]uint32
	nonClientMetrics struct {
		size       uint32
		_          [5]int32
		_          logFont
		_          [2]int32
		_          logFont
		_          [2]int32
		_, _, font logFont // of menus, status bars and messages
		_          int32
	}
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	comctl32 = windows.NewLazySystemDLL("comctl32.dll")

	adjustWindowRectEx   = user32.NewProc("AdjustWindowRectEx")
	createWindowEx       = user32.NewProc("CreateWindowExW")
	defWindowProc        = user32.NewProc("DefWindowProcW")
	destroyWindow        = user32.NewProc("DestroyWindow")
	dispatchMessage      = user32.NewProc("DispatchMessageW")
	drawText             = user32.NewProc("DrawTextW")
	enableWindow         = user32.NewProc("EnableWindow")
	getDC                = user32.NewProc("GetDC")
	getDlgCtrlID         = user32.NewProc("GetDlgCtrlID")
	getDlgItem           = user32.NewProc("GetDlgItem")
	getDpiForSystem      = user32.NewProc("GetDpiForSystem")
	getMessage           = user32.NewProc("GetMessageW")
	getScrollInfo        = user32.NewProc("GetScrollInfo")
	getSysColor          = user32.NewProc("GetSysColor")
	getSysColorBrush     = user32.NewProc("GetSysColorBrush")
	getWindowText        = user32.NewProc("GetWindowTextW")
	getWindowTextLength  = user32.NewProc("GetWindowTextLengthW")
	isDialogMessage      = user32.NewProc("IsDialogMessageW")
	loadCursor           = user32.NewProc("LoadCursorW")
	postMessage          = user32.NewProc("PostMessageW")
	registerClass        = user32.NewProc("RegisterClassW")
	releaseDC            = user32.NewProc("ReleaseDC")
	scrollWindowEx       = user32.NewProc("ScrollWindowEx")
	sendMessage          = user32.NewProc("SendMessageW")
	setFocus             = user32.NewProc("SetFocus")
	setForegroundWindow  = user32.NewProc("SetForegroundWindow")
	setScrollInfo        = user32.NewProc("SetScrollInfo")
	setThreadDpi         = user32.NewProc("SetThreadDpiAwarenessContext")
	setTimer             = user32.NewProc("SetTimer")
	setWindowPos         = user32.NewProc("SetWindowPos")
	setWindowText        = user32.NewProc("SetWindowTextW")
	systemParametersInfo = user32.NewProc("SystemParametersInfoW")
	translateMessage     = user32.NewProc("TranslateMessage")
	createFontIndirect   = gdi32.NewProc("CreateFontIndirectW")
	deleteObject         = gdi32.NewProc("DeleteObject")
	selectObject         = gdi32.NewProc("SelectObject")
	setBkColor           = gdi32.NewProc("SetBkColor")
	setTextColor         = gdi32.NewProc("SetTextColor")
	getModuleHandle      = kernel32.NewProc("GetModuleHandleW")
	initCommonControls   = comctl32.NewProc("InitCommonControlsEx")
)

// call: what a pointer points to stays in place until it returns, but only if the
// pointer is converted in the list of its arguments.
//
//go:uintptrescapes
func call(p *windows.LazyProc, args ...uintptr) uintptr {
	r, _, _ := p.Call(args...)
	return r
}

func wide(s string) *uint16 {
	p, err := windows.UTF16PtrFromString(s)
	if err != nil { // a NUL, which no checked review has
		p, _ = windows.UTF16PtrFromString("?")
	}
	return p
}

type event struct {
	what uint32 // wmCommand, wmClose, wmTimer or wmDone
	// Of wmCommand: a button, or a change in a field.
	control, change int32
}

// events is what the person did in the window shown. There is one at a time, and only
// its thread uses this.
var events []event

// onPINChange, if set, runs while the PIN's field reports a change: whoever changed it
// finds the button right as soon as the field has the text. Like events, it belongs to
// the window shown.
var onPINChange func()

// onMessage handles the messages of both classes.
func onMessage(window uintptr, message uint32, w, l uintptr) uintptr {
	switch message {
	case wmCommand:
		e := event{message, int32(w & 0xffff), int32(w >> 16 & 0xffff)}
		if e.control == pinID && e.change == enChange && onPINChange != nil {
			onPINChange()
		}
		events = append(events, e)
	case wmClose, wmTimer, wmDone:
		events = append(events, event{what: message})
	case wmVScroll:
		scrollBar(window, int32(w&0xffff))
		return 0
	case wmCtlColorStatic:
		color := uintptr(colorWindowText)
		if call(getDlgCtrlID, l) == nameID {
			color = colorGray
		}
		call(setTextColor, w, call(getSysColor, color))
		call(setBkColor, w, call(getSysColor, colorWindow))
		return call(getSysColorBrush, colorWindow)
	default:
		return call(defWindowProc, window, uintptr(message), w, l)
	}
	// GetMessage doesn't return for a message that was sent, not posted, as screen
	// readers do. This wakes it.
	call(postMessage, window, wmNull, 0, 0)
	return 0
}

// scrollTo moves the details to where next says.
func scrollTo(details uintptr, next func(i scrollInfo) int32) {
	i := scrollInfo{mask: sifAll}
	i.size = uint32(unsafe.Sizeof(i))
	if call(getScrollInfo, details, sbVert, uintptr(unsafe.Pointer(&i))) == 0 {
		return
	}
	before := i.pos
	i.pos, i.mask = next(i), sifPos
	// Keeps the position within the range and says what it became.
	after := int32(call(setScrollInfo, details, sbVert, uintptr(unsafe.Pointer(&i)), 1))
	call(scrollWindowEx, details, 0, uintptr(before-after), 0, 0, 0, 0, swScrollChildren|swInvalidate|swErase)
}

func line(i scrollInfo) int32 { return max(int32(i.page)/10, 1) }

func scrollBar(details uintptr, how int32) {
	scrollTo(details, func(i scrollInfo) int32 {
		switch how { // SB_LINEUP and so on
		case 0:
			return i.pos - line(i)
		case 1:
			return i.pos + line(i)
		case 2:
			return i.pos - int32(i.page)
		case 3:
			return i.pos + int32(i.page)
		case 4, 5:
			return i.trackingPos
		case 6:
			return 0
		case 7:
			return i.max
		}
		return i.pos
	})
}

var register = sync.OnceFunc(func() {
	procedure := syscall.NewCallback(onMessage)
	for _, name := range []string{windowClassName, detailsClassName} {
		n, _ := windows.UTF16PtrFromString(name)
		c := windowClass{procedure: procedure, instance: call(getModuleHandle, 0), cursor: call(loadCursor, 0, idcArrow),
			background: call(getSysColorBrush, colorWindow), name: n}
		call(registerClass, uintptr(unsafe.Pointer(&c)))
	}
})

// shown is a window being built or shown, on the thread that made it.
type shown struct {
	window, details uintptr
	font, code      uintptr // code is monospaced
	dpi             int32
	oldDPI          uintptr
}

const (
	windowStyle   = wsPopup | wsCaption | wsSysMenu | wsClipChildren
	windowExStyle = wsExDlgModalFrame | wsExControlParent
)

// create makes an empty window. The caller closes it, on the same goroutine.
func create(title string) *shown {
	runtime.LockOSThread()
	register()
	events, onPINChange = nil, nil
	s := &shown{}
	// Windows scales this window itself on a screen with another scale.
	s.oldDPI = call(setThreadDpi, dpiSystemAware)
	s.dpi = int32(call(getDpiForSystem))
	m := nonClientMetrics{}
	m.size = uint32(unsafe.Sizeof(m))
	call(systemParametersInfo, spiGetNonClientMetrics, uintptr(m.size), uintptr(unsafe.Pointer(&m)), 0)
	s.font = call(createFontIndirect, uintptr(unsafe.Pointer(&m.font)))
	mono := m.font
	// lfFaceName, 32 UTF-16 letters, comes after 28 bytes.
	face := (*[32]uint16)(unsafe.Pointer(&mono[7]))
	clear(face[:])
	copy(face[:], utf16.Encode([]rune("Consolas")))
	s.code = call(createFontIndirect, uintptr(unsafe.Pointer(&mono)))
	s.window = call(createWindowEx, windowExStyle, uintptr(unsafe.Pointer(wide(windowClassName))), uintptr(unsafe.Pointer(wide(title+" - WorkFort"))), windowStyle,
		0, 0, 0, 0, 0, 0, call(getModuleHandle, 0), 0)
	return s
}

func (s *shown) close() {
	call(destroyWindow, s.window)
	call(deleteObject, s.font)
	call(deleteObject, s.code)
	call(setThreadDpi, s.oldDPI)
	events, onPINChange = nil, nil
	runtime.UnlockOSThread()
}

func (s *shown) px(size int32) int32 { return size * s.dpi / 96 }

// height is a text's in pixels, wrapped as its control wraps it.
func (s *shown) height(text string, font uintptr, width int32) int32 {
	area := rect{right: width}
	context := call(getDC, s.window)
	old := call(selectObject, context, font)
	call(drawText, context, uintptr(unsafe.Pointer(wide(text))), ^uintptr(0), uintptr(unsafe.Pointer(&area)), dtCalcRect|dtWordBreak|dtEditControl|dtNoPrefix)
	call(selectObject, context, old)
	call(releaseDC, s.window, context)
	return area.bottom
}

// add adds a control, with its place in pixels.
func (s *shown) add(parent uintptr, class, text string, style uintptr, id, x, y, width, height int32) uintptr {
	c := call(createWindowEx, 0, uintptr(unsafe.Pointer(wide(class))), uintptr(unsafe.Pointer(wide(text))), wsChild|wsVisible|style, uintptr(x), uintptr(y), uintptr(width), uintptr(height),
		parent, uintptr(id), call(getModuleHandle, 0), 0)
	call(sendMessage, c, wmSetFont, s.font, 0)
	return c
}

// text adds plain text: no & shortcuts, and long words are broken, not cut off.
func (s *shown) text(parent uintptr, text string, id, x, y, width, height int32) uintptr {
	return s.add(parent, "STATIC", text, ssEditControl|ssNoPrefix, id, x, y, width, height)
}

// addDetails adds the rows of the review below top and returns where they end. Only they
// scroll.
func (s *shown) addDetails(lines []hardwarekey.Line, top, most int32) int32 {
	names, values, gap, edge := s.px(namesWidth), s.px(valuesWidth), s.px(rowGap), s.px(margin)
	all := 2*edge - gap
	var heights []int32
	font := func(l hardwarekey.Line) uintptr {
		if l.Code {
			return s.code
		}
		return s.font
	}
	for _, l := range lines {
		h := max(s.height(l.Name, s.font, names), s.height(l.Value, font(l), values))
		heights = append(heights, h)
		all += h + gap
		if l.Apart {
			all += s.px(apart)
		}
	}
	visible := min(all, s.px(most))
	s.details = s.add(s.window, detailsClassName, "", wsVScroll|wsClipChildren, 0, 0, top, s.px(windowWidth), visible)
	// The bar hides if everything fits.
	i := scrollInfo{mask: sifRange | sifPage, max: all - 1, page: uint32(visible)}
	i.size = uint32(unsafe.Sizeof(i))
	call(setScrollInfo, s.details, sbVert, uintptr(unsafe.Pointer(&i)), 1)
	y := edge
	for n, l := range lines {
		if l.Apart {
			y += s.px(apart)
		}
		s.text(s.details, l.Name, nameID, edge, y, names, heights[n])
		call(sendMessage, s.text(s.details, l.Value, 0, 2*edge+names, y, values, heights[n]), wmSetFont, font(l), 0)
		y += heights[n] + gap
	}
	return top + visible
}

type button struct {
	id       int32
	label    string
	disabled bool // from the start, before anyone can click it
}

// finish adds the buttons at the bottom right, the first one as the default, and shows
// the window in the middle of the screen.
func (s *shown) finish(width, y int32, front bool, buttons ...button) {
	edge, height := s.px(margin), s.px(buttonHeight)
	// About 7 pixels per letter at 96 dpi.
	size := func(b button) int32 { return s.px(max(int32(len(b.label))*7+32, 88)) }
	x := width - edge + s.px(8)
	for _, b := range buttons {
		x -= size(b) + s.px(8)
	}
	for n, b := range buttons {
		style := uintptr(wsTabStop)
		if n == 0 {
			style |= bsDefPushButton
		}
		if b.disabled {
			style |= wsDisabled
		}
		s.add(s.window, "BUTTON", b.label, style, b.id, x, y, size(b), height)
		x += size(b) + s.px(8)
	}
	frame := rect{right: width, bottom: y + height + edge}
	call(adjustWindowRectEx, uintptr(unsafe.Pointer(&frame)), windowStyle, 0, windowExStyle)
	w, h := frame.right-frame.left, frame.bottom-frame.top
	var area rect
	call(systemParametersInfo, spiGetWorkArea, 0, uintptr(unsafe.Pointer(&area)), 0)
	flags := uintptr(swpShowWindow)
	if !front { // someone may be typing elsewhere
		flags |= swpNoActivate
	}
	call(setWindowPos, s.window, 0, uintptr(area.left+(area.right-area.left-w)/2), uintptr(area.top+max((area.bottom-area.top-h)/2, 0)),
		uintptr(w), uintptr(h), flags)
	if front {
		call(setForegroundWindow, s.window)
	}
}

func (s *shown) control(id int32) uintptr { return call(getDlgItem, s.window, uintptr(id)) }
func (s *shown) focus(id int32)           { call(setFocus, s.control(id)) }
func (s *shown) enable(id int32, on bool) {
	var v uintptr
	if on {
		v = 1
	}
	call(enableWindow, s.control(id), v)
}

// next waits for what the person does. False if the thread gets no more messages.
func (s *shown) next() (event, bool) {
	for {
		if len(events) > 0 {
			e := events[0]
			events = events[1:]
			return e, true
		}
		var m winMessage
		if int32(call(getMessage, uintptr(unsafe.Pointer(&m)), 0, 0, 0)) <= 0 {
			return event{}, false
		}
		var where func(i scrollInfo) int32
		switch {
		case m.message == wmKeyDown && m.wParam == vkPrior:
			where = func(i scrollInfo) int32 { return i.pos - int32(i.page) }
		case m.message == wmKeyDown && m.wParam == vkNext:
			where = func(i scrollInfo) int32 { return i.pos + int32(i.page) }
		case m.message == wmMouseWheel: // the upper half is signed, in 1/120 turns, up if positive
			where = func(i scrollInfo) int32 { return i.pos - int32(int16(m.wParam>>16))*3*line(i)/120 }
		}
		if where != nil && s.details != 0 {
			scrollTo(s.details, where)
		} else if call(isDialogMessage, s.window, uintptr(unsafe.Pointer(&m))) == 0 {
			call(translateMessage, uintptr(unsafe.Pointer(&m)))
			call(dispatchMessage, uintptr(unsafe.Pointer(&m)))
		}
	}
}

// takePIN takes the PIN out of its field.
func (s *shown) takePIN() *hardwarekey.PIN {
	field := s.control(pinID)
	var text [maxPIN + 1]uint16
	defer clear(text[:])
	n := call(getWindowText, field, uintptr(unsafe.Pointer(&text[0])), uintptr(len(text)))
	// As long as the PIN, to overwrite it in the field.
	call(setWindowText, field, uintptr(unsafe.Pointer(wide(strings.Repeat("0", maxPIN)))))
	call(setWindowText, field, uintptr(unsafe.Pointer(wide(""))))
	// Large enough from the start, so that no copy is left behind.
	pin := make([]byte, 0, maxPIN*3)
	for i := 0; i < int(n); i++ {
		r := rune(text[i])
		if utf16.IsSurrogate(r) {
			r = utf16.DecodeRune(r, rune(text[i+1])) // text ends with a zero
			if r != utf8.RuneError {
				i++
			}
		}
		pin = utf8.AppendRune(pin, r)
	}
	return hardwarekey.NewPIN(pin)
}

func (Native) Ask(r hardwarekey.Review, asksPIN, front bool) Answer {
	s := create(r.Title)
	defer s.close()
	edge, names, field, values := s.px(margin), s.px(namesWidth), s.px(fieldHeight), s.px(valuesWidth)
	top := int32(0)
	if r.Intro != "" {
		width := s.px(windowWidth) - 2*edge
		height := s.height(r.Intro, s.font, width)
		s.text(s.window, r.Intro, 0, edge, edge, width, height)
		top = edge + height
	}
	most := int32(maxDetails)
	if r.Short {
		most = briefDetails
	}
	x, y := 2*edge+names, s.addDetails(r.Lines, top, most)+edge

	var keys uintptr
	if len(r.Keys) > 0 {
		s.text(s.window, keyLabel, nameID, edge, y+s.px(4), names, field)
		// The height includes the open list.
		keys = s.add(s.window, "COMBOBOX", "", wsTabStop|wsVScroll|cbsDropDown, keysID, x, y, values, field*8)
		for _, k := range r.Keys {
			call(sendMessage, keys, cbAddString, 0, uintptr(unsafe.Pointer(wide(k))))
		}
		call(sendMessage, keys, cbSetCurSel, uintptr(r.Key), 0) // reports no change
		y += field + edge
		s.text(s.window, string(r.PIN), nameID, edge, y+s.px(4), names, field)
	}
	if asksPIN {
		pin := s.add(s.window, "EDIT", "", wsTabStop|wsBorder|esPassword|esAutoHScroll, pinID, x, y, values, field)
		call(sendMessage, pin, emSetLimitText, maxPIN, 0)
		defer func() { s.takePIN().Wipe() }() // however it ends
		y += field + s.px(rowGap)
		hint := otherPIN(r.PIN)
		height := s.height(hint, s.font, values)
		s.text(s.window, hint, nameID, x, y, values, height)
		y += height + edge
	} else if keys != 0 {
		s.text(s.window, systemPIN, 0, x, y+s.px(4), values, field)
		y += field + edge
	}
	s.finish(s.px(windowWidth), y, front, button{id: acceptID, label: r.Button(), disabled: true}, button{id: closeID, label: "Cancel"})
	if front && asksPIN {
		s.focus(pinID)
	} else if front && keys != 0 {
		s.focus(keysID)
	} else if front {
		s.focus(closeID)
	}
	since := time.Now()
	call(setTimer, s.window, 1, uintptr((pause+50*time.Millisecond)/time.Millisecond), 0) // ends with the window
	agreeable := func() bool {
		return time.Since(since) >= pause && (!asksPIN || call(getWindowTextLength, s.control(pinID)) > 0)
	}
	onPINChange = func() { s.enable(acceptID, agreeable()) }
	for {
		e, ok := s.next()
		switch {
		case !ok, e.what == wmClose, e == event{wmCommand, closeID, bnClicked}:
			return Answer{Kind: Closed}
		// Also checked here: Enter works without the button.
		case e == event{wmCommand, acceptID, bnClicked} && agreeable():
			if asksPIN {
				return Answer{Kind: Agreed, PIN: s.takePIN()}
			}
			return Answer{Kind: Agreed, PIN: hardwarekey.NewPIN(nil)}
		case e == event{wmCommand, keysID, cbnSelChange}:
			if chosen := int(int32(call(sendMessage, keys, cbGetCurSel, 0, 0))); chosen >= 0 && chosen != r.Key {
				return Answer{Kind: OtherKey, Key: chosen}
			}
		case e.what == wmTimer:
			s.enable(acceptID, agreeable())
		}
	}
}

// message shows a window with nothing but a step and one button.
func message(title string, step Step, label string, front bool) *shown {
	s := create(title)
	edge, width := s.px(margin), s.px(messageWidth)
	inner, y := width-2*edge, edge
	add := func(text string) {
		height := s.height(text, s.font, inner)
		s.text(s.window, text, 0, edge, y, inner, height)
		y += height + edge
	}
	add(step.Text)
	if step.Working {
		s.movingBar(edge, y, inner, s.px(barHeight))
		y += s.px(barHeight) + edge
	}
	if step.Note != "" {
		add(step.Note)
	}
	s.finish(width, y, front, button{id: closeID, label: label})
	return s
}

// movingBar says that something goes on, not how far it is. It stands still for people who
// switched off animations.
func (s *shown) movingBar(x, y, width, height int32) {
	classes := [2]uint32{8, iccProgress} // INITCOMMONCONTROLSEX: its size, and what to load
	call(initCommonControls, uintptr(unsafe.Pointer(&classes)))
	bar := s.add(s.window, progressClassName, "", pbsMarquee, 0, x, y, width, height)
	moves := int32(1)
	call(systemParametersInfo, spiGetClientAnimation, 0, uintptr(unsafe.Pointer(&moves)), 0)
	if moves != 0 {
		call(sendMessage, bar, pbmSetMarquee, 1, 0)
	}
}

// closes: Enter sends acceptID, although there is no such button.
func closes(e event) bool {
	return e.what == wmClose || e.what == wmCommand && slices.Contains([]int32{acceptID, closeID}, e.control) && e.change == bnClicked
}

func (Native) Wait(step Step, cancel *hardwarekey.Cancel, work func(uintptr)) {
	// Without the focus on Cancel: Enter may still be held down.
	s := message(waitTitle, step, "Cancel", true)
	defer s.close()
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		defer call(postMessage, s.window, wmDone, 0, 0) // the window stays until it came
		work(s.window)
	}()
	for {
		e, ok := s.next()
		if !ok {
			cancel.Cancel()
		}
		if !ok || e.what == wmDone {
			<-finished
			return
		}
		if closes(e) && e.control != acceptID {
			cancel.Cancel()
			s.enable(closeID, false)
		}
	}
}

func (Native) Report(text string, _, front bool) {
	s := message(reportTitle, Step{Text: text}, "Close", front)
	defer s.close()
	if front {
		s.focus(closeID)
	}
	for {
		if e, ok := s.next(); !ok || closes(e) {
			return
		}
	}
}

func (Native) SystemAsksFIDOPIN() bool { return true }

func (Native) WithKey(fido bool, window uintptr, work func(hardwarekey.Key) error) error {
	return device.With(fido, window, work)
}
