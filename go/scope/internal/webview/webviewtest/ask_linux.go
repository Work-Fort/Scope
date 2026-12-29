// SPDX-License-Identifier: Apache-2.0

//go:build desktop

// Package webviewtest asks a real window for a permission as the engine does, so that
// a test needs no camera or location service, and touches it without a touchscreen.
// For tests only.
package webviewtest

/*
#cgo pkg-config: webkit2gtk-4.1
#include <webkit2/webkit2.h>

// A request of our own that notes its answer.
typedef struct { GObject parent; int allowed, denied; } WfRequest;
typedef struct { GObjectClass parent; } WfRequestClass;
static void allow(WebKitPermissionRequest *r) { ((WfRequest *)r)->allowed++; }
static void deny(WebKitPermissionRequest *r) { ((WfRequest *)r)->denied++; }
static void wf_request_answers(WebKitPermissionRequestIface *i) { i->allow = allow; i->deny = deny; }
static GType wf_request_get_type(void);
G_DEFINE_TYPE_WITH_CODE(WfRequest, wf_request, G_TYPE_OBJECT, G_IMPLEMENT_INTERFACE(WEBKIT_TYPE_PERMISSION_REQUEST, wf_request_answers))
static void wf_request_init(WfRequest *r) {}
static void wf_request_class_init(WfRequestClass *c) {}

static void ask(void *view, int *allowed, int *denied) {
	WfRequest *r = g_object_new(wf_request_get_type(), NULL);
	gboolean handled = FALSE;
	g_signal_emit_by_name(view, "permission-request", r, &handled);
	*allowed = r->allowed;
	*denied = r->denied;
	g_object_unref(r);
}

static void touch(GtkWidget *view, GdkEventType type, int finger, double x, double y) {
	GdkEvent *event = gdk_event_new(type);
	GdkDevice *pointer = gdk_seat_get_pointer(gdk_display_get_default_seat(gtk_widget_get_display(view)));
	int left, top;
	event->touch.window = g_object_ref(gtk_widget_get_window(view));
	gdk_window_get_origin(event->touch.window, &left, &top);
	event->touch.time = g_get_monotonic_time() / 1000;
	event->touch.x = x;
	event->touch.y = y;
	event->touch.x_root = left + x;
	event->touch.y_root = top + y;
	event->touch.sequence = (GdkEventSequence *)(gintptr)finger;
	gdk_event_set_device(event, pointer);
	gdk_event_set_source_device(event, pointer);
	gtk_widget_event(view, event);
	gdk_event_free(event);
}
*/
import "C"

import "unsafe"

// AskPermission returns how often the handler of a WebKitWebView allowed and denied
// one request. Call it on the main thread.
func AskPermission(view unsafe.Pointer) (allowed, denied int) {
	var a, d C.int
	C.ask(view, &a, &d)
	return int(a), int(d)
}

// The steps of a finger on a touchscreen.
const (
	Down = C.GDK_TOUCH_BEGIN
	Move = C.GDK_TOUCH_UPDATE
	Up   = C.GDK_TOUCH_END
)

// Touch gives a WebKitWebView one touch event as GTK does. Fingers count from 1.
// Call it on the main thread.
func Touch(view unsafe.Pointer, step, finger int, x, y float64) {
	C.touch((*C.GtkWidget)(view), C.GdkEventType(step), C.int(finger), C.double(x), C.double(y))
}
