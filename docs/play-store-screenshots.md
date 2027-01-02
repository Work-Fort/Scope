# Pictures for Google Play

How to get the release candidate and a fort with made-up data, and what to capture with them. The app is the real one, and so
are the services; only the people, messages and numbers are invented. Never take store pictures on a real fort.

## 1. Build the candidate

```sh
SCOPE_VERSION=v0.121.0-rc.1 WORKFORT_TEST_KEY=1 mise run build:android-rc
```

It writes `dist/android-rc/workfort-<version>.apk` and its SHA-256. This is the app of the Play bundle
(`build:go-android-play`: same ID, name and permissions) as an APK that `adb` can install, for phones, tablets and
emulators. It needs the SDK packages in [android/README.md](../android/README.md).

`WORKFORT_TEST_KEY=1` signs with a new throwaway key each time. Android then refuses to install it over another build of
`app.workfort.android`, the one from a store included: use a device without the app, or uninstall it first, which deletes
its data. With the `WORKFORT_KEYSTORE` variables it is signed with that key instead.

## 2. Start the demo fort

On a Linux computer with `bwrap` (bubblewrap) and internet access:

```sh
mise run demo-fort -dir ~/demo-fort -host 127-0-0-1.sslip.io    # a device on USB
mise run demo-fort -dir ~/demo-fort -host 10-0-2-2.sslip.io     # an emulator on this computer
```

It downloads the released Pylon, Sharkfin, Flow, Hive and Supply Depot images, pinned by digest, fills them with sample data
and prints the address, username, password and certificate file. Each service sees only its image and its own data folder:
none of this computer's files, settings or keys.

- `-host` is the name the device uses. The app opens the sign-in page only on HTTPS and not on `localhost`, so it has to be
  a DNS name. `<a-b-c-d>.sslip.io` is a public DNS name for the address `a.b.c.d`; any other name that leads to this computer
  works too. The certificate is for one name, so use another `-dir` for another `-host`.
- For a device on the same network, use the computer's address in `-host` and add `-listen 0.0.0.0`. Others on the network
  can then reach the sign-in page.
- `-reset` makes the data anew. Do it right before capturing: messages carry the time at which they were made, and the
  quota numbers end at that time.

The pictures should show the services as they are now: before a new set, move the releases and digests in
`go/demo-fort/main.go` to the current ones.

To change what is shown, edit `go/demo-fort/seed.go`. Keep it invented: `mise run test-demo-fort` looks for real names,
addresses and IDs.

## 3. Connect the device

```sh
for port in 18443 18444 18445 18446 18447; do adb reverse tcp:$port tcp:$port; done    # USB only
adb push ~/demo-fort/demo-ca.crt /sdcard/Download/
adb install dist/android-rc/workfort-0.121.0-rc.1.apk
```

1. Install the certificate: Settings > Security > Encryption & credentials > Install a certificate > CA certificate, and
   choose `demo-ca.crt`. The names differ between phones. It is good only for the demo fort's name, for 60 days, and its key
   was never saved. Remove it when you are done.
2. Open WorkFort, enter the printed address with its port, and tap **Sign In**. Sign in as `maya` in the browser that opens.
3. Allow notifications.

## 4. Capture

Sizes and counts are in the [Play Console checklist](android-play-store.md). Hide the clutter of the status bar first:

```sh
adb shell settings put global sysui_demo_allowed 1
adb shell am broadcast -a com.android.systemui.demo -e command clock -e hhmm 1000
adb shell am broadcast -a com.android.systemui.demo -e command notifications -e visible false
adb exec-out screencap -p > chat.png
adb shell am broadcast -a com.android.systemui.demo -e command exit    # afterwards
```

| Picture | Where |
|---|---|
| People and agents in one chat, with a question to answer | Chat, `#website` |
| Work waiting for an approval | Workflows, Action Queue, and "Publish the new product page" in it |
| The board | Workflows, Boards, "Website and catalog" |
| What is left in each AI account | AI Usage |
| The team's agents | Teams, Agents |

Look at every picture before it is used: no password suggestions, other apps' notifications or other accounts.

**Recording of the notification service** (`adb shell screenrecord /sdcard/notifications.mp4`): follow the steps for
[the `remoteMessaging` video](android-play-store.md#foreground-services). In place of the message from a second device, press
Enter where the demo fort runs: an agent mentions Maya, which notifies like a direct message. Turn demo mode off for this one,
or the status bar stays empty.

**Recording of a download:** in Chat, `#general`, download `spring-catalog-photos.zip` (46 MB) and leave the app. Android's
own DownloadManager saves it. The app has no foreground service for downloads and doesn't declare the
`dataSync` type, so Play Console asks about `remoteMessaging` only.

## What this doesn't show

- Combine isn't in the demo fort, so there are no repositories or pull requests.
- Agents don't run. Their messages are written by the seed.
- Sharkfin sets the time of a message itself, so all of them are from the moment of seeding.
