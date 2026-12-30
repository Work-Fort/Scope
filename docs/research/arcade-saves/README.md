# Can the launch page load and upload a Redot game's saves?

A standalone proof: a tiny Redot 26.3 game, a launch page, a mock save API and
Playwright tests. It isn't part of the product build. Results: [RESULTS.md](RESULTS.md).

- `game/`: a counter saved in `user://`. `build.sh` exports it as builds A and B.
- `launch.html`, `launch.mjs`: the launch page. It loads the save, starts the game and uploads changes.
- `server.mjs`: the mock save API and one `<random>.localhost` address per slot. It listens on
  loopback only and has no real sign-in.
- `snapshot.mjs`: the rules for a snapshot, used by both sides.
- `tests/`: the tests, run in Chromium, Firefox and WebKit.

## Run it

You need Node 22, the Redot 26.3 stable editor, and `web_nothreads_release.zip` from its export
templates in the editor's template folder (`~/.local/share/redot/export_templates/26.3.stable/`).

```sh
npm install --no-package-lock
npx playwright install --with-deps
REDOT=/path/to/redot ./build.sh
npm test
```

Engine files and exported builds stay in `.build/`, which git ignores.
