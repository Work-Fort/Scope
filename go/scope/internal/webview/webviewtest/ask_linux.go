// SPDX-License-Identifier: Apache-2.0

//go:build desktop

// Package webviewtest asks a real window for a permission as the engine does, so that
// a test needs no camera or location service. For tests only.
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
