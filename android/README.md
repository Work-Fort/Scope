# The Android app

A thin Kotlin app around the shared Go core (`go/scope`). What was checked on a real phone, and how to run it
again: [the parity report](../docs/plans/go-android-parity-report.md).

```sh
mise run build:android-go     # the shell, then app-debug.apk and app-release(-unsigned).apk
mise run test-android-go      # Kotlin unit tests, and Go's JNI library in this machine's Java
```

The bundle for Google Play: `SCOPE_VERSION=vX.Y.Z mise run build:go-android-play`, with the upload
key in the `WORKFORT_KEYSTORE` variables or `WORKFORT_TEST_KEY=1`, which Google Play refuses.

All need `ANDROID_HOME` with `platforms;android-36`, `build-tools;36.0.0` and `ndk;30.0.16248370`.

| Gradle property | Meaning |
|---|---|
| `-PworkfortAbis=arm64-v8a` | the processors to build for: `arm64-v8a`, `x86_64` (both are the default), `armeabi-v7a` |
| `-PworkfortVersion=0.80.0` | the version; else `0.1.0` |
| `-PworkfortReplaces=true` | the published app's ID, `app.workfort.android` |
| `-PworkfortStore=play` | leaves out the permissions Google Play restricts, and adds push through Firebase and updates through Google Play (`src/play`) |
| `-PworkfortFirebaseAppId`, `ApiKey`, `ProjectId`, `SenderId` | the Firebase app of a Play build, from its `google-services.json`; as variables, `ORG_GRADLE_PROJECT_workfortFirebaseAppId` and so on. Without all four the build gets no push |

Without `workfortReplaces` the app is "WorkFort Preview", `app.workfort.android.next`, beside the published one. With
both installed, Android asks which one opens a `workfort://` link, also after a sign-in.

A release is signed with `WORKFORT_KEYSTORE`, `WORKFORT_KEYSTORE_PASSWORD`, `WORKFORT_KEY_ALIAS` and
`WORKFORT_KEY_PASSWORD`. Without them it is unsigned.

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
  for their window. No service has hardware-key requests yet, so Go refuses each one.
- **Notifications:** `SharkfinNotificationService` has the connections and gives each frame to Go for the bell. Go opens
  none of its own here.
- **Push**, in Google Play builds only: [below](#push-in-google-play-builds).
- **Updates**, in Google Play builds only: `StoreUpdate` in `src/play` has Google's In-App Updates, and does nothing in
  `src/selfhosted`. What it decides is in `StoreUpdateRules`.
- **Files** are saved by Android's `DownloadManager`, straight from the storage's signed link: HTTPS, or
  plain HTTP if the fort itself is on plain HTTP. For a link below
  `/forts/{fort}/api/`, Go finds that address (`DownloadLink`) and reads none of the file. A file without one can't be saved.
- **Certificates** that the user installed count in the WebView (`network_security_config.xml`) and in Go (`UserCaExporter`).
- **Plain HTTP** is allowed to every host (`network_security_config.xml`), for forts without HTTPS: their addresses aren't
  known when the app is built. HTTPS is the default, and Go asks the user before it signs in over plain HTTP. The page's
  own policy (`go/scope/internal/loopback`) still lets it load nothing from other hosts over plain HTTP.
- **Time:** the clock format goes to the page at its start and when the app comes back. Android's WebView follows the
  system's time zone by itself.

## Push in Google Play builds

Firebase Cloud Messaging only wakes the app. A push has no content, just the random name of a grant (`route`); the app
then asks that one service of that fort for its notifications, with the user's own session. Sharkfin and Flow each send
wakes of their own. The contracts are Proto's `workfort/pushrelay/v1/relay.proto`, `workfort/sharkfin/v1/push_api.proto`
and `workfort/flow/v1/push_api.proto`.

| Class | Does |
|---|---|
| `FortAccounts` (shared) | every signed-in fort, account and service, encrypted: replay cursor, grants, what is left to clean up. The stream and the fetch after a wake move the cursor only here |
| `PushWakes` | enrollment, one grant per fort and service, the fetch, the cleanup after a sign-out, and what is covered. No Android or Firebase in it |
| `NotificationConnection` | whether `SharkfinNotificationService` runs always, while the app is open, or not at all |
| `PushRelayClient`, `PushFortClient` | the requests. The relay is always `https://push.wfpn.net` |
| `StorePush` | connects them to Firebase in `src/play`, and does nothing in `src/selfhosted` |

- The Firebase token and the relay's device credential go to the relay only; no fort and no page ever has them.
- A fort takes part only if its `relay_origin` is that relay. Until one does, the app doesn't ask Firebase for a token.
- A wake for a route that isn't stored makes no request. A sign-out removes the route first; telling the relay and the
  fort is repeated until both know or the grant has expired (30 days at most). A relay that answers `503` doesn't know
  yet. Until then the status page says so and has a button to try at once; the app tries again by itself when it comes
  back to the front or online.
- Notifications of another fort than the open one show the fort's name, and a tap opens that fort. A `sudo` request there
  is a plain notification: it is answered with that fort open.
- A wake from Flow reads all `sudo` requests that wait, not only the newest, and takes away those that are over. Approving
  still takes this phone's signature; a wake gives no authority. Flow's grant belongs to the user and not to a token.
- **More than three messages** collapse into one summary, across all forts (`NotificationTraySummary` has the rules,
  `MessageTray` carries them out). Critical alerts, `sudo` requests and the expired session never do. Android cancels a
  group's messages together with its summary, so those that stay leave the group first. Android 16 may bundle two or
  three messages by itself; an app can't prevent that.
- **The lasting notification:** once pushes cover Sharkfin and Flow of the open fort, the service runs only while the app
  is open, without a notification. A fort is covered while both have a grant that hasn't expired, the relay knows the
  phone's current token, and neither refused the user in the last fetch. A fort without Flow needs only Sharkfin. If the
  open fort isn't covered, the service stays as in other builds. Android doesn't let it start in the background, so when
  coverage ends there, it starts the next time the app is opened.
- **Direct notifications:** Settings > Notifications has a switch for users who want nothing to go through Google or the
  relay (`directNotifications` in `NotificationPreferences`). While it is on, the service always runs as in other builds,
  all grants are ended like those of a sign-out, no new ones are made, and wakes that still arrive are ignored. The relay
  keeps this phone's enrollment, which can wake nothing without a grant. Turning it off makes new grants.
- Not covered by any push: other services that have a notification stream, and the repeated reminders of critical
  notifications. Both work only while the service runs. The streams catch up when the app is opened.
- `android_state` has the coverage of each fort in `status.pushCoverage`, and in `status.persistent` whether the service
  stays.
- Every other build has no Firebase or Google Play services: `check:android-firebase` reads the packages, and
  `build:android-go` runs it. They keep their connection (`SharkfinNotificationService`).

`PushWakesTest` has the proof that two forts on one phone, and Sharkfin and Flow of each, stay apart, against stand-ins for the relay and the forts.

## Names

The Go library is `libworkfort_lib.so`. The Kotlin classes that call native code expect that name and its JNI functions.
