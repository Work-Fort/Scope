// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#pragma once
#include <stdint.h>

// wf_look is how a window comes up.
typedef struct {
	int w, h, min_w, min_h;
	int placed, x, y, maximized;
	int hidden, background;
} wf_look;

void wf_run(void);
void wf_quit(void);
void wf_post(uintptr_t id);
void *wf_open(uintptr_t id, const char *title, wf_look look, const char *origin, const char *boot_header, const char *boot, const char *script, const char *preview, const char *preview_key, const char *preview_script);
void wf_eval(void *window, const char *script);
void wf_close(void *window);
void wf_show(void *window);
void wf_hide(void *window);
void wf_reload(void *window);
void wf_resize(void *window, int width, int height);
void wf_set_title(void *window, const char *title);
int wf_status(void *window);
void wf_attention(int on);
void wf_pick(const char *title, int folder);
