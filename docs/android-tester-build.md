# Tester Android build

"WorkFort Preview" is the Android app for people who try WorkFort on the public
preview fort. It comes from the same code as the normal app, built with
`WORKFORT_VARIANT=tester`. The settings are in
[`src-tauri/variants/tester.json`](../src-tauri/variants/tester.json):

| Setting | Effect | Read by |
|---|---|---|
| `app_name`, `application_id_suffix` | Its own name and app ID (`app.workfort.android.tester`), so it installs next to the normal app | `gen/android/app/build.gradle.kts` |
| `fort_url` | The login opens at once, with no address field and no other sign-in methods; Rust ignores any other address | `web/shell/build-info.ts`, `src-tauri/build.rs` |
| `apps` | Only these services are kept from the fort's `/api/services` | `src-tauri/build.rs` |

Without `WORKFORT_VARIANT` nothing changes: the normal app has no built-in fort
and shows every service.

After signing out, the app waits for a tap on **Sign In** instead of opening the
login, which could sign straight back in.

For the Google Play build of the normal app, see [android-play-store.md](android-play-store.md).

## Build the signed APK

```sh
export WORKFORT_KEYSTORE=/path/to/tester.jks
export WORKFORT_KEYSTORE_PASSWORD=... WORKFORT_KEY_ALIAS=... WORKFORT_KEY_PASSWORD=...
mise run build:android-tester   # writes build/workfort-preview.apk (arm64)
```

It needs JDK 21 and the Android SDK (platform 36, build tools) with NDK
27.0.12077973, at the paths `mise.toml` sets as `ANDROID_HOME` and `NDK_HOME`
(mise overrides other values). The task fails without a key, and checks the
signature at the end. Keep the keystore out of the repository, and use the same
one for every tester APK: Android refuses an update signed with another key.

On a Nexus job, the build profile must set the four `WORKFORT_KEY*` variables
from its secrets and run this task.

## Both apps on one phone

Both apps answer `workfort://auth/callback`, the redirect registered for the
sign-in client. With both installed, Android asks which app to open after the
login: choose the one you're signing in to.
