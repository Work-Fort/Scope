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

// question is the message dialog on the screen, or NULL.
static GtkDialog *question(void) {
	GList *windows = gtk_window_list_toplevels();
	GtkDialog *found = NULL;
	for (GList *w = windows; w; w = w->next)
		if (GTK_IS_MESSAGE_DIALOG(w->data) && gtk_widget_get_visible(w->data))
			found = w->data;
	g_list_free(windows);
	return found;
}

enum { CHOOSE_DENY, CHOOSE_ALLOW, CHOOSE_DEFAULT, CHOOSE_CLOSE };

static char *answer(int how) {
	GtkDialog *dialog = question();
	char *text = NULL;
	if (!dialog)
		return NULL;
	g_object_get(dialog, "text", &text, NULL);
	if (how == CHOOSE_DEFAULT)
		gtk_window_activate_default(GTK_WINDOW(dialog));
	else if (how == CHOOSE_CLOSE)
		gtk_window_close(GTK_WINDOW(dialog));
	else
		gtk_button_clicked(GTK_BUTTON(gtk_dialog_get_widget_for_response(dialog, how == CHOOSE_ALLOW ? GTK_RESPONSE_ACCEPT : GTK_RESPONSE_REJECT)));
	return text;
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

static void scroll(GtkWidget *view, double x, double y, double dx, double dy, int ctrl) {
	GdkEvent *event = gdk_event_new(GDK_SCROLL);
	GdkDevice *pointer = gdk_seat_get_pointer(gdk_display_get_default_seat(gtk_widget_get_display(view)));
	int left, top;
	event->scroll.window = g_object_ref(gtk_widget_get_window(view));
	gdk_window_get_origin(event->scroll.window, &left, &top);
	event->scroll.time = g_get_monotonic_time() / 1000;
	event->scroll.x = x;
	event->scroll.y = y;
	event->scroll.x_root = left + x;
	event->scroll.y_root = top + y;
	event->scroll.state = ctrl ? GDK_CONTROL_MASK : 0;
	event->scroll.direction = GDK_SCROLL_SMOOTH;
	event->scroll.delta_x = dx;
	event->scroll.delta_y = dy;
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

// PretendDevices gives the page WebKit's mock cameras and microphones.
func PretendDevices(view unsafe.Pointer) {
	C.webkit_settings_set_enable_mock_capture_devices(C.webkit_web_view_get_settings((*C.WebKitWebView)(view)), 1)
}

// Choice is what the user does with a question.
type Choice int

const (
	Deny    Choice = C.CHOOSE_DENY
	Allow   Choice = C.CHOOSE_ALLOW
	Default Choice = C.CHOOSE_DEFAULT // Enter
	Close   Choice = C.CHOOSE_CLOSE
)

// Asking: a question is on the screen.
func Asking() bool { return C.question() != nil }

// AnswerQuestion answers the question on the screen and returns its text, or "" if there
// is none. Call it on the main thread, as the others here.
func AnswerQuestion(how Choice) string {
	text := C.answer(C.int(how))
	if text == nil {
		return ""
	}
	defer C.g_free(C.gpointer(text))
	return C.GoString(text)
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

// Scroll gives a WebKitWebView one step of a mouse wheel as GTK does, with the Ctrl key
// held or not. Call it on the main thread.
func Scroll(view unsafe.Pointer, x, y, dx, dy float64, ctrl bool) {
	var held C.int
	if ctrl {
		held = 1
	}
	C.scroll((*C.GtkWidget)(view), C.double(x), C.double(y), C.double(dx), C.double(dy), held)
}

// Zoom is how much a WebKitWebView magnifies its page. Call it on the main thread.
func Zoom(view unsafe.Pointer) float64 {
	return float64(C.webkit_web_view_get_zoom_level((*C.WebKitWebView)(view)))
}
