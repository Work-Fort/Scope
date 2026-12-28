// SPDX-License-Identifier: Apache-2.0
#include <stdint.h>

// PC/SC with the same types on both systems. The results are its codes, 0 if it worked.
int hk_pcsc_load(void);
uint32_t hk_pcsc_establish(long *context);
uint32_t hk_pcsc_readers(long context, char *names, unsigned long *len);
uint32_t hk_pcsc_connect(long context, const char *reader, long *card);
uint32_t hk_pcsc_transmit(long card, const unsigned char *apdu, unsigned long len, unsigned char *answer, unsigned long *answer_len);
void hk_pcsc_disconnect(long card);
void hk_pcsc_release(long context);
