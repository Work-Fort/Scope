// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#pragma once
#include <stdint.h>
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>

typedef struct {
	GtkWidget *window;
	WebKitWebView *view;
} wf_window;

// wf_look is how a window comes up.
typedef struct {
	int w, h, min_w, min_h;
	int placed, x, y, maximized;
	int hidden, background;
} wf_look;

// What wfCamera answers.
enum { WF_CAMERA_DENY, WF_CAMERA_ALLOW, WF_CAMERA_ASK };

int wf_init(int *guard);
void wf_post(uintptr_t id);
void wf_quit(void);
wf_window wf_open(uintptr_t id, const char *title, wf_look look, const char *origin, const char *boot_header, const char *boot, const char *script, const char *https_proxy, const char *extensions, const char *preview, const char *preview_key, const char *preview_script);
void wf_eval(WebKitWebView *view, const char *script);
void wf_ping(WebKitWebView *view, uintptr_t id);
void wf_settle(WebKitWebView *view);
void wf_load(WebKitWebView *view);
void wf_reload(WebKitWebView *view);
void wf_close(GtkWidget *window);
void wf_show(GtkWidget *window);
int wf_status(GtkWidget *window);
void wf_pick(const char *title, int folder);
void wf_unpick(void);
