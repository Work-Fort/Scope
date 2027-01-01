// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"runtime"
	"slices"
	"syscall"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

// fake is a COM object that notes the calls it gets. It stands in for WebView2, so
// that a request needs no camera or location service to come up.
type fake struct {
	object *object
	calls  []fakeCall
	uri    string
	kind   uint32  // of a permission
	gives  *object // the request of a request's arguments, or a new response
}

type fakeCall struct {
	method int
	arg    uintptr
}

var (
	fakes = map[uintptr]*fake{} // by the address of the object
	// The methods that tests expect. Go can't free callbacks, so they are made once.
	fakeMethods = func() *[128]uintptr {
		var m [128]uintptr
		for i := range m {
			m[i] = syscall.NewCallback(func(this, arg uintptr) uintptr {
				f := fakes[this]
				if i == comRelease {
					return 0
				}
				f.calls = append(f.calls, fakeCall{i, arg})
				return 0
			})
		}
		return &m
	}()
	fakeURI = syscall.NewCallback(func(this uintptr, out *unsafe.Pointer) uintptr {
		text, _ := windows.UTF16FromString(fakes[this].uri)
		size := uintptr(len(text) * 2)
		p, _, _ := windows.NewLazySystemDLL("ole32.dll").NewProc("CoTaskMemAlloc").Call(size)
		copy(unsafe.Slice((*uint16)(ptr(p)), len(text)), text)
		*out = ptr(p)
		return 0
	})
	fakeKind = syscall.NewCallback(func(this uintptr, out *uint32) uintptr {
		*out = fakes[this].kind
		return 0
	})
	fakeGet = syscall.NewCallback(func(this uintptr, out **object) uintptr {
		*out = fakes[this].gives
		return 0
	})
	fakeResponse = syscall.NewCallback(func(this, content, status, reason, headers uintptr, out **object) uintptr {
		f := fakes[this]
		f.calls = append(f.calls, fakeCall{envCreateResponse, status})
		*out = f.gives
		return 0
	})
)

func newFake(t *testing.T, uri string) *fake {
	methods := *fakeMethods
	if uri != "" {
		methods[argsGetURI] = fakeURI
	}
	f := &fake{object: &object{&methods}, uri: uri}
	p := uintptr(unsafe.Pointer(f.object))
	fakes[p] = f
	t.Cleanup(func() { delete(fakes, p) })
	return f
}

// The handlers that every window registers refuse whatever the machine has. They
// are the ones of lock, called as WebView2 calls them.
func TestPermissionsAreDenied(t *testing.T) {
	w := &Window{Options: Options{Camera: true, Page: loopback.Bootstrap{Origin: origin, PreviewOrigin: "http://pv-4567.localhost:40002"}}, id: ^uintptr(0)}
	defer handlers.Range(func(h, id any) bool {
		if id == w.id {
			handlers.Delete(h)
		}
		return true
	})
	env, view, view4 := newFake(t, ""), newFake(t, ""), newFake(t, "")
	if err := w.refuse(env.object, view.object, view4.object); err != nil {
		t.Fatal(err)
	}
	registered := func(on *fake, method int) uintptr {
		i := slices.IndexFunc(on.calls, func(c fakeCall) bool { return c.method == method })
		if i < 0 {
			t.Fatalf("no handler by method %d", method)
		}
		return on.calls[i].arg
	}
	for _, x := range []struct {
		what   string
		on     *fake
		method int
		uri    string
		want   []fakeCall
	}{
		{"a new window", view, viewAddNewWindow, "", []fakeCall{{winPutHandled, 1}}},
		{"a download", view4, view4AddDownload, "", []fakeCall{{downloadCancel, 1}}},
		{"leaving", view, viewAddNavigation, "https://example.com/", []fakeCall{{navPutCancel, 1}}},
		{"a frame that leaves", view, viewAddFrameNav, "https://example.com/", []fakeCall{{navPutCancel, 1}}},
		{"control: staying", view, viewAddNavigation, origin + "/a", nil},
	} {
		h := (*handler)(ptr(registered(x.on, x.method)))
		args := newFake(t, x.uri)
		syscall.SyscallN(h.methods[3], uintptr(unsafe.Pointer(h)), 0, uintptr(unsafe.Pointer(args.object)))
		if !slices.Equal(args.calls, x.want) {
			t.Errorf("%s: calls %v, want %v", x.what, args.calls, x.want)
		}
	}

	permission := (*handler)(ptr(registered(view, viewAddPermission)))
	asks := func(uri string, kind uint32) []fakeCall {
		args := newFake(t, uri)
		args.kind = kind
		args.object.methods[permGetKind] = fakeKind
		syscall.SyscallN(permission.methods[3], uintptr(unsafe.Pointer(permission)), 0, uintptr(unsafe.Pointer(args.object)))
		return args.calls
	}
	denied, prompt := []fakeCall{{permPutState, permissionDeny}}, []fakeCall{{permPutState, permissionAsk}}
	for kind := range uint32(16) { // 1 is the microphone; 0 and those after 12 are for what we don't know
		want := denied
		if kind == permissionCam {
			want = prompt
		}
		if got := asks(origin+"/", kind); !slices.Equal(got, want) {
			t.Errorf("permission %d for the page: %v, want %v", kind, got, want)
		}
		for _, uri := range []string{"http://pv-4567.localhost:40002/", "https://example.com/", origin + "0/"} {
			if got := asks(uri, kind); !slices.Equal(got, denied) {
				t.Errorf("permission %d for %s: %v", kind, uri, got)
			}
		}
	}
	w.Camera = false
	if got := asks(origin+"/", permissionCam); !slices.Equal(got, denied) {
		t.Errorf("the camera in a window without it: %v", got)
	}

	// The request for a document, which WebView2 may send before it hears of a cancel.
	response := newFake(t, "")
	env.gives = response.object
	env.object.methods[envCreateResponse] = fakeResponse
	registered(view, viewAddRequestFilter) // without it WebView2 asks about none
	for address, refused := range map[string]bool{"https://example.com/": true, origin + "0/": true, origin + "/a": false} {
		h := (*handler)(ptr(registered(view, viewAddRequest)))
		request, args := newFake(t, address), newFake(t, "")
		args.gives = request.object
		args.object.methods[reqGetRequest] = fakeGet
		env.calls = nil
		syscall.SyscallN(h.methods[3], uintptr(unsafe.Pointer(h)), 0, uintptr(unsafe.Pointer(args.object)))
		var made, put []fakeCall
		if refused {
			made = []fakeCall{{envCreateResponse, 403}}
			put = []fakeCall{{reqPutResponse, uintptr(unsafe.Pointer(response.object))}}
		}
		if !slices.Equal(env.calls, made) || !slices.Equal(args.calls, put) {
			t.Errorf("a request to %s: %v and %v, want %v and %v", address, env.calls, args.calls, made, put)
		}
		runtime.KeepAlive(request)
	}
	runtime.KeepAlive(env)
	runtime.KeepAlive(response)
	runtime.KeepAlive(view)
	runtime.KeepAlive(view4)
}
