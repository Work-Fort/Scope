# The WorkFort application on Google Play

How to build the Android App Bundle (AAB) for `app.workfort.android`, and what to
enter in Play Console. The public name is always "the WorkFort application" (short: WorkFort).

## Build the signed bundle

```sh
git checkout v1.2.3      # a release tag
export WORKFORT_KEYSTORE=/path/to/upload.jks
export WORKFORT_KEYSTORE_PASSWORD=... WORKFORT_KEY_ALIAS=... WORKFORT_KEY_PASSWORD=...
mise run build:android-play
```

It writes:

- `build/workfort-play.aab`: the bundle to upload.
- `build/workfort-play-mapping.txt`: R8's mapping, to turn stack traces back into
  readable ones. The bundle contains it too, so Play Console finds it by itself. Keep
  a copy with each release.

The tools are the same as for the [tester build](android-tester-build.md). Keep the
keystore out of the repository.

| Variable | Effect |
|---|---|
| `SCOPE_VERSION=1.2.3` | Builds that version when no release tag is checked out |
| `ANDROID_TARGETS="aarch64"` | Only these targets, for a faster trial. The default is `aarch64 armv7 x86_64` |

### Version code

The version code is `major * 1000000 + minor * 1000 + patch`: `1.2.3` gives `1002003`.
Release tags only go up, so it does too. Play takes each code once: to replace a
bundle you already uploaded, make a new release. The task refuses to run without a
release version, and Gradle refuses to make a bundle without a version code.

### Checks

The build ends with `mise run check:android-bundle <file.aab>`, which fails unless the bundle:

- is signed, and not debuggable
- has the package name `app.workfort.android`
- has the expected version code and name
- leaves out the two permissions below
- keeps the app's data out of Android backups and device transfers
- contains the R8 mapping
- supports 16 KB memory pages: `LOAD` and `RELRO` segments of every 64-bit library,
  and the zip alignment Play uses for the APKs it makes (`src-tauri/build.rs` sets the
  linker flags, which NDK 27 doesn't do by itself)

### Signing key

Play App Signing signs what users install with the *app signing key*; your keystore
only holds the *upload key*. Android refuses an update signed with another key, so
people who installed an `app.workfort.android` APK themselves can only move to the Play
version if you give Play the key of that APK when you enrol. Otherwise they must
uninstall it first. Decide this before the first upload.

### Moving from `com.workfort.app`

Android builds used the package name `com.workfort.app` before. Android treats
`app.workfort.android` as a different app: it installs next to the old one and takes
over none of its data. Users sign in again, set their notification settings again, and
should uninstall the old app, or both show notifications and answer `workfort://` links.

## Publish from GitHub

[`android-play-publish.yml`](../.github/workflows/android-play-publish.yml) builds the
bundle of a release tag with the task above and uploads it to Play's **internal** track.
It also attaches the bundle, the R8 mapping and their checksums to the GitHub Release.
"Release CLI" starts it for each release, once the setup below is complete. It refuses to
publish a tag that isn't on `master`.

### Setup

1. Create the `play-publish` environment, for `v*` tags only. Add required reviewers in
   the repository settings if each upload needs an approval.

   ```sh
   export GH_REPO=Work-Fort/Scope
   gh api -X PUT "repos/$GH_REPO/environments/play-publish" \
     -F 'deployment_branch_policy[protected_branches]=false' \
     -F 'deployment_branch_policy[custom_branch_policies]=true'
   gh api -X POST "repos/$GH_REPO/environments/play-publish/deployment-branch-policies" \
     -f name='v*' -f type=tag
   ```

2. Set its secrets and variables. The key alias is a variable, not a secret. No Google
   key is stored: the workflow signs in through Workload Identity Federation, so the
   provider must accept this repository, and the service account needs permission in Play
   Console to release to testing tracks.

   ```sh
   base64 -w0 upload.jks | gh secret set UPLOAD_KEYSTORE_BASE64 --env play-publish
   gh secret set UPLOAD_KEYSTORE_PASSWORD --env play-publish   # asks for the value
   gh secret set UPLOAD_KEY_PASSWORD --env play-publish
   gh variable set UPLOAD_KEY_ALIAS --env play-publish --body "<alias>"
   gh variable set PLAY_PUBLISH_SERVICE_ACCOUNT --env play-publish --body "<service account email>"
   gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --env play-publish \
     --body "projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>"
   ```

3. Do a dry run (the default) on a release tag that contains the workflow. It builds,
   checks and signs in to Google, but publishes nothing. The bundle is in the run's artifacts.

   ```sh
   gh workflow run android-play-publish.yml --ref v1.2.3
   ```

4. Make the first upload. Play accepts only `draft` releases until the app itself has
   been published. If it answers "Package not found", upload the dry run's bundle once by
   hand in Play Console instead.

   ```sh
   gh workflow run android-play-publish.yml --ref v1.2.3 -f dry_run=false -f release_status=draft
   ```

5. When Play accepts `completed` releases, turn on publishing for every release by
   setting the provider on the repository too. "Release CLI" can't see the environment's
   variables, and skips Google Play until this one is set.

   ```sh
   gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --body "<same value as above>"
   ```

Always run it on a tag (`--ref v1.2.3`): the environment refuses branches, so the `tag`
input only helps where its rules allow the branch.

## Permissions

`WORKFORT_STORE=play`, set by the build task, merges
[`src/play/AndroidManifest.xml`](../src-tauri/gen/android/app/src/play/AndroidManifest.xml)
over the normal manifest. Other builds keep both permissions. The shell reads the same
variable when it is built, and turns off [account creation](#account-deletion).

| Permission | Why Play builds leave it out | What the app does instead |
|---|---|---|
| `REQUEST_INSTALL_PACKAGES` | Play allows it only when installing packages is a core function | Tapping a downloaded `.apk` opens the Downloads list; the user installs it from there |
| `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` | Play accepts it for chat apps only if they can't use Firebase Cloud Messaging (FCM) | "Disable battery optimization" opens Android's list, where the user picks WorkFort |

To ask for the battery permission after all, the case would be: forts are self-hosted,
so there is no central server that could send through FCM. Play may not accept that, and a refusal
holds up the release. Without it, Android may delay notifications in Doze until the
user makes the exemption in the settings.

## Foreground services

Play Console > App content > Foreground service permissions. Each type needs a
description, the effect of an interruption, and a link to a video.

### `remoteMessaging`: `SharkfinNotificationService`

- **Use case:** Other. Play's preset, "Relay text communication to another device",
  doesn't describe this service.
- **Description:** "While the user is signed in, the WorkFort application keeps a
  connection to the user's own WorkFort server (their fort) to receive chat messages,
  mentions and approval requests, and shows them as notifications. A permanent
  notification shows the connection. Forts are self-hosted, so no central push service
  can deliver these messages."
- **If deferred or interrupted:** "Messages and urgent approval requests arrive late or
  not at all until the user opens the app."
- **Video:**
  1. Open the app, sign in, and allow notifications.
  2. Pull down the notification shade: the connection notification is there.
  3. Go to the home screen and lock the phone.
  4. From a second device, send the reviewer account a direct message.
  5. Show the notification arriving, and tap it to open the conversation.
  6. Sign out: the connection notification goes away.

> **Risk:** Play describes this type as continuing text messaging between a user's
> devices, which is narrower than what the service does. If the review refuses it, the
> alternatives are the `specialUse` type with a written reason, or FCM through a relay.

### `dataSync`: `MediaDownloadService`

- **Use case:** Network transfer: Upload or download.
- **Description:** "The user taps a file in a conversation to save it. The service keeps
  the download running when the user leaves the app, and shows its progress with a
  Cancel button. It stops when the last download ends."
- **If deferred or interrupted:** "The file isn't saved, and the user must start the
  download again."
- **Video:**
  1. Open a conversation with a large attachment (100 MB or more).
  2. Tap to download it.
  3. Go to the home screen and show the progress notification.
  4. Wait for "Saved to Downloads", and tap the notification to open the file.

Keep each clip under a minute, record the Play build, and upload it as an unlisted
video that opens without signing in.

## Data safety

What the app handles, as of this writing. Check it again when a release adds a
permission, a library or a new kind of data.

| Data | Where it goes |
|---|---|
| Fort address and name, sign-in client settings | On the device |
| Session token, OpenID Connect (OIDC) access and refresh tokens | On the device, and sent to the fort and its sign-in server. The app's database holds them unencrypted in private app storage; the notification service's copy is encrypted with an Android Keystore key |
| Name, email address, user ID | Received from the fort's sign-in server; shown in the app and kept on the device |
| Password | Typed into the fort's sign-in page in the browser. Only **Legacy password sign-in** takes one in the app, for an existing account, and sends it to the fort |
| Messages, files and other content | Exchanged with the fort. Downloads are saved to the phone |
| Notification settings, sounds and read positions | On the device |

- **Who runs the server:** the user or their organization chooses the fort. The app has no built-in server
  and sends nothing to the developer. For forts Kazatronics runs, such as the
  reviewers' one, Kazatronics receives that data.
- **No third-party SDKs** for ads, analytics or crash reports, and no advertising ID.
- **Collected or shared:** data sent off the device counts as collected, even when it
  goes to a server the user picked. Declare name, email address, user IDs, messages, and
  files as collected for app functionality and account management, and not shared.

- **Android backup:** off. `allowBackup="false"` stops Google backups, and
  [`data_extraction_rules.xml`](../src-tauri/gen/android/app/src/main/res/xml/data_extraction_rules.xml)
  also stops transfers to a new phone on Android 12 and later, so the tokens stay on the
  device. On a new phone, users sign in again.

Settle this before submitting:

- **Encryption in transit.** The app tries HTTPS first, but for a fort without it the user
  can choose **Continue over HTTP** after a warning, in Play builds too. It is there for
  forts in a homelab or behind a VPN such as Tailscale or WireGuard. The warning protects
  nothing: over plain HTTP the app itself doesn't encrypt sign-in data, tokens or messages,
  and it can't tell whether a VPN does.
  - In the form, "Is all data encrypted in transit?" is "no" as long as Play builds have
    that option. This only discloses it; it doesn't make the app comply.
  - Play's [User Data policy](https://support.google.com/googleplay/android-developer/answer/10144311)
    separately requires modern cryptography for personal and sensitive data in transit,
    which includes sign-in data. **Open:** decide how Play builds protect every connection,
    for example HTTPS only, or a transport that the app can verify is encrypted. Don't
    submit before that is decided and built. Other builds keep the option.

## App access for reviewers

Play Console > App content > App access: choose "All or some functionality is
restricted" and add:

- **Name:** WorkFort sign-in
- **Username and password:** the reviewer test login. Enter them only in Play Console,
  never in this repository.
- **Instructions:**

  > 1. Open the WorkFort application.
  > 2. In "Fort Address", enter https://fort.kazatronics.com and tap "Sign In".
  > 3. The browser opens. Sign in with the username and password above.
  > 4. The browser returns you to the app. If it doesn't, copy the address from the
  >    browser and paste it into the app.
  > 5. Allow notifications when asked.

The reviewer account must:

- work from any country, without a second factor, a VPN or an expiry date
- have no administrator rights, and see only sample data
- have a conversation with a large attachment, for the download service

Test the login on a phone that has never had the app before each submission.

## Account deletion

Play builds only sign in to existing accounts. On a fort nobody has set up yet, other
builds show **Create Admin Account** (`SetupForm`). Play builds say that the fort is not
ready and to ask its administrator, with no form and no link.

Play asks for account deletion, in the app and at a web address, if an app lets users
create an account. It counts
[sending them to a sign-up outside the app](https://support.google.com/googleplay/android-developer/answer/13327111)
as well. So nothing in a Play build may say where or how to create an account, a browser
on another device included.

Settle this before submitting:

- **The fort's sign-in page.** **Sign In** opens the page of the fort's own sign-in server
  in the browser. The app doesn't ask for a sign-up there, but doesn't control the page
  either. Check that the reviewers' fort offers no registration on it. If it does, or if
  Play objects to forts that do, the app needs account deletion.
- **What Play decides.** Removing the form takes away the app's own account creation. It is
  no promise that Play sees the requirement as met: answer the account questions in Play
  Console for the build you submit.

The app has no way to delete an account; **Sign out** only revokes the session and removes
the tokens from the phone. For the account deletion address in the store listing, publish
a page that:

- names the WorkFort application and its developer as in the store listing
- says how to ask for deletion: for a self-hosted fort, its administrator; for a fort
  Kazatronics runs, a contact address
- says what is deleted, what is kept, and for how long

## Store listing checklist

- [ ] App name (30 characters), short description (80) and full description (4,000)
- [ ] Icon: 512 x 512 PNG, 32-bit with alpha, up to 1 MB
- [ ] Feature graphic: 1024 x 500 JPEG or PNG without alpha
- [ ] Phone screenshots: 2 to 8, 9:16 or 16:9. Four or more at 1080 x 1920 to be eligible for promotion
- [ ] 7-inch and 10-inch tablet screenshots: 4 to 8 each, 9:16 or 16:9, sides of at least 1080 px
- [ ] Privacy policy at a public address, matching the data safety answers
- [ ] Account deletion address
- [ ] Support email address
- [ ] Category, content rating questionnaire, target audience, and ads declaration ("no ads")
- [ ] Foreground service declarations with both videos
- [ ] Protected transport for Play builds decided and built ([Data safety](#data-safety))
- [ ] No registration on the reviewers' sign-in page ([Account deletion](#account-deletion))
- [ ] Data safety form
- [ ] Reviewer login

Screenshots must show sample data only: no real names, messages or internal addresses.

## References

- [Foreground service declarations](https://support.google.com/googleplay/android-developer/answer/13392821)
- [`REQUEST_INSTALL_PACKAGES`](https://support.google.com/googleplay/android-developer/answer/12085295)
- [Battery optimization exemptions](https://developer.android.com/training/monitoring-device-state/doze-standby#exemption-cases)
- [Backup and device transfers](https://developer.android.com/identity/data/autobackup)
- [16 KB pages](https://developer.android.com/guide/practices/page-sizes)
- [User Data policy](https://support.google.com/googleplay/android-developer/answer/10144311)
- [Account deletion](https://support.google.com/googleplay/android-developer/answer/13327111)
- [Store listing assets](https://support.google.com/googleplay/android-developer/answer/9866151)
