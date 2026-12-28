// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#pragma once
#include <stdint.h>

void wf_run(void);
void wf_quit(void);
void wf_post(uintptr_t id);
void *wf_open(uintptr_t id, const char *title, int w, int h, const char *origin, const char *boot_header, const char *boot, const char *script);
void wf_eval(void *window, const char *script);
void wf_close(void *window);
