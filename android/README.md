# The Android app on the Go core

A thin Kotlin app around the shared Go core (`go/scope`), with no Tauri and no Rust. The Tauri app in
`src-tauri/gen/android` still ships, and nothing here changes it. What was checked on a real phone, and how to run it
again: [the parity report](../docs/plans/go-android-parity-report.md).

```sh
mise run build:android-go     # the shell, then app-debug.apk and app-release(-unsigned).apk
mise run test-android-go      # Kotlin unit tests, and Go's JNI library in this machine's Java
```

The bundle for Google Play that takes the shipping app's place: `SCOPE_VERSION=vX.Y.Z mise run build:go-android-play`, with the upload
key or `WORKFORT_TEST_KEY=1`. It isn't published yet ([checklist](../docs/plans/go-ga-parity-checklist.md)).

All need `ANDROID_HOME` with `platforms;android-36`, `build-tools;35.0.0` and `ndk;27.0.12077973`.

| Gradle property | Meaning |
|---|---|
| `-PworkfortAbis=arm64-v8a` | the processors to build for: `arm64-v8a`, `x86_64` (both are the default), `armeabi-v7a` |
| `-PworkfortVersion=0.80.0` | the version; else the one in `src-tauri/tauri.conf.json` |
| `-PworkfortReplaces=true` | the shipping app's ID, `app.workfort.android`: an update that takes over its data |
| `-PworkfortStore=play` | leaves out the permissions Google Play restricts |

Without `workfortReplaces` the app is "WorkFort Preview", `app.workfort.android.next`, beside the shipping one. With
both installed, Android asks which one opens a `workfort://` link, also after a sign-in.

A release is signed with `WORKFORT_KEYSTORE`, `WORKFORT_KEYSTORE_PASSWORD`, `WORKFORT_KEY_ALIAS` and
`WORKFORT_KEY_PASSWORD`, as [the tester build](../docs/android-tester-build.md) is. Without them it is unsigned.

## How it works

1. `WorkFortApp` starts the Go library (`GoHost`), once per process. Go opens the database, reads the shell out of the
   APK and listens on `127.0.0.1` at a random port and a random name under `.localhost`.
2. `MainActivity` gets the address and a single-use value from Go, sets `window.__WORKFORT_HOST__` before the page's
   scripts run, and opens the page. [The host bridge](../docs/frontend/host-bridge.md) is the contract.
3. The page asks for something native with `POST /_host/invoke`. Go checks the request and the command, and asks
   `HostCommands`. Kotlin answers the page with window events. There is **no JavaScript interface**.

- **Tokens stay native.** `HostAuth` takes them from Go for the notification service and for `sudo` requests, also when
  no page is open. The page never has one.
- **Approvals stay native.** `SudoApprovalActivity` and `HardwareKeyActivity` are not exported, and the page can only ask
  for their window. No service has hardware-key requests yet, so Go refuses each one, as Rust does.
- **Notifications:** `SharkfinNotificationService` has the connections and gives each frame to Go for the bell. Go opens
  none of its own here.
- **Files** are saved by Android's `DownloadManager`, straight from the storage's signed HTTPS link. For a link below
  `/forts/{fort}/api/`, Go finds that address (`DownloadLink`) and reads none of the file. A file without one can't be saved.
- **Certificates** that the user installed count in the WebView (`network_security_config.xml`) and in Go (`UserCaExporter`).
- **Time:** the clock format goes to the page at its start and when the app comes back. Android's WebView follows the
  system's time zone by itself.

## Shared Kotlin files

The build copies the Tauri app's Kotlin files, tests and resources out of `src-tauri/gen/android/app`, unchanged; see
`tauriOnly` in `app/build.gradle.kts` for the few it leaves out. When the Tauri app goes, move them here. Classes that call
native code keep working because the Go library has the Rust one's name and JNI functions.
