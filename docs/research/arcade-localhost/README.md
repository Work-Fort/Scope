# Do `<random>.localhost` game addresses work in real browsers?

A standalone probe: a test server on loopback and one page. No WorkFort
services, no credentials, no dependencies beyond Node 22 or later.

    node probe.mjs chrome firefox edge safari safari-opened

- `server.mjs` listens on `127.0.0.1` and `::1` only and answers only registered names.
- `page.html` runs the checks and reports to its own origin.
- `browsers.mjs` drives the installed browsers through their WebDriver.
  `safari-opened` opens Safari the normal way instead, because safaridriver
  sessions throw their storage away. It quits Safari: use it on CI only.
- `.github/workflows/arcade-localhost-probe.yml` runs it on Linux, Windows and macOS.

A green job means every browser was measured, not that every check passed: read the table.

Results: [RESULTS.md](RESULTS.md).
