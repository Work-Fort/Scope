# Android on the Go core: parity on a real phone

Checked on 2026-12-28 for `wi_5da48d32`, with the release build of `android/` on a physical Pixel 5.

**Result: not cleared for the cutover yet. The Rust/Tauri app stays the shipping one.** In the final run 24 of 24 steps
passed. Two bugs were found on the way, and both are fixed on this branch.
What is still open mostly needs a real account, a real security key, or a service that doesn't exist yet: see
[Still open](#still-open).

## Phone and build

| | |
|---|---|
| Phone | Pixel 5, `user` build, arm64-v8a |
| System | Android 14, security patch 2023-10-05 |
| WebView | 159.0.8154.107 (Chrome 159.0.8154.112) |
| App | `app.workfort.android.next` 0.1.0, release, not debuggable, arm64 only, 16 KB-aligned |
| Final APK | 23,800,405 bytes, SHA-256 starts `8fd44cca13401423` |
| Signature | a throwaway test key, not the release key |

## How to run it

The phone must be unlocked, stay awake, and allow debugging. The test installs the app fresh and uninstalls it at the end.

```sh
export WORKFORT_KEYSTORE=… WORKFORT_KEYSTORE_PASSWORD=… WORKFORT_KEY_ALIAS=… WORKFORT_KEY_PASSWORD=…
mise run build:android-go -- -PworkfortAbis=arm64-v8a

export SCOPE_ANDROID_SERIAL=…        # from `adb devices`
export SCOPE_ANDROID_APK=$PWD/android/app/build/outputs/apk/release/app-release.apk
export SCOPE_PARITY_PRIVATE_URL=…    # an HTTPS service whose private CA is installed on the phone
export SCOPE_PARITY_UI_SHARKFIN=… SCOPE_PARITY_UI_FLOW=… SCOPE_PARITY_UI_HIVE=… SCOPE_PARITY_UI_COMBINE=…
export SCOPE_PARITY_CERT=… SCOPE_PARITY_KEY=…   # if those services ask for a client certificate
cd go/scope && go test ./internal/androiddevice -run TestReleaseParity -count=1 -v -timeout 20m
```

Without the first three `SCOPE_` variables the test is skipped, so CI doesn't run it. `-run 'TestReleaseParity/(sign-in|probe|…)'`
picks steps; the sign-in and probe steps are needed by the later ones. `SCOPE_PARITY_SHOTS` names a directory for screenshots;
look at them before sharing, because they can show the owner's keyboard suggestions.

A release WebView has no debugger. So the test runs its own fort on the computer, reached with `adb reverse`, with an extra
service, "Probe", whose UI runs the test's JavaScript inside the shell's page. Windows are driven by taps.
The service UIs are the real, deployed files; their API is the test fort's.

## Results

Run A had only the first fix below; run B, the final one, had both.

| # | Check | Run A | Run B | Evidence |
|---|---|---|---|---|
| 1 | Sign-in form | pass | pass | The app starts and shows the form for the test fort |
| 2 | Wrong state is refused | pass | pass | "OIDC state mismatch"; no code exchanged |
| 3 | Callback after the app was ended is refused | pass | pass | "No pending OIDC login for this fort" |
| 4 | Sign-in with PKCE through a Custom Tab | pass | pass | Signed in; the test fort checks the PKCE verifier. See the limit in Still open |
| 5 | The probe runs in the shell's page | pass | pass | The test's JavaScript answers from the shell's page |
| 6 | GET, POST, upload and WebSocket | pass | pass | 60,000-byte upload intact, live WebSocket; no loopback cookie or token reaches the service |
| 7 | The real Chat UI in the shell | pass | pass | Deployed files load and mount; test API |
| 8 | The real Flow UI in the shell | pass | pass | As above |
| 9 | The real Hive UI in the shell | pass | pass | As above |
| 10 | The real Combine UI in the shell | pass | pass | As above |
| 11 | The page can't approve | pass | pass | Seven approval commands get 403, a normal one 200; no `WorkFortSudo`, Tauri object or token in the page |
| 12 | Other apps can't open the approval windows | pass | pass | Another UID gets "not exported" for both windows and "Permission Denial" for the answer receiver |
| 13 | Sudo request: Approve | pass | pass | Real `SudoApprovalActivity`; the signature matches the phone key's fingerprint |
| 14 | Sudo request: Deny | pass | pass | Same, for the denial |
| 15 | Background notifications | pass | pass | With the app in the background: Chat on its own sound channel, Flow on the default one; shell bell 2, then 1 after Chat's is read, and only Chat's notification goes away |
| 16 | Signed HTTPS video plays and seeks | pass | pass | Plays straight from the signed link and seeks to 80% |
| 17 | Signed HTTPS download of an APK | **fail** | pass | DownloadManager saves the file from the signed link |
| 18 | File picker | pass | pass | Cancel gives no file; a chosen file is uploaded intact |
| 19 | Hardware key windows | pass | pass | A Custom Tab opens for the ceremony and returns; `HardwareKeyActivity` opens, shows the service's refusal and closes. No key was used |
| 20 | User certificates in WebView and Go | **fail** | pass | Both trust the phone's user-installed CA; WebView refuses a self-signed certificate (not tried from Go) |
| 21 | Foreign pages, frames and other programs | pass | pass | Fetch, image, script and socket from a Chrome page refused; frames blocked by CSP; another UID refused with 5 header variants |
| 22 | Restart keeps the session and settings, not the secrets | pass | pass | New origin; the old port is dead and the old name gets 421 |
| 23 | A revoked session gives a real 401 | pass | pass | The page gets the 401 itself |
| 24 | No secrets in the log | **fail** | pass | Five real secrets searched for in logcat, none found |

Run A's failures: the download was bug 2 below. The certificate and log failures were mistakes in the test: Go had reached
the host over trusted TLS and got its 404, and the log lines were adb's echo of the test's own commands.

## Bugs found and fixed

1. **The sudo approval window was blank.** Its WebView has no DOM storage, so `localStorage` is null there and the page
   crashed while loading. Approve and Deny both failed on the phone before the fix and pass after it
   (`web/shell/src/lib/shell-storage.ts`). The shipping Tauri app uses the same window and page, so it is probably
   affected too. That was not tested.
2. **A service's `<a download>` link did nothing.** WebView fetches such a link without the page token, so Go answered 401
   and the user saw nothing. The shell now opens it as a normal navigation, which the app gives to Android's
   DownloadManager (`web/shell/src/lib/mobile.ts`).

Also seen, not fixed: the app doesn't open a sign-in link on a loopback address, but the page still says
"Complete sign-in in your browser".

## Still open

| What | Why | Needs |
|---|---|---|
| Sign-in and the four UIs with a real account and live data | The test fort's sign-in and API were used. Chat showed "Connection lost"; Hive and Combine showed 404 messages | Kaz's account |
| The sign-in page inside a Custom Tab | The Custom Tab was checked with another HTTPS page; the sign-in page itself ran in normal Chrome, and its link was pasted back | A real HTTPS sign-in |
| WebAuthn PRF, NFC and USB-C with a YubiKey | No service sends hardware-key requests yet, so every request is refused. Only opening, the error and closing were checked | That service, then Kaz's key |
| Loopback secrets in the app's files | A release app's files can't be read with `run-as` | A rooted phone or an emulator |
| Loopback cookie and token values in the log | Only their names were searched for, as the test can't know the values | A build that reports them |
| Range requests and proxying on a long video | The clip is 2 seconds long | A long signed video |
| Notifications with the screen off or in Doze; audible sound | The app was in the background with the screen on; only the channel's sound file was checked | A longer manual check |
| Updating over the shipping app (`workfortReplaces`) | Not run, to leave the installed app alone | The release key |
| Other phones, Android versions and processors | One phone was available | More devices |

## Remaining slices

Forecast for workfort-product#368, from the last four merged slices (start to merge, from Flow's history):

| Slice | Total | Work until first review |
|---|---|---|
| `wi_470c3d57` | 77 min | 36 min |
| `wi_6673db6d` | 58 min | 27 min |
| `wi_a3a1e4c2` | 55 min | 8 min |
| `wi_afe3952a` | 54 min | 26 min |

Four slices remain, each waiting for the one before:

1. `wi_4510879b`: lock down the desktop host. Needs real macOS and Windows machines.
2. `wi_ce69eb4e`: desktop native integrations.
3. `wi_5142a4b7`: hardware-key screens and transports.
4. `wi_2cc2e5df`: packaging, parity on all platforms, retiring Rust.

At the measured pace that is 4 to 5 hours of elapsed time. Treat it as the lower bound: the desktop slices are larger than
the measured ones. It leaves out waits for machines, sign-offs, and the open checks above, which decide the cutover date.
