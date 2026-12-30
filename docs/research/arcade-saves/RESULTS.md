# Results: loading and uploading a web game's saves

Measured on 2026-12-30 with Redot 26.3 stable (official editor and single-threaded web template) and
Playwright 1.66.1, headless on Linux with software graphics.

**Yes, it works, without changing the engine or the game.** The first approach was enough: write the
save into IndexedDB before the engine starts, then watch IndexedDB and upload changes. The
`copyToFS` fallback wasn't needed, so it wasn't tried.

## What works where

| Check | Chromium 161 | Firefox 162 | WebKit 27.2 |
| --- | --- | --- | --- |
| 1. Uploaded while the game runs; a fresh profile loads it | yes | yes | yes |
| 2. Fork to build B; A's save is unchanged | yes | yes | yes |
| 3. Survives a browser restart; a save made while the API was down is uploaded next time | yes | yes | yes |
| 4. Two devices save from one revision: both kept, the second is told of a conflict | yes | yes | yes |
| 5. Only declared paths; oversized or malformed snapshots refused by the API and by the page | yes | yes | yes |
| 6. A save B can't read fails safely; two players get different addresses | yes | yes | yes |

WebKit here is Playwright's Linux build, not Safari on a Mac or an iPhone.

## Delay from the game closing its file to the upload being answered

Ten saves per browser, one test at a time, API on the same machine:

| Browser | Fastest | Slowest |
| --- | --- | --- |
| Chromium | 78 ms | 246 ms |
| Firefox | 42 ms | 257 ms |
| WebKit | 63 ms | 260 ms |

Most of it is the page's 250 ms check interval. A real network adds its own time. With five tests running
at once, Chromium took 1.2 to 2.3 s, so expect more on a slow phone.

## What the real save feature must handle

- **The storage layout is internal to the engine.** Database `/userfs`, version 21, store `FILE_DATA`,
  with `Date` timestamps. Pin the engine version and run these tests on every engine update.
- **The save folder depends on the project's name:** `/userfs/redot/app_userdata/<project name>/`.
  The launch page must know it before a first load, so record it with each build. A fork between
  builds with different project names needs the new build's folder. The probe uses one name. A project
  that sets its own user folder was not tested.
- **`user://` holds more than saves.** Redot puts its shader cache there. Declared save paths are
  needed, not optional.
- **Unsent uploads need a stored id.** Otherwise a retry after a lost answer looks like a conflict
  with the same device.
- **An unreachable API on a new device must stop the launch.** Otherwise the game looks new and the
  player starts a second save. A device that already has the save can play offline.
- **After a conflict,** the server keeps the head, and the second device goes on in its own kept copy.
  Choosing between the two isn't built here.
- **"Fails safely" is partly the game's job.** The test game refuses to overwrite a save it can't
  read. Another game may overwrite it, but only in its own slot, and older revisions stay on the server.
- **Game code can call everything the launch page can.** The API's limits are the protection, not
  the page's checks.

## Not covered

- **Two tabs with the same slot in one browser.** The engine copies its whole folder each time, so one
  tab can undo the other's save. The product needs a one-tab lock.
- **Closing the tab right after a save.** The save may not have reached IndexedDB yet.
- Real sign-in, rate limits, HTTPS addresses, saves near the size limit, and threaded web builds.

## Still to test by hand on a real Android phone

1. Save, then switch apps or lock the screen at once. Is the save uploaded, then or at the next launch?
2. Save, then swipe the browser away at once. Is the save there at the next launch?
3. Save in flight mode, close the browser, go online, open the slot again. Is it uploaded?
4. Play until Android stops the tab in the background, then return. Is the newest save loaded?
5. Repeat 1 to 3 in the WorkFort application, whose web view has its own storage.
6. Fill the phone's storage. Is the player told when a save can't be stored?
7. Note the upload delay on mobile data, and whether checking every 250 ms costs noticeable battery.

Safari on an iPhone and a Mac needs the same checks. Safari can also clear a site's storage after days
without a visit, so a save that was never uploaded could be lost.
