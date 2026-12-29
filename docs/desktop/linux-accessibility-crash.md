# Linux desktop: GTK3 accessibility key-snooper crash

Status: fixed in the app (guard on by default); upstream GTK3 issue drafted
below.

## Symptom

WorkFort Desktop on Linux died with SIGSEGV while typing (2026-12-13), in
GTK3's `_gtk_accessibility_key_snooper` (inlined into `gtk_main_do_event` on
LTO builds). The likely trigger is a dictation tool's short-lived
`Atspi.init()` helper connecting to and disconnecting from the AT-SPI bus.

## Cause

`_gtk_accessibility_key_snooper` walks GTK's `key_listener_list` and calls
every ATK key listener with no protection against the list changing. The
AT-SPI bridge's listener sends the key to the registry with
`send_and_allow_reentry()`, which runs a nested main loop. If the last AT-SPI
client disconnects during that loop, the bridge calls
`spi_atk_deregister_event_listeners()` → `atk_remove_key_event_listener()` for
the listener that is running. GTK frees its list node and the snooper's
`l = l->next` reads freed memory.

## Fix (app side)

`go/scope/internal/webview/atk_guard_linux.c`, installed on Linux before the first
window (after `gtk_init_check`):

- wraps the `AtkUtilClass` `add_key_event_listener` /
  `remove_key_event_listener` vfuncs that GTK installs;
- every listener is registered through a trampoline that tracks the dispatch
  depth (nested loops included) and keeps GTK's ids;
- a removal while depth > 0 mutes the listener and queues its id; the queue is
  drained from an idle source that is only armed once the depth is back to 0,
  so GTK's list never loses a node mid-walk;
- main thread only (off-thread calls pass straight through with a critical).

The AT-SPI bridge stays on: screen readers, dictation and other assistive
tools keep working.

## Switches

| Variable | Effect |
| --- | --- |
| `NO_AT_BRIDGE=1` | GTK native: disables the AT-SPI bridge entirely (no accessibility). Kill switch only; not set by default. |
| `WORKFORT_DISABLE_ATK_GUARD=1` | Skips the guard (stock GTK behaviour). For A/B reproduction only. |

## Tests and reproduction

- `mise run test-atk-guard` (part of `mise run ci`): drives GTK's real snooper
  through `gtk_main_do_event()` with listeners that remove themselves, a later
  listener, and themselves from inside a nested dispatch. Without the guard the
  same program segfaults under `MALLOC_PERTURB_=165` and valgrind reports an
  invalid read.
- `go/scope/internal/webview/testdata/repro/run-repro.sh [trials] [seconds]`: end to end with a
  private D-Bus session, at-spi bus launcher + registryd, `xdotool` key spam and
  a loop of short-lived AT-SPI clients (`atspi_flap.c`: event listener plus a
  synchronous keystroke listener, exits without deregistering), all under
  `MALLOC_PERTURB_=165`.

Results (Fedora 45 container, GTK 3.24.52, at-spi2-core 2.62.2, Xvfb):

| Target | Guard | Crashes |
| --- | --- | --- |
| `repro_app` (plain GTK3 window), 15 s × 10 | off | 10/10 |
| `repro_app`, 15 s × 10 | on | 0/10 |
| `workfort` release binary, 15 s × 6 | off (`WORKFORT_DISABLE_ATK_GUARD=1`) | 6/6 |
| `workfort` release binary, 15 s × 6 | on (default) | 0/6 |

Arch Linux (bootstrap chroot, Arch GTK3/at-spi2-core), `workfort` from
`aur/PKGBUILD` (`makepkg`, Arch's default `lto` on, so the `!lto` override applies):

| Target | Guard | Crashes |
| --- | --- | --- |
| `/usr/bin/workfort`, 15 s × 5 | off (`WORKFORT_DISABLE_ATK_GUARD=1`) | 5/5 |
| `/usr/bin/workfort`, 15 s × 5 | on (default) | 0/5 |

## Upstream GTK3 issue (draft)

**Title:** a11y: `_gtk_accessibility_key_snooper` is not safe against listener
removal during dispatch (use-after-free with the AT-SPI bridge)

**Body:**

GTK 3.24 (`gtk/a11y/gtkaccessibilityutil.c`). `_gtk_accessibility_key_snooper`
iterates `key_listener_list` with `for (l = list; l; l = l->next)` and calls
each listener. `remove_key_event_listener` frees the matching node with
`g_slist_delete_link` immediately.

The AT-SPI bridge's key listener (`spi_atk_bridge_key_listener`) calls
`Accessibility_DeviceEventController_NotifyListenersSync`, which uses
`send_and_allow_reentry` and runs a nested main loop. If an AT-SPI client
disconnects meanwhile, `spi_atk_remove_client` drops the last client and calls
`spi_atk_deregister_event_listeners` → `atk_remove_key_event_listener` for the
listener being dispatched. When the snooper resumes, `l->next` reads the freed
node: SIGSEGV (reliable with `MALLOC_PERTURB_=165`, invalid read under
valgrind).

Reproduce: GTK3 window under X11 with the bridge on; send keys continuously
(xdotool) while a loop starts AT-SPI clients that register an event listener
and a synchronous keystroke listener, then exit after 50–250 ms. Plain GTK3
crashes within seconds.

Suggested fix: make the walk removal-safe, e.g. mark listeners removed and
defer the unlink until the outermost dispatch returns (dispatch depth counter),
or iterate over a copy whose entries are ref-counted.
