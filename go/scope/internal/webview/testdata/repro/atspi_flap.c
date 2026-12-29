// SPDX-License-Identifier: Apache-2.0
// Short-lived AT-SPI client, like a dictation helper's Atspi.init() probe:
// registers an event listener (the app's bridge gains a client and installs
// its ATK key listener) plus a synchronous keystroke listener (the registry
// holds the app's NotifyListenersSync on us), lives argv[1] ms, then exits
// without deregistering.
#include <atspi/atspi.h>
#include <stdlib.h>
#include <unistd.h>

static void on_event (const AtspiEvent *e) { (void) e; }
static gboolean on_key (AtspiDeviceEvent *e, void *d) { (void) d; (void) e; g_usleep (2000); return FALSE; }
static gboolean bye (gpointer d) { (void) d; _exit (0); return FALSE; }

int
main (int argc, char **argv)
{
  int ms = argc > 1 ? atoi (argv[1]) : 50;
  if (atspi_init () < 0)
    return 1;
  AtspiEventListener *l = atspi_event_listener_new_simple (on_event, NULL);
  atspi_event_listener_register (l, "object:state-changed:focused", NULL);
  AtspiDeviceListener *k = atspi_device_listener_new (on_key, NULL, NULL);
  atspi_register_keystroke_listener (k, NULL, 0,
      (1 << ATSPI_KEY_PRESSED_EVENT) | (1 << ATSPI_KEY_RELEASED_EVENT),
      ATSPI_KEYLISTENER_SYNCHRONOUS, NULL);
  g_timeout_add (ms, bye, NULL);
  atspi_event_main ();
  return 0;
}
