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

int wf_init(void);
void wf_post(uintptr_t id);
wf_window wf_open(uintptr_t id, const char *title, int w, int h, const char *origin, const char *boot_header, const char *boot, const char *script, const char *https_proxy);
void wf_eval(WebKitWebView *view, const char *script);
void wf_close(GtkWidget *window);
