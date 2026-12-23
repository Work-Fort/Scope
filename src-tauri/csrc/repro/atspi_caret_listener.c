// SPDX-License-Identifier: Apache-2.0
// AT-SPI client that listens for caret and selection events, like a screen
// reader or dictation tool. Prints "ready", then one line per event.
#include <atspi/atspi.h>
#include <stdio.h>

static void
on_event (AtspiEvent *event, void *data)
{
  (void) data;
  printf ("%s %d\n", event->type, event->detail1);
  g_boxed_free (ATSPI_TYPE_EVENT, event);
}

int
main (void)
{
  setvbuf (stdout, NULL, _IOLBF, 0);
  if (atspi_init () != 0)
    return 1;
  AtspiEventListener *listener = atspi_event_listener_new (on_event, NULL, NULL);
  if (!atspi_event_listener_register (listener, "object:text-caret-moved", NULL)
      || !atspi_event_listener_register (listener, "object:text-selection-changed", NULL))
    return 1;
  puts ("ready");
  atspi_event_main ();
  return 0;
}
