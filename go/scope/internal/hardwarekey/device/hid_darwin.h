// SPDX-License-Identifier: Apache-2.0
#include <stdint.h>

enum { HK_HID_OK, HK_HID_NONE, HK_HID_SEVERAL, HK_HID_NOT_PERMITTED, HK_HID_IN_USE, HK_HID_NO_SERVICE, HK_HID_LOST };

typedef struct hk_hid hk_hid;

// All of them on the thread that opened it. Reports have 64 bytes.
int hk_hid_open(hk_hid **out);
int hk_hid_write(hk_hid *hid, const uint8_t *report); // whether it was sent
int hk_hid_read(hk_hid *hid, uint8_t *report);        // 1: a report, 0: none within 100 ms, -1: removed
void hk_hid_close(hk_hid *hid);
