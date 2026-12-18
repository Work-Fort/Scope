// SPDX-License-Identifier: Apache-2.0
//
// WebKitGTK web process extension: keeps WorkFort off the desktop's media
// controls (MPRIS, #scope#937).
//
// WebKitGTK's MediaSessionGLib (Source/WebCore/platform/audio/glib/
// MediaSessionGLib.cpp) connects each web process to the session D-Bus at
// g_dbus_address_get_for_bus_sync(G_BUS_TYPE_SESSION) and owns an
// org.mpris.MediaPlayer2.* name for every <audio>/<video> the page shows, even
// one nobody played, and never gives it up. playerctld and the desktop's
// Play/Pause keys then latch onto WorkFort. WebKitGTK has no setting to turn
// this off.
//
// The web process needs the session bus for nothing else: accessibility gets
// its own bus address from the UI process, audio goes to PipeWire/PulseAudio
// over their own sockets, and notifications, portals, file dialogs and
// xdg-open all run in the UI process. (WebKit's own sandbox likewise gives the
// web process a filtered bus that only lets it own MPRIS names and, in
// Flatpak, talk to portals; WorkFort doesn't enable media capture.)
//
// So this extension, loaded into each web process before any page exists,
// points that process's DBUS_SESSION_BUS_ADDRESS at an address that can't be
// connected. WebKit then logs one warning per player and registers nothing.
// The UI process keeps the real session bus: the environment change is local
// to the web process.
//
// Built as a self-contained shared object with no link dependencies beyond
// libc; see build.rs and src/webkit_extension.rs.

#include <stdlib.h>

// Read by tests (src/webkit_extension.rs) and the D-Bus repro (csrc/repro).
#define WORKFORT_NO_SESSION_BUS "unix:path=/nonexistent/workfort-web-process-has-no-session-bus"

__attribute__((visibility("default"))) const char workfort_no_session_bus_address[] = WORKFORT_NO_SESSION_BUS;

// WebKitGTK (4.1 API) calls this once per web process, on its main thread,
// while the process initialises and before it creates any page or player.
// The argument is a WebKitWebExtension*, unused here.
__attribute__((visibility("default"))) void webkit_web_extension_initialize(void *extension)
{
    (void)extension;
    setenv("DBUS_SESSION_BUS_ADDRESS", WORKFORT_NO_SESSION_BUS, 1);
}
