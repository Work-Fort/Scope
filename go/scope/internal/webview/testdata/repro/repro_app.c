// SPDX-License-Identifier: Apache-2.0
// Minimal GTK3 app for the ATK key-snooper use-after-free repro.
// WORKFORT_ATK_GUARD=1 installs the guard; anything else runs stock GTK.
// Exits 0 after argv[1] seconds (default 20) if it did not crash.
#include <gtk/gtk.h>
#include <stdlib.h>
#include "../../atk_key_listener_guard.h"

static gboolean quit_cb (gpointer d) { (void) d; gtk_main_quit (); return G_SOURCE_REMOVE; }

int
main (int argc, char **argv)
{
  const char *g = g_getenv ("WORKFORT_ATK_GUARD");
  int secs = argc > 1 ? atoi (argv[1]) : 20;

  if (g && g[0] == '1')
    {
      if (workfort_atk_guard_install () != WORKFORT_ATK_GUARD_INSTALLED)
        return 2;
    }
  else
    gtk_init (&argc, &argv);

  GtkWidget *w = gtk_window_new (GTK_WINDOW_TOPLEVEL);
  gtk_window_set_title (GTK_WINDOW (w), "atk-repro");
  gtk_container_add (GTK_CONTAINER (w), gtk_entry_new ());
  gtk_widget_show_all (w);
  g_timeout_add_seconds (secs, quit_cb, NULL);
  gtk_main ();
  return 0;
}
