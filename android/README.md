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
| `-PworkfortStore=play` | leaves out the permissions Google Play restricts, and adds push through Firebase (`src/play`) |
| `-PworkfortFirebaseAppId`, `ApiKey`, `ProjectId`, `SenderId` | the Firebase app of a Play build, from its `google-services.json`; as variables, `ORG_GRADLE_PROJECT_workfortFirebaseAppId` and so on. Without all four the build gets no push |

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
- **Push**, in Google Play builds only: [below](#push-in-google-play-builds).
- **Files** are saved by Android's `DownloadManager`, straight from the storage's signed HTTPS link. For a link below
  `/forts/{fort}/api/`, Go finds that address (`DownloadLink`) and reads none of the file. A file without one can't be saved.
- **Certificates** that the user installed count in the WebView (`network_security_config.xml`) and in Go (`UserCaExporter`).
- **Time:** the clock format goes to the page at its start and when the app comes back. Android's WebView follows the
  system's time zone by itself.

## Push in Google Play builds

Firebase Cloud Messaging only wakes the app. A push has no content, just the random name of a grant (`route`); the app
then asks that one fort for its notifications, with the user's own session. The contracts are Proto's
`workfort/pushrelay/v1/relay.proto` and `workfort/sharkfin/v1/push_api.proto`.

| Class | Does |
|---|---|
| `FortAccounts` (shared) | every signed-in fort and account, encrypted: replay cursor, grants, what is left to clean up. The stream and the fetch after a wake move the cursor only here |
| `PushWakes` | enrollment, one grant per fort, the fetch, and the cleanup after a sign-out. No Android or Firebase in it |
| `PushRelayClient`, `PushFortClient` | the requests. The relay is always `https://push.workfort.app` |
| `StorePush` | connects them to Firebase in `src/play`, and does nothing in `src/selfhosted` |

- The Firebase token and the relay's device credential go to the relay only; no fort and no page ever has them.
- A fort takes part only if its `relay_origin` is that relay. Until one does, the app doesn't ask Firebase for a token.
- A wake for a route that isn't stored makes no request. A sign-out removes the route first; telling the relay and the
  fort is repeated until both know or the grant has expired (30 days at most).
- Notifications of another fort than the open one show the fort's name, and a tap only opens the app.
- Every other build has no Firebase or Google Play services: `check:android-firebase` reads the packages, and
  `build:android-go` runs it. They keep their connection (`SharkfinNotificationService`), as do Play builds.

`PushWakesTest` has the proof that two forts on one phone stay apart, against stand-ins for the relay and the forts.

## Shared Kotlin files

The build copies the Tauri app's Kotlin files, tests and resources out of `src-tauri/gen/android/app`, unchanged; see
`tauriOnly` in `app/build.gradle.kts` for the few it leaves out. When the Tauri app goes, move them here. Classes that call
native code keep working because the Go library has the Rust one's name and JNI functions.
