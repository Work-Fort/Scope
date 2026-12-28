// SPDX-License-Identifier: Apache-2.0
//go:build cgo && ((linux && !android) || darwin)

#include "card_unix.h"

#include <stddef.h>

#ifdef __APPLE__

#include <PCSC/winscard.h>
#include <PCSC/wintypes.h>

typedef int32_t code;
typedef uint32_t number;
typedef int32_t handle;

#define establish SCardEstablishContext
#define release SCardReleaseContext
#define list_readers SCardListReaders
#define connect_card SCardConnect
#define disconnect SCardDisconnect
#define transmit SCardTransmit

int hk_pcsc_load(void) { return 1; }

#else

#include <dlfcn.h>
#include <pthread.h>

// The types of pcsc-lite's winscard.h, whose ABI is stable within libpcsclite.so.1.
typedef long code;
typedef unsigned long number;
typedef long handle;
typedef struct {
	unsigned long dwProtocol, cbPciLength;
} SCARD_IO_REQUEST;

enum { SCARD_SCOPE_USER = 0, SCARD_SHARE_EXCLUSIVE = 1, SCARD_PROTOCOL_T1 = 2, SCARD_RESET_CARD = 1 };

static code (*establish)(number, const void *, const void *, handle *);
static code (*release)(handle);
static code (*list_readers)(handle, const char *, char *, number *);
static code (*connect_card)(handle, const char *, number, number, handle *, number *);
static code (*disconnect)(handle, number);
static code (*transmit)(handle, const SCARD_IO_REQUEST *, const unsigned char *, number, SCARD_IO_REQUEST *, unsigned char *, number *);

static pthread_mutex_t loading = PTHREAD_MUTEX_INITIALIZER;

int hk_pcsc_load(void) {
	static int loaded;
	pthread_mutex_lock(&loading);
	// Tried again each time: it may be installed while WorkFort runs. It then stays
	// loaded for good.
	void *library = loaded ? NULL : dlopen("libpcsclite.so.1", RTLD_NOW | RTLD_LOCAL);
	if (library != NULL) {
		*(void **)&establish = dlsym(library, "SCardEstablishContext");
		*(void **)&release = dlsym(library, "SCardReleaseContext");
		*(void **)&list_readers = dlsym(library, "SCardListReaders");
		*(void **)&connect_card = dlsym(library, "SCardConnect");
		*(void **)&disconnect = dlsym(library, "SCardDisconnect");
		*(void **)&transmit = dlsym(library, "SCardTransmit");
		loaded = establish && release && list_readers && connect_card && disconnect && transmit;
	}
	int result = loaded;
	pthread_mutex_unlock(&loading);
	return result;
}

#endif

uint32_t hk_pcsc_establish(long *context) {
	handle h = 0;
	code c = establish(SCARD_SCOPE_USER, NULL, NULL, &h);
	*context = h;
	return (uint32_t)c;
}

uint32_t hk_pcsc_readers(long context, char *names, unsigned long *len) {
	number n = (number)*len;
	code c = list_readers((handle)context, NULL, names, &n);
	*len = n;
	return (uint32_t)c;
}

uint32_t hk_pcsc_connect(long context, const char *reader, long *card) {
	handle h = 0;
	number protocol = 0;
	code c = connect_card((handle)context, reader, SCARD_SHARE_EXCLUSIVE, SCARD_PROTOCOL_T1, &h, &protocol);
	*card = h;
	return (uint32_t)c;
}

uint32_t hk_pcsc_transmit(long card, const unsigned char *apdu, unsigned long len, unsigned char *answer, unsigned long *answer_len) {
	SCARD_IO_REQUEST request = {SCARD_PROTOCOL_T1, sizeof(SCARD_IO_REQUEST)};
	number n = (number)*answer_len;
	code c = transmit((handle)card, &request, apdu, (number)len, NULL, answer, &n);
	*answer_len = n;
	return (uint32_t)c;
}

void hk_pcsc_disconnect(long card) { disconnect((handle)card, SCARD_RESET_CARD); }

void hk_pcsc_release(long context) { release((handle)context); }
