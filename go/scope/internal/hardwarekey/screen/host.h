// SPDX-License-Identifier: Apache-2.0
#include <stdint.h>

// The native windows of GTK and AppKit. All of these may be called from any thread:
// they run on the main one, in order. Each window has an ID of ours, and says what the
// person did through hkAnswered. All texts are plain and copied.

enum { HK_CLOSED, HK_AGREED, HK_OTHER_KEY };

// A review being put together. hk_ask takes it over.
typedef struct hk_review hk_review;
// intro: a sentence above the lines, or empty. pin_hint: a line below the PIN field.
// agree: the label of the button that agrees. brief: a low window, where more of the lines scroll.
hk_review *hk_review_new(const char *title, const char *agree, int brief, const char *intro, const char *key_label, const char *pin_label, const char *pin_hint);
void hk_review_line(hk_review *review, const char *name, const char *value, int code, int apart); // code: monospaced; apart: more space above
void hk_review_key(hk_review *review, const char *label);
// Without keys there is no list of them.
void hk_ask(uintptr_t id, hk_review *review, int key, int asks_pin, int front);

// A window with a text and one button. It stays until hk_close, also after a click.
// working: a moving bar below the text. note: a text below that, or empty.
void hk_message(uintptr_t id, const char *title, const char *text, const char *note, const char *button, int working, int failed, int front);
void hk_close(uintptr_t id);
