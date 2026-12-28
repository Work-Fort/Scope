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
	w := &Window{Options: Options{Page: loopback.Bootstrap{Origin: origin}}, id: ^uintptr(0)}
	defer handlers.Range(func(h, id any) bool {
		if id == w.id {
			handlers.Delete(h)
		}
		return true
	})
	view, view4 := newFake(t, ""), newFake(t, "")
	if err := w.refuse(view.object, view4.object); err != nil {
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
		{"a permission", view, viewAddPermission, "", []fakeCall{{permPutState, permissionDeny}}},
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
	runtime.KeepAlive(view)
	runtime.KeepAlive(view4)
}
