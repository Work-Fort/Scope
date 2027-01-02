# Linux desktop: WebKitGTK aborts on AT-SPI caret events

Status: open WebKitGTK bug ([279313](https://bugs.webkit.org/show_bug.cgi?id=279313),
since 2024), reproduced on 2.54.3; the code is unchanged on WebKit `main` as of
2026-12-23. Not fixed in Scope: the fix belongs in WebKit. Scope now leaves a
trace of the crash in the journal.

## Symptom

The web process of WorkFort Desktop dies with SIGABRT and the window goes blank
(2026-12-15 and 2026-12-22). It only happens while an AT-SPI client (screen
reader, dictation tool, some browsers) listens for caret events. This is not the
crash of [linux-accessibility-crash.md](linux-accessibility-crash.md), which is
in the UI process.

## Cause

`AccessibilityObjectAtspi::selectionChanged()`
(`Source/WebCore/accessibility/atspi/AccessibilityObjectTextAtspi.cpp`) takes
two values that are counted in different ways:

- `offsetMapping(text())`: a table with one entry per UTF-16 unit of the
  element's accessible text, plus one;
- `boundsForSelection().y()`: the end of the selection, counted by
  `characterCount()` over the DOM, where images and some controls count as one
  character (U+FFFC).

`UTF16OffsetToUTF8()` then reads `mapping[offset]`. If the DOM count is larger
than the accessible text, the bounds check aborts the process. The check
`caretOffset <= length` comes one line too late.

For Latin-1 text the table is empty and the offset is used as it is, so **only
text with a character outside Latin-1 crashes**: `’`, `—`, `★`, an emoji.

## What triggers it

| Case | Result | Same case that survives |
| --- | --- | --- |
| Textarea: type `a’`, line break, `b`; the app sets `value` to a draft that ends in a newline; undo | crash | the same with Latin-1 text |
| Select an element with `role="img"` whose own text is not Latin-1 (`<span role="img" aria-label="Starred">★</span>`) | crash | the star with `aria-hidden="true"` |
| Caret after an `<img>` or `<input>` in a `contenteditable` with non-Latin-1 text | crash | the same with Latin-1 text |
| Clear or shorten a textarea's `value` with the caret at the end or text selected | no crash | |

So clearing a field, the first suspect, is not enough. In text fields every
crash we found also had an undo in it: the field's DOM and its `value` no longer
match after undoing edits made before the app replaced the text.

Which of these hit the user is not known; the crash left no trace. The composer
path (`<void-compose-input>` in Sharkfin) fits best, and random edits on the real
`@voidable/ui` 0.55.0 component crash the same way.

## What apps can do

- Replace text in a focused field with one native edit (`select()`, then
  `execCommand('insertText' | 'delete')`) instead of assigning `value`. This
  stops the textarea case above, but **does not rule the crash out**: one random
  sequence of native edits, hiding the field and undo still aborts.
- Don't give a non-Latin-1 text element `role="img"`. Hide the glyph
  (`aria-hidden="true"`) and put the label in visually hidden text.

`NO_AT_BRIDGE=1` is not set: it would turn screen readers off as well.

## Diagnostics

WebKit prints nothing when it aborts, so forwarding stderr would not have helped
on its own. Two parts report it now:

| Part | Journal identifier | Reports |
| --- | --- | --- |
| `go/scope/internal/webview/extension`, in the web process | `workfort-web` | everything the web process writes to stderr, and a stack (module + offset) on SIGABRT. The core dump is still made. |
| `go/scope/internal/webview/crash_linux.go`, in the UI process | `workfort` | that the web process ended, why (crash, memory limit) and the WebKitGTK version; that it hangs or responds again; that automatic reloading stopped |

`workfort.log` has the same lines of the UI process, and also:

- each automatic reload, and how each load of a window ended (HTTP status, or
  WebKit's error domain and code);
- the path of the page whenever it changes, and the fort when another is shown;
- `no sign of life`, with the stacks of all goroutines, when the main thread or
  the page doesn't answer for 10 seconds, and when it answers again. Both are asked
  every 10 seconds; the stacks are written at most every 10 minutes for each.

```sh
journalctl --user -t workfort-web -t workfort
```

None of them logs page content, hosts, queries or fragments; path segments longer
than 24 characters, except UUIDs, become `...`. Stderr is left alone when it is a
terminal or already the journal; `WORKFORT_WEB_STDERR=inherit` always leaves it
alone.

## Recovery

After a crash or an exceeded memory limit WorkFort reloads the window,
at most 3 times within 60 seconds. After that the window stays blank until
**Reload window** in the tray menu, which always starts a new web process and so
also helps when the page no longer takes clicks.

With the process, what its page had asked the user goes too: the camera question
and an open file dialog are closed, so that the new page can ask again.

## When quitting hangs

WorkFort ends itself 10 seconds after the wish to quit (menu, window, SIGTERM) if
its parts haven't ended by then. Local WorkFort's containers have a minute of their
own. The stacks of all goroutines and the part that hangs go to `workfort.log` and
to `workfort-crash.log`, which the next start reports. A second SIGTERM does the
same at once. Parts that take over a second to end are logged by name.

## Reproduction

`go/scope/internal/webview/testdata/repro/run-webkit-caret-repro.sh` runs the cases above on a
private X server and session bus, with and without an AT-SPI listener, and says
whether the installed WebKitGTK has the bug. Without a listener nothing crashes.
It uses a small WebKitGTK app, not the WorkFort binary.

## Comment for WebKit bug 279313 (draft, not posted)

The backtraces there, with symbols, end in the same check
(`UTF16OffsetToUTF8()` called from `selectionChanged()`). Bug 278980 fails in the
same helper through `textAttributesWithUTF8Offset()`.

Still happens in WebKitGTK 2.54.3, also without `contenteditable`.

`AccessibilityObjectAtspi::selectionChanged()` calls
`UTF16OffsetToUTF8(mapping, bounds.y())`, which is `mapping[offset]` when the
text is not 8-bit. `bounds.y()` comes from `characterCount()` with
`EmitsObjectReplacementCharacters`, `mapping` from `text()`. The two can
disagree, and then the `Vector` bounds check aborts the web process.

Steps, with any AT-SPI client registered for `object:text-caret-moved`:

1. Load `<p><span role=img aria-label=Starred>★</span></p>`.
2. Run `getSelection().selectAllChildren(document.querySelector('p'))`.

Or load `<div contenteditable>a’<img width=9 height=9></div>` and put the caret
at the end; or, in a `<textarea>`, type `a’`, a line break and `b`, set `value`
to `"’\n"` from script and undo.

Expected: an event with a clamped offset, or none. Actual: SIGABRT. With Latin-1
text the mapping is empty and nothing crashes.

In a build without symbols (Arch, 2.54.3-1, build-id
`4965b4178fe14edfa66a3a51dfab3e835d166b87`) the crash is at return address
`+0x40d4772`, in the function at `+0x40d4270`: after `WTF::String::utf8()` and
`g_utf8_strlen()`, `cmp index, size; jbe` to the abort stub (check at
`+0x40d43e2`), then a 4-byte load `table[index]`. Fedora's 2.54.3-2 has the same
sequence.

Suggested fix: clamp in `UTF16OffsetToUTF8()`, for example
`mapping[std::min<size_t>(offset, mapping.size() - 1)]`. That also covers the
other callers (`textInserted`, `textDeleted`, `selectionBounds`,
`offsetAtPoint`), which index the table the same way.
