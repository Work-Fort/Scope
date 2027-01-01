// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

// The methods of WebView2's COM interfaces by their place in the table (WebView2.h).
// We call them ourselves: the generated Go bindings leave out the inherited methods
// of ICoreWebView2_2 and later, so they call others than they name.
const (
	envCreateResponse     = 4  // ICoreWebView2Environment
	env2CreateRequest     = 8  // ICoreWebView2Environment2
	env10CreateOptions    = 20 // ICoreWebView2Environment10
	env10CreateController = 21
	optPutInPrivate       = 6 // ICoreWebView2ControllerOptions

	ctlPutVisible = 4 // ICoreWebView2Controller
	ctlPutBounds  = 6
	ctlMoveFocus  = 12
	ctlClose      = 24
	ctlGetView    = 25

	viewGetSettings      = 3 // ICoreWebView2
	viewAddNavigation    = 7
	viewAddFrameNav      = 17
	viewAddPermission    = 23
	viewAddStartScript   = 27
	viewExecuteScript    = 29
	viewReload           = 31
	viewAddNewWindow     = 44
	viewAddRequest       = 55
	viewAddRequestFilter = 57
	view2NavigateRequest = 63 // ICoreWebView2_2
	view4AddDownload     = 75 // ICoreWebView2_4

	setWebMessages  = 6 // ICoreWebView2Settings
	setDevTools     = 12
	setHostObjects  = 16
	setErrorPage    = 20
	setStatusBar    = 10
	argsGetURI      = 3 // of navigation, new window and permission; of a request too
	permGetKind     = 4
	navPutCancel    = 8
	winPutHandled   = 6
	reqGetRequest   = 3
	reqPutResponse  = 5
	documents       = 1 // COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT
	permPutState    = 7
	downloadCancel  = 5
	permissionAsk   = 0 // COREWEBVIEW2_PERMISSION_STATE_DEFAULT
	permissionDeny  = 2
	permissionCam   = 2 // COREWEBVIEW2_PERMISSION_KIND_CAMERA
	comQuery        = 0
	comRelease      = 2
	noInterface     = 0x80004002
	coInitApartment = 2
)

var (
	iidUnknown       = windows.GUID{Data4: [8]byte{0xC0, 0, 0, 0, 0, 0, 0, 0x46}}
	iidEnvironment10 = windows.GUID{Data1: 0xEE0EB9DF, Data2: 0x6F12, Data3: 0x46CE, Data4: [8]byte{0xB5, 0x3F, 0x3F, 0x47, 0xB9, 0xC9, 0x28, 0xE0}}
	iidEnvironment2  = windows.GUID{Data1: 0x41F3632B, Data2: 0x5EF4, Data3: 0x404F, Data4: [8]byte{0xAD, 0x82, 0x2D, 0x60, 0x6C, 0x5A, 0x9A, 0x21}}
	iidView2         = windows.GUID{Data1: 0x9E8F0CF8, Data2: 0xE670, Data3: 0x4B5E, Data4: [8]byte{0xB2, 0xBC, 0x73, 0xE0, 0x61, 0xE3, 0x18, 0x4C}}
	iidView4         = windows.GUID{Data1: 0x20D02D59, Data2: 0x6DF2, Data3: 0x42DC, Data4: [8]byte{0xBD, 0x06, 0xF9, 0x8A, 0x69, 0x4B, 0x13, 0x02}}
)

// object is a COM object: its first word points to its methods. The directive of
// call keeps what its arguments point to alive until it returns.
type object struct{ methods *[128]uintptr }

//go:uintptrescapes
func (o *object) call(method int, args ...uintptr) error {
	hr, _, _ := syscall.SyscallN(o.methods[method], append([]uintptr{uintptr(unsafe.Pointer(o))}, args...)...)
	if int32(hr) < 0 {
		return fmt.Errorf("WebView2: method %d: %#x", method, uint32(hr))
	}
	return nil
}

func (o *object) as(iid *windows.GUID) (*object, error) {
	var out *object
	err := o.call(comQuery, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out)))
	return out, err
}

func (o *object) release() {
	if o != nil {
		syscall.SyscallN(o.methods[comRelease], uintptr(unsafe.Pointer(o)))
	}
}

func (o *object) text(method int) string {
	var p *uint16
	if o.call(method, uintptr(unsafe.Pointer(&p))) != nil || p == nil {
		return ""
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(p))
	return windows.UTF16PtrToString(p)
}

func wide(s string) *uint16 {
	p, _ := windows.UTF16PtrFromString(s) // our texts have no NUL
	return p
}

// handler is a COM object of ours that WebView2 calls back, with two arguments
// after itself. handlers keeps it from the garbage collector until its window goes.
type handler struct {
	methods *[4]uintptr
	f       func(a, b uintptr)
}

var (
	handlerMethods = [4]uintptr{
		syscall.NewCallback(func(this *handler, iid *windows.GUID, out *unsafe.Pointer) uintptr {
			if *iid == iidUnknown {
				*out = unsafe.Pointer(this)
				return 0
			}
			*out = nil
			return noInterface
		}),
		syscall.NewCallback(func(*handler) uintptr { return 1 }),
		syscall.NewCallback(func(*handler) uintptr { return 1 }),
		syscall.NewCallback(func(this *handler, a, b uintptr) uintptr { this.f(a, b); return 0 }),
	}
	handlers sync.Map // *handler -> window ID
)

func newHandler(id uintptr, f func(a, b uintptr)) uintptr {
	h := &handler{&handlerMethods, f}
	handlers.Store(h, id)
	return uintptr(unsafe.Pointer(h))
}

// ptr is an address that the system gave us, outside Go's memory.
func ptr(p uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&p)) }

func com(p uintptr) *object { return (*object)(ptr(p)) }

type system struct {
	hwnd             uintptr
	folder           string
	controller, view *object
	env              *object  // its ICoreWebView2Environment2
	waiting          []string // scripts from before the page
}

var (
	user32          = windows.NewLazySystemDLL("user32.dll")
	createWindow    = user32.NewProc("CreateWindowExW")
	registerClass   = user32.NewProc("RegisterClassExW")
	defWindowProc   = user32.NewProc("DefWindowProcW")
	destroyWindow   = user32.NewProc("DestroyWindow")
	setWindowText   = user32.NewProc("SetWindowTextW")
	showWindow      = user32.NewProc("ShowWindow")
	getClientRect   = user32.NewProc("GetClientRect")
	getFocus        = user32.NewProc("GetFocus")
	getMessage      = user32.NewProc("GetMessageW")
	translate       = user32.NewProc("TranslateMessage")
	dispatch        = user32.NewProc("DispatchMessageW")
	postMessage     = user32.NewProc("PostMessageW")
	postQuitMessage = user32.NewProc("PostQuitMessage")
	loadCursor      = user32.NewProc("LoadCursorW")
	getWindowRect   = user32.NewProc("GetWindowRect")
	isZoomed        = user32.NewProc("IsZoomed")
	isIconic        = user32.NewProc("IsIconic")
	setForeground   = user32.NewProc("SetForegroundWindow")
	monitorFromRect = user32.NewProc("MonitorFromRect")
	isVisible       = user32.NewProc("IsWindowVisible")
	getForeground   = user32.NewProc("GetForegroundWindow")
	flashWindow     = user32.NewProc("FlashWindowEx")
	setWindowPos    = user32.NewProc("SetWindowPos")
	getDPI          = user32.NewProc("GetDpiForWindow")
	setDPIAwareness = user32.NewProc("SetProcessDpiAwarenessContext")

	className  = windows.StringToUTF16Ptr("WorkFort")
	dispatcher uintptr // a window without a surface, for Do
	module     uintptr
	hwnds      = map[uintptr]uintptr{} // to the window's ID; main thread only
)

const (
	wmDestroy  = 0x0002
	wmMove     = 0x0003
	wmSize     = 0x0005
	wmSetFocus = 0x0007
	wmClose    = 0x0010
	wmMinMax   = 0x0024 // WM_GETMINMAXINFO
	wmPosted   = 0x8001 // WM_APP+1
	wsWindow   = 0x00CF0000
	useDefault = 0x80000000
	onlyPosted = ^uintptr(2) // HWND_MESSAGE
)

type wndClass struct {
	size, style          uint32
	proc                 uintptr
	classExtra, wndExtra int32
	module, icon, cursor uintptr
	background           uintptr
	menu, name           *uint16
	iconSmall            uintptr
}

func windowProc(hwnd, message, w, l uintptr) uintptr {
	switch message {
	case wmPosted:
		runPosted(w)
		return 0
	case wmSize:
		if win := find(hwnds[hwnd]); win != nil {
			win.fit()
			win.report()
		}
	case wmMove:
		if win := find(hwnds[hwnd]); win != nil {
			win.report()
		}
	case wmMinMax:
		if win := find(hwnds[hwnd]); win != nil && win.MinWidth > 0 && win.MinHeight > 0 {
			// MINMAXINFO: five points, of which the fourth is the smallest size.
			info := (*[10]int32)(ptr(l))
			info[6], info[7] = int32(win.MinWidth), int32(win.MinHeight)
			return 0
		}
	case wmClose:
		if closing(hwnds[hwnd]) {
			showWindow.Call(hwnd, swHide)
			return 0
		}
	case wmSetFocus:
		if win := find(hwnds[hwnd]); win != nil {
			win.focus()
			focused(win.id)
		}
		return 0
	case wmDestroy:
		id, ok := hwnds[hwnd]
		delete(hwnds, hwnd)
		if win := find(id); ok && win != nil {
			win.end()
			gone(id)
		}
		return 0
	}
	r, _, _ := defWindowProc.Call(hwnd, message, w, l)
	return r
}

// Run shows windows until Quit. Call it on the main thread, which the caller has
// locked in an init function. start runs there first.
func Run(start func()) error {
	// They could add a remote debugger or another browser to our WebViews.
	for _, name := range []string{"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", "WEBVIEW2_USER_DATA_FOLDER"} {
		os.Unsetenv(name)
	}
	if err := windows.CoInitializeEx(0, coInitApartment); err != nil && !errors.Is(err, syscall.Errno(1)) { // S_FALSE: done before
		return err
	}
	setDPIAwareness.Call(^uintptr(3)) // per monitor, version 2; older systems lack it
	var h windows.Handle
	if err := windows.GetModuleHandleEx(0, nil, &h); err != nil {
		return err
	}
	module = uintptr(h)
	cursor, _, _ := loadCursor.Call(0, 32512) // IDC_ARROW
	class := wndClass{proc: syscall.NewCallback(windowProc), module: module, cursor: cursor, background: 6, name: className}
	class.size = uint32(unsafe.Sizeof(class))
	if r, _, err := registerClass.Call(uintptr(unsafe.Pointer(&class))); r == 0 {
		return err
	}
	var err error
	if dispatcher, _, err = createWindow.Call(0, uintptr(unsafe.Pointer(className)), 0, 0, 0, 0, 0, 0, onlyPosted, 0, module, 0); dispatcher == 0 {
		return err
	}
	Do(start)
	var message [64]byte // MSG has 48
	for {
		r, _, err := getMessage.Call(uintptr(unsafe.Pointer(&message)), 0, 0, 0)
		if int32(r) == -1 {
			return err
		}
		if r == 0 {
			return nil
		}
		translate.Call(uintptr(unsafe.Pointer(&message)))
		dispatch.Call(uintptr(unsafe.Pointer(&message)))
	}
}

func Quit() { Do(func() { postQuitMessage.Call(0) }) }

func post(id uintptr) { postMessage.Call(dispatcher, wmPosted, id, 0) }

// created takes the browser that WebView2 has started for one window.
type created func(env *object, err error)

func (f created) EnvironmentCompleted(code webviewloader.HRESULT, env *webviewloader.ICoreWebView2Environment) webviewloader.HRESULT {
	if code < 0 || env == nil {
		f(nil, fmt.Errorf("WebView2: no browser: %#x", uint32(code)))
		return 0
	}
	f((*object)(unsafe.Pointer(env)), nil)
	return 0
}

// open returns before the page is there: WebView2 answers through the event loop.
func (w *Window) open() error {
	n := &w.native
	var err error
	// A folder of its own: other cookies, other processes.
	if n.folder, err = os.MkdirTemp("", "workfort-webview-"); err != nil {
		return err
	}
	width, height := w.size()
	x, y := uintptr(useDefault), uintptr(useDefault)
	if p := w.Place; p != nil {
		at := rect{int32(p.X), int32(p.Y), int32(p.X + width), int32(p.Y + height)}
		if monitor, _, _ := monitorFromRect.Call(uintptr(unsafe.Pointer(&at)), 0); monitor != 0 { // it may be gone since
			x, y = uintptr(p.X), uintptr(p.Y)
		}
	}
	n.hwnd, _, err = createWindow.Call(0, uintptr(unsafe.Pointer(className)), uintptr(unsafe.Pointer(wide(w.Title))), wsWindow,
		x, y, uintptr(width), uintptr(height), 0, 0, module, 0)
	if n.hwnd == 0 {
		os.RemoveAll(n.folder)
		return err
	}
	hwnds[n.hwnd] = w.id
	switch {
	case w.Hidden:
	case w.Background:
		showWindow.Call(n.hwnd, swNoActivate)
	case w.Place != nil && w.Place.Maximized:
		showWindow.Call(n.hwnd, swMaximize)
	default:
		showWindow.Call(n.hwnd, swShow)
	}
	err = webviewloader.CreateCoreWebView2EnvironmentWithOptions(created(func(env *object, err error) {
		if err == nil {
			err = w.start(env)
		}
		if err != nil {
			w.failed(err)
		}
	}), webviewloader.WithUserDataFolder(n.folder))
	if err != nil {
		destroyWindow.Call(n.hwnd)
	}
	return err
}

// failed: a window that can't be locked down shows nothing.
func (w *Window) failed(err error) {
	fmt.Fprintln(os.Stderr, "WorkFort can't show its window:", err)
	if find(w.id) != nil {
		destroyWindow.Call(w.native.hwnd)
	}
}

func (w *Window) start(env *object) error {
	if find(w.id) == nil { // closed meanwhile
		return nil
	}
	env2, err := env.as(&iidEnvironment2)
	if err != nil {
		return err
	}
	w.native.env = env2 // end releases it
	env10, err := env.as(&iidEnvironment10)
	if err != nil {
		return err
	}
	defer env10.release()
	var options *object
	if err := env10.call(env10CreateOptions, uintptr(unsafe.Pointer(&options))); err != nil {
		return err
	}
	defer options.release()
	if err := options.call(optPutInPrivate, 1); err != nil { // nothing on the disk
		return err
	}
	return env10.call(env10CreateController, w.native.hwnd, uintptr(unsafe.Pointer(options)), newHandler(w.id, func(code, controller uintptr) {
		if int32(code) < 0 || controller == 0 {
			w.failed(fmt.Errorf("WebView2: no view: %#x", uint32(code)))
			return
		}
		if find(w.id) == nil {
			com(controller).call(ctlClose)
			return
		}
		com(controller).call(1) // AddRef
		w.native.controller = com(controller)
		if err := w.lock(); err != nil {
			w.failed(err)
		}
	}))
}

// lock closes every way out of the page, and only then loads it.
func (w *Window) lock() error {
	n := &w.native
	if err := n.controller.call(ctlGetView, uintptr(unsafe.Pointer(&n.view))); err != nil {
		return err
	}
	var settings *object
	if err := n.view.call(viewGetSettings, uintptr(unsafe.Pointer(&settings))); err != nil {
		return err
	}
	defer settings.release()
	view2, err := n.view.as(&iidView2)
	if err != nil {
		return err
	}
	defer view2.release()
	view4, err := n.view.as(&iidView4)
	if err != nil {
		return err
	}
	defer view4.release()

	for _, err := range []error{
		settings.call(setWebMessages, 0),
		settings.call(setHostObjects, 0),
		settings.call(setDevTools, 0),
		settings.call(setErrorPage, 0),
		settings.call(setStatusBar, 0),
		w.refuse(n.env, n.view, view4),
	} {
		if err != nil {
			return err
		}
	}
	w.fit()
	if err := n.controller.call(ctlPutVisible, 1); err != nil {
		return err
	}
	if has, _, _ := getFocus.Call(); has == n.hwnd {
		w.focus() // the window got it before there was a view
	}
	// The script has to be in place before the page loads.
	return n.view.call(viewAddStartScript, uintptr(unsafe.Pointer(wide(w.startScript()))), newHandler(w.id, func(code, _ uintptr) {
		err := error(nil)
		if int32(code) < 0 {
			err = fmt.Errorf("WebView2: no start script: %#x", uint32(code))
		} else if find(w.id) != nil {
			err = w.load()
		}
		if err != nil {
			w.failed(err)
		}
	}))
}

// refuse answers what the page may ask of its window: to leave, new windows,
// permissions and downloads. view4 is view's ICoreWebView2_4, env has to outlive view.
func (w *Window) refuse(env, view, view4 *object) error {
	var token int64
	on := func(o *object, method int, f func(args *object)) error {
		return o.call(method, newHandler(w.id, func(_, args uintptr) { f(com(args)) }), uintptr(unsafe.Pointer(&token)))
	}
	navigation := func(args *object) {
		if !w.navigate(args.text(argsGetURI)) {
			args.call(navPutCancel, 1)
		}
	}
	return errors.Join(
		// A cancelled navigation leaves the page where it is. But WebView2 may send its
		// GET while it still asks (says its reference), with our cookie if the address
		// has our host name. So the request itself is answered here as well.
		on(view, viewAddNavigation, navigation),
		on(view, viewAddFrameNav, navigation),
		view.call(viewAddRequestFilter, uintptr(unsafe.Pointer(wide("*"))), documents),
		on(view, viewAddRequest, func(args *object) { w.answer(env, args) }),
		// Handled, and no window of ours. The policy of internal/loopback stops the page
		// before this: here WebView2 may already have sent the new window's request.
		on(view, viewAddNewWindow, func(args *object) { args.call(winPutHandled, 1) }),
		on(view, viewAddPermission, func(args *object) { args.call(permPutState, w.permission(args)) }),
		on(view4, view4AddDownload, func(args *object) { args.call(downloadCancel, 1) }),
	)
}

// permission lets WebView2, and then Windows, ask the user about the camera for the page
// itself. The address is that of whoever asks. All else is refused.
func (w *Window) permission(args *object) uintptr {
	var kind uint32
	if args.call(permGetKind, uintptr(unsafe.Pointer(&kind))) == nil && kind == permissionCam && w.camera(args.text(argsGetURI)) {
		return permissionAsk
	}
	return permissionDeny
}

// answer lets the request for a document go to our own server only. Any other gets an
// empty 403 and doesn't reach the network.
func (w *Window) answer(env, args *object) {
	var request, response *object
	if args.call(reqGetRequest, uintptr(unsafe.Pointer(&request))) == nil && request != nil {
		defer request.release()
		if w.navigate(request.text(argsGetURI)) {
			return
		}
	}
	err := env.call(envCreateResponse, 0, 403, uintptr(unsafe.Pointer(wide("Refused"))), uintptr(unsafe.Pointer(wide(""))), uintptr(unsafe.Pointer(&response)))
	if err == nil {
		defer response.release()
		err = args.call(reqPutResponse, uintptr(unsafe.Pointer(response)))
	}
	if err != nil {
		w.failed(err) // nothing holds the page back then
	}
}

func (w *Window) load() error {
	var request *object
	if err := w.native.env.call(env2CreateRequest, uintptr(unsafe.Pointer(wide(w.Page.Origin+"/"))), uintptr(unsafe.Pointer(wide("GET"))), 0,
		uintptr(unsafe.Pointer(wide(loopback.BootHeader+": "+w.Page.Boot))), uintptr(unsafe.Pointer(&request))); err != nil {
		return err
	}
	defer request.release()
	view2, err := w.native.view.as(&iidView2)
	if err != nil {
		return err
	}
	defer view2.release()
	if err := view2.call(view2NavigateRequest, uintptr(unsafe.Pointer(request))); err != nil {
		return err
	}
	for _, script := range w.native.waiting {
		w.run(script)
	}
	w.native.waiting = nil
	return nil
}

type rect struct{ left, top, right, bottom int32 }

func (w *Window) fit() {
	if w.native.controller == nil {
		return
	}
	var r rect
	getClientRect.Call(w.native.hwnd, uintptr(unsafe.Pointer(&r)))
	// By value: arm64 takes the 16 bytes in two registers, x86-64 by address.
	if runtime.GOARCH == "arm64" {
		half := (*[2]uintptr)(unsafe.Pointer(&r))
		w.native.controller.call(ctlPutBounds, half[0], half[1])
		return
	}
	w.native.controller.call(ctlPutBounds, uintptr(unsafe.Pointer(&r)))
}

// focus passes the keyboard on from the window to its page.
func (w *Window) focus() {
	if w.native.controller != nil {
		w.native.controller.call(ctlMoveFocus, 0) // COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC
	}
}

func (w *Window) run(script string) {
	if w.native.view == nil {
		w.native.waiting = append(w.native.waiting, script)
		return
	}
	w.native.view.call(viewExecuteScript, uintptr(unsafe.Pointer(wide(script))), 0)
}

func (w *Window) close() { destroyWindow.Call(w.native.hwnd) }

const (
	swHide       = 0
	swMaximize   = 3
	swNoActivate = 4
	swShow       = 5
	swRestore    = 9
)

func (w *Window) show() {
	how := uintptr(swShow)
	if small, _, _ := isIconic.Call(w.native.hwnd); small != 0 {
		how = swRestore
	}
	showWindow.Call(w.native.hwnd, how)
	setForeground.Call(w.native.hwnd)
}

func (w *Window) hide() { showWindow.Call(w.native.hwnd, swHide) }

func (w *Window) setTitle(title string) {
	setWindowText.Call(w.native.hwnd, uintptr(unsafe.Pointer(wide(title))))
}

func (w *Window) resize(width, height int) {
	if zoomed, _, _ := isZoomed.Call(w.native.hwnd); zoomed != 0 {
		return
	}
	dpi := uintptr(96)
	if getDPI.Find() == nil { // Windows 10 1607 and later
		if d, _, _ := getDPI.Call(w.native.hwnd); d != 0 {
			dpi = d
		}
	}
	var outer, inner rect
	getWindowRect.Call(w.native.hwnd, uintptr(unsafe.Pointer(&outer)))
	getClientRect.Call(w.native.hwnd, uintptr(unsafe.Pointer(&inner)))
	pixels := func(css int) int32 { return int32((css*int(dpi) + 95) / 96) }
	cx := pixels(width) + (outer.right - outer.left) - inner.right
	cy := pixels(height) + (outer.bottom - outer.top) - inner.bottom
	const noMove, noOrder, noActivate = 0x0002, 0x0004, 0x0010
	setWindowPos.Call(w.native.hwnd, 0, 0, 0, uintptr(cx), uintptr(cy), noMove|noOrder|noActivate)
}

func (w *Window) reload() {
	if w.native.view != nil {
		w.native.view.call(viewReload)
	}
}

func (w *Window) status() Status {
	visible, _, _ := isVisible.Call(w.native.hwnd)
	small, _, _ := isIconic.Call(w.native.hwnd)
	front, _, _ := getForeground.Call()
	return Status{Visible: visible != 0, Minimized: small != 0, Focused: front == w.native.hwnd}
}

func (w *Window) attention(on bool) {
	info := struct {
		size                  uint32
		hwnd                  uintptr
		flags, count, timeout uint32
	}{hwnd: w.native.hwnd}
	info.size = uint32(unsafe.Sizeof(info))
	if on {
		info.flags = 3 | 12 // FLASHW_ALL, FLASHW_TIMERNOFG: until the window is in front
	}
	flashWindow.Call(uintptr(unsafe.Pointer(&info)))
}

func (w *Window) report() {
	if small, _, _ := isIconic.Call(w.native.hwnd); small != 0 {
		return
	}
	var r rect
	if ok, _, _ := getWindowRect.Call(w.native.hwnd, uintptr(unsafe.Pointer(&r))); ok == 0 {
		return
	}
	zoomed, _, _ := isZoomed.Call(w.native.hwnd)
	moved(w.id, Geometry{X: int(r.left), Y: int(r.top), Width: int(r.right - r.left), Height: int(r.bottom - r.top), Maximized: zoomed != 0})
}

// The methods of IFileOpenDialog, IShellItemArray and IShellItem by their place in the table (ShObjIdl.h).
const (
	dialogShow       = 3
	dialogSetOptions = 9
	dialogGetOptions = 10
	dialogSetTitle   = 17
	dialogGetResults = 27
	itemsGetCount    = 7
	itemsGetItemAt   = 8
	itemGetName      = 5

	onlyFolders   = 0x20 | 0x40           // FOS_PICKFOLDERS, FOS_FORCEFILESYSTEM
	severalFiles  = 0x200 | 0x40 | 0x1000 // FOS_ALLOWMULTISELECT, FOS_FORCEFILESYSTEM, FOS_FILEMUSTEXIST
	fileName      = 0x80058000            // SIGDN_FILESYSPATH
	userCancelled = 0x800704C7
	inProcess     = 1
)

var (
	ole32          = windows.NewLazySystemDLL("ole32.dll")
	createInstance = ole32.NewProc("CoCreateInstance")

	clsidFileOpenDialog = windows.GUID{Data1: 0xDC1C5A9C, Data2: 0xE88A, Data3: 0x4DDE, Data4: [8]byte{0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7}}
	iidFileOpenDialog   = windows.GUID{Data1: 0xD57C7288, Data2: 0xD4AD, Data3: 0x4768, Data4: [8]byte{0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60}}
)

func showPicker(title string, folder bool) {
	endPick(askPaths(title, folder)) // the dialog runs the event loop until it closes
}

func askPaths(title string, folder bool) ([]string, error) {
	var dialog, items *object
	if r, _, _ := createInstance.Call(uintptr(unsafe.Pointer(&clsidFileOpenDialog)), 0, inProcess,
		uintptr(unsafe.Pointer(&iidFileOpenDialog)), uintptr(unsafe.Pointer(&dialog))); int32(r) < 0 || dialog == nil {
		return nil, fmt.Errorf("no file dialog: %#x", uint32(r))
	}
	defer dialog.release()
	kind := uint32(severalFiles)
	if folder {
		kind = onlyFolders
	}
	var options uint32
	if err := errors.Join(dialog.call(dialogGetOptions, uintptr(unsafe.Pointer(&options))),
		dialog.call(dialogSetOptions, uintptr(options|kind)),
		dialog.call(dialogSetTitle, uintptr(unsafe.Pointer(wide(title))))); err != nil {
		return nil, err
	}
	if r, _, _ := syscall.SyscallN(dialog.methods[dialogShow], uintptr(unsafe.Pointer(dialog)), 0); int32(r) < 0 {
		if uint32(r) == userCancelled {
			return nil, nil
		}
		return nil, fmt.Errorf("the file dialog failed: %#x", uint32(r))
	}
	if err := dialog.call(dialogGetResults, uintptr(unsafe.Pointer(&items))); err != nil {
		return nil, err
	}
	defer items.release()
	var count uint32
	if err := items.call(itemsGetCount, uintptr(unsafe.Pointer(&count))); err != nil {
		return nil, err
	}
	var paths []string
	for i := range count {
		path, err := pathAt(items, i)
		if err != nil {
			return nil, err
		}
		paths = append(paths, path)
	}
	return paths, nil
}

func pathAt(items *object, i uint32) (string, error) {
	var item *object
	if err := items.call(itemsGetItemAt, uintptr(i), uintptr(unsafe.Pointer(&item))); err != nil {
		return "", err
	}
	defer item.release()
	var name *uint16
	if err := item.call(itemGetName, fileName, uintptr(unsafe.Pointer(&name))); err != nil {
		return "", err
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(name))
	return windows.UTF16PtrToString(name), nil
}

func (w *Window) end() {
	n := &w.native
	if n.controller != nil {
		n.controller.call(ctlClose)
		n.view.release()
		n.controller.release()
		n.controller, n.view = nil, nil
	}
	n.env.release()
	n.env = nil
	handlers.Range(func(h, id any) bool {
		if id == w.id {
			// WebView2 may still hold it for a moment.
			h.(*handler).f = func(a, b uintptr) {}
		}
		return true
	})
	// The browser's processes hold the folder until they have ended.
	go removeLater(n.folder)
}

func removeLater(folder string) {
	for range 50 {
		if os.RemoveAll(folder) == nil {
			return
		}
		time.Sleep(200 * time.Millisecond)
	}
}
