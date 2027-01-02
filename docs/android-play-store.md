# The WorkFort application on Google Play

How to build the Android App Bundle (AAB) for `app.workfort.android`, and what to
enter in Play Console. The public name is always "the WorkFort application" (short: WorkFort).

## Build the signed bundle

```sh
git checkout v1.2.3      # a release tag
export WORKFORT_KEYSTORE=/path/to/upload.jks
export WORKFORT_KEYSTORE_PASSWORD=... WORKFORT_KEY_ALIAS=... WORKFORT_KEY_PASSWORD=...
mise run build:go-android-play
```

It writes:

- `dist/go/workfort-play.aab`: the bundle to upload.
- `dist/go/workfort-play-mapping.txt`: R8's mapping, to turn stack traces back into
  readable ones. The bundle contains it too, so Play Console finds it by itself. Keep
  a copy with each release.

It needs JDK 21, Go and the Android SDK with the parts that [`android/`](../android/README.md) names. Keep the
keystore out of the repository.

| Variable | Effect |
|---|---|
| `SCOPE_VERSION=1.2.3` | Builds that version when no release tag is checked out |
| `WORKFORT_ABIS=arm64-v8a` | Only these processors, for a faster trial. The default is `arm64-v8a,armeabi-v7a,x86_64` |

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
  and the zip alignment Play uses for the APKs it makes (the build sets the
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

`-PworkfortStore=play`, set by the build task, merges
[`src/play/AndroidManifest.xml`](../android/app/src/play/AndroidManifest.xml)
over the normal manifest. Other builds keep both permissions.

| Permission | Why Play builds leave it out | What the app does instead |
|---|---|---|
| `REQUEST_INSTALL_PACKAGES` | Play allows it only when installing packages is a core function | Tapping a downloaded `.apk` opens the Downloads list; the user installs it from there |
| `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` | Play accepts it for chat apps only if they can't use Firebase Cloud Messaging (FCM), and Play builds do | "Disable battery optimization" opens Android's list, where the user picks WorkFort |

Don't ask for the battery permission: FCM wakes the app in Doze ([Push](#push)), for chat and for
Flow's requests. What has no push, such as other services and forts that don't use the relay, may be
late in Doze until the user makes the exemption in the settings.

Every build has the optional `CAMERA` permission, for photos that the user takes in Chat. Android asks the user the first
time. The app works without it: `android.hardware.camera`, `.camera.front` and `.camera.autofocus` have
`android:required="false"`, so Google Play also offers the app to tablets and Chromebooks without a camera. Only the
shell's own page can use the camera (`CameraPermission.kt`). There is no microphone permission.

## Push

The Play build (`build:go-android-play`) has Firebase Cloud Messaging; no other build has.

`https://push.wfpn.net`, the push relay that Kazatronics runs, sends the pushes. A push only
wakes the app, which then reads the notifications from the user's own fort. It has a random
name and nothing else: no message, sender, channel, fort or user. How it works is in
[the Android app's README](../android/README.md#push-in-google-play-builds).

The build needs the four values of the Firebase app for `app.workfort.android`, or it gets no push:

```sh
export ORG_GRADLE_PROJECT_workfortFirebaseAppId=...      # mobilesdk_app_id in google-services.json
export ORG_GRADLE_PROJECT_workfortFirebaseApiKey=...     # current_key
export ORG_GRADLE_PROJECT_workfortFirebaseProjectId=...  # project_id
export ORG_GRADLE_PROJECT_workfortFirebaseSenderId=...   # project_number
```

They aren't secret, since every copy of the app has them. The key that can send pushes is the relay's.

## Updates

In the Play build, **Settings > About** checks Google Play for an update and starts it with Google's In-App Updates.
It works on every track, the internal one too. Google Play downloads and installs the update. If its update sheet isn't
available, such as in a build that Google Play didn't install, the app opens its page in the Play Store. It never
downloads an APK itself.

The library, `com.google.android.play:app-update`, is in the Play build only. `check:android-firebase` fails if any
other build has it.

## Foreground services

Play Console > App content > Foreground service permissions. Each type needs a
description, the effect of an interruption, and a link to a video. The app declares one type,
`remoteMessaging`. Downloads have no service of their own: Android's `DownloadManager` saves them,
so Play doesn't ask about `dataSync`.

### `remoteMessaging`: `SharkfinNotificationService`

- **Use case:** Other. Play's preset, "Relay text communication to another device",
  doesn't describe this service.
- **Description:** "While the user is signed in, the WorkFort application keeps a
  connection to the user's own WorkFort server (their fort) to receive chat messages,
  mentions and approval requests, and shows them as notifications, if that server doesn't
  use the push service. A permanent notification shows the connection. Where the server
  uses the push service for chat and approval requests, push messages wake the app and this
  service doesn't run in the background, unless the user turns on Direct notifications in
  Settings > Notifications. That privacy option keeps notifications away from Google's push
  service and the WorkFort push relay, so the app receives them over this connection instead."
- **If deferred or interrupted:** "Messages and urgent approval requests arrive late or
  not at all until the user opens the app."
- **Video:** turn on **Settings > Notifications > Direct notifications** first, or use a fort
  without the push relay. Otherwise the service isn't there. The approved clip shows:
  1. Open the app, signed in, with notifications allowed.
  2. Pull down the notification shade: the connection notification is there.
  3. Go to the home screen.
  4. From a second device, mention the signed-in user. Don't open the message anywhere else: the
     phone waits 45 seconds and stays quiet if it was read. The wait may be cut if the clip says so.
  5. Show the notification arriving, and tap it to open the conversation.
  6. Turn Direct notifications off: the connection notification goes away.

The clip is for the reviewers only. Enter its link in this declaration and never as the store listing's
preview video. Keep a new one under a minute, with sample data only, and upload it as an unlisted
video that opens without signing in.

> **Risk:** Play describes this type as continuing text messaging between a user's
> devices, which is narrower than what the service does. If the review refuses it, the
> alternatives are the `specialUse` type with a written reason, or no service in Play builds: chat
> messages and approval requests would still come through [push](#push), but only from forts that use the relay.

## Data safety

What the app handles, as of this writing. Check it again when a release adds a
permission, a library or a new kind of data.

| Data | Where it goes |
|---|---|
| Fort address and name, sign-in client settings | On the device |
| Session token, OpenID Connect (OIDC) access and refresh tokens | On the device, and sent to the fort and its sign-in server. The app's database holds them unencrypted in private app storage; the notification service's copy is encrypted with an Android Keystore key |
| Name, email address, user ID | Received from the fort's sign-in server; shown in the app and kept on the device |
| Password | Typed into the fort's sign-in page in the browser. Only the first administrator of a new fort types one into the app, which sends it to that fort |
| Messages, files and other content | Exchanged with the fort. Downloads are saved to the phone |
| Notification settings, sounds and read positions | On the device |
| Photos that the user takes with the camera in Chat | Sent to the fort only when the user attaches them |
| Push token of this installation (a device ID), only once the user is signed in to a fort that uses the push relay | Sent to `push.wfpn.net`, which passes it to Google's FCM to deliver a push. Never sent to a fort |
| Push metadata: a random name for each of a fort's two services that send wakes, their public push keys, the network address, and when a fort sends a wake | `push.wfpn.net` and, for the delivery, Google's FCM. No message content, names or fort addresses. The random name, its send-only key and the phone's model go to that fort |

- **Who runs the server:** the user or their organization chooses the fort. The only server that is built in
  is the push relay, `push.wfpn.net`: the developer receives the push token and metadata above, and
  nothing else. For forts Kazatronics runs, such as the reviewers' one, Kazatronics receives that data too.
- **No third-party SDKs** for ads, analytics or crash reports, and no advertising ID. The Google SDKs
  are Firebase Cloud Messaging, which also has an installation ID of its own that it sends to Google, and
  [In-App Updates](#updates), which asks the Play Store app on the phone.
- **Collected or shared:** data sent off the device counts as collected, even when it
  goes to a server the user picked. Declare name, email address, user IDs, messages, photos, and
  files as collected for app functionality and account management, and not shared. Declare the
  push token and Firebase's installation ID as "Device or other IDs", collected for app functionality.
  Compare with [what Firebase says about its SDKs](https://firebase.google.com/docs/android/play-data-disclosure).

- **Android backup:** off. `allowBackup="false"` stops Google backups, and
  [`data_extraction_rules.xml`](../android/app/src/main/res/xml/data_extraction_rules.xml)
  also stops transfers to a new phone on Android 12 and later, so the tokens stay on the
  device. On a new phone, users sign in again.

Settle this before submitting:

- **"Is all data encrypted in transit?"** The app uses HTTPS, but for a fort without it
  the user can choose **Continue over HTTP** after a warning. Answer "yes" only if Play
  builds lose that option. Google's User Data policy asks for modern cryptography, such
  as HTTPS, for personal and sensitive data, so Play builds must require protected
  transport. Other builds keep the choice, for self-hosted forts on a VPN or a home network.

## App access for reviewers

Play Console > App content > App access: choose "All or some functionality is
restricted" and add:

- **Name:** WorkFort sign-in
- **Username:** `play-reviewer@demo.wfort.cc`
- **Password:** in Vaultwarden, `Google Play` > `Reviewer Password`. Enter it only in Play Console,
  never in this repository.
- **Instructions:**

  > 1. Open the WorkFort application.
  > 2. In "Fort Address", enter https://demo.wfort.cc and tap "Sign In".
  > 3. The browser opens. Sign in with the username and password above.
  > 4. The browser returns you to the app. If it doesn't, copy the address from the
  >    browser and paste it into the app.
  > 5. Allow notifications when asked.

The reviewer account must:

- work from any country, without a second factor, a VPN or an expiry date
- have no administrator rights, and see only sample data
- have a conversation with a large attachment, to try a download

Test the login on a phone that has never had the app before each submission.

## Account deletion

Play asks for a way to request account deletion in the app and at a web address. For
WorkFort Cloud accounts, both lead to the same page:

**https://workfort.app/account/delete**

Enter this address in Play Console > App content > Data safety, as the account deletion URL.

### In the app

**Delete WorkFort Cloud account** opens the page in the system's browser. It is only in
**Settings > General**, where nobody presses it by accident. **Menu > Settings…** opens that also
when signed out or while a fort loads: the menu is in the top bar, on the sign-in form, on the
loading screen of a fort and in the fort picker.

The app shows it only for WorkFort Cloud:

- the fort's address is `https://<slug>.wfort.cc`, or
- the fort's sign-in is at `https://auth.wfort.cc` or `https://oidc.workfort.app`, also when the
  fort has a domain of its own. The app knows this once somebody has signed in to the fort.

On the fort picker, one such fort in the list is enough. The app never shows it for self-hosted
forts or Local WorkFort, or before a WorkFort Cloud fort was added: accounts there are up to the
fort's administrator.

Finding the page needs no Cloud session. The page itself asks people to sign in and confirm. Its address is fixed in the app
(`web/shell/src/components/cloud-account-deletion.tsx`): it never comes from a fort, and
carries no token, session or account identifier.

### On the web

The page works in any browser, without the app. It also links people who are the only owner
of a fort to `/account`, where they can export, hibernate or delete that fort in the
browser, and to support when a deletion is stuck. Nobody has to install the app again.

### What it doesn't cover

These are separate from the deletion of a Cloud account. The app's texts and the store
listing must not mix them up:

- **Deleting a fort.** A fort can have other owners and members. Deleting one owner's
  account doesn't by itself delete a shared fort.
- **Hibernating a fort, and its prepaid plan.** Both belong to the fort.
- **Subscriptions bought in an app store.** People cancel them in that store.
- **Accounts on a self-hosted fort.** On a fort nobody has set up yet, the app shows
  **Create Admin Account**. That account exists only on that fort, and is not a WorkFort
  Cloud account: the page can't delete it. The fort's administrator does. The app has no
  way to delete it, and **Sign out** only revokes the session and removes the tokens from
  the phone. Settle how to answer Play for these accounts before submitting.

## Before submitting

Turn on **Managed publishing** in Play Console > Publishing overview. Approved changes then wait there until
somebody publishes them, so the review can finish before the launch.

Each of these must be checked on the build that goes to Play. None is covered by the
automated tests.

- [ ] **Protected transport:** the Play build offers no **Continue over HTTP** and sends
      nothing over plain HTTP, as the [User Data policy](https://support.google.com/googleplay/android-developer/answer/10144311)
      requires. Other builds still let people choose HTTP for a self-hosted fort.
      **Not done as of v0.199.0:** `workfortStore=play` changes nothing here, so Play builds offer
      **Continue over HTTP** like all others, and `network_security_config.xml` allows plain HTTP.
- [ ] **Push on a real phone:** with two forts signed in, a message at each wakes the app and shows the
      right fort's notification. After signing out of one, only the other's still arrive.
- [ ] **No lasting notification:** with a fort whose Sharkfin and Flow use the relay, there is no connection
      notification, with the app open or closed. A `sudo` request still arrives with the app closed and
      Sharkfin stopped, can be approved from the notification, and goes away when it is answered elsewhere.
- [ ] **Reviewer sign-in:** the reviewer login works on a phone that never had the app
      (see [App access for reviewers](#app-access-for-reviewers)).
- [ ] **Single sign-on (SSO) registration audit:** go through every sign-in page that the app opens and
      note whether people can create an account there. Each kind of account that can be
      created needs a way to delete it.
- [ ] **System browser on a real device:** on a phone with the Play build,
      **Delete WorkFort Cloud account** opens the page in the system's browser, not inside
      the app: from **Menu > Settings… > General** of a WorkFort Cloud fort, on the sign-in page while
      signed out, with the fort down, and when signed in. A self-hosted fort doesn't have it there.
- [ ] **Deletion without the app:** uninstall the app, then complete a deletion in the
      browser, including the export, hibernation or deletion of a fort by its only owner.
- [ ] **Stuck deletions reach an operator:** a support case for a stuck deletion raises an
      alert, and an operator confirms that it arrived.

## Store listing checklist

- [ ] App name (30 characters), short description (80) and full description (4,000)
- [ ] Icon: 512 x 512 PNG, 32-bit with alpha, up to 1 MB
- [ ] Feature graphic: 1024 x 500 JPEG or PNG without alpha
- [ ] Phone screenshots: 2 to 8, 9:16 or 16:9. Four or more at 1080 x 1920 to be eligible for promotion
- [ ] 7-inch and 10-inch tablet screenshots: 4 to 8 each, 9:16 or 16:9, sides of at least 1080 px
- [ ] Privacy policy at a public address, matching the data safety answers
- [ ] Account deletion address: https://workfort.app/account/delete
- [ ] Support email address
- [ ] Category, content rating questionnaire, target audience, and ads declaration ("no ads")
- [ ] Foreground service declaration (`remoteMessaging`) with its video
- [ ] Data safety form
- [ ] Reviewer login
- [ ] Everything under [Before submitting](#before-submitting)

Screenshots must show sample data only: no real names, messages or internal addresses.
[play-store-screenshots.md](play-store-screenshots.md) has the build, the demo fort and the steps.

## References

- [Foreground service declarations](https://support.google.com/googleplay/android-developer/answer/13392821)
- [`REQUEST_INSTALL_PACKAGES`](https://support.google.com/googleplay/android-developer/answer/12085295)
- [Battery optimization exemptions](https://developer.android.com/training/monitoring-device-state/doze-standby#exemption-cases)
- [Backup and device transfers](https://developer.android.com/identity/data/autobackup)
- [16 KB pages](https://developer.android.com/guide/practices/page-sizes)
- [Account deletion](https://support.google.com/googleplay/android-developer/answer/13327111)
- [User Data policy](https://support.google.com/googleplay/android-developer/answer/10144311)
- [Store listing assets](https://support.google.com/googleplay/android-developer/answer/9866151)
