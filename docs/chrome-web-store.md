# The co-pilot extension in the Chrome Web Store

How [`extensions/chrome`](../extensions/chrome/README.md) gets into the Chrome Web Store,
and what to enter in its [Developer Dashboard](https://chrome.google.com/webstore/devconsole).
The extension's name there is "WorkFort Browser Co-Pilot". The public name of the
desktop app is always "the WorkFort application" (short: WorkFort).

## Build the zip

```sh
SCOPE_VERSION=v1.2.3 mise run extension:zip
```

It writes:

- `dist/workfort-chrome-extension.zip`: the file to upload, with `manifest.json` at the top.
- `dist/workfort-chrome-extension-SHA256SUMS.txt`: its checksum.

`SCOPE_VERSION` sets the version in the manifest. Chrome takes one to four numbers up to
65535, so the build refuses anything else, such as `1.2.3-rc.1`. The build ends with
`mise run check:chrome-extension <file.zip> [version]`, which fails unless the zip has the
manifest at the top, that version, the third-party notices and the files the manifest names.

## Publish from GitHub

[`chrome-extension-publish.yml`](../.github/workflows/chrome-extension-publish.yml) tests
and zips the extension of a release tag, and uploads it with the Chrome Web Store API v2.
It also attaches the zip and its checksum to the GitHub Release. It refuses to publish a
tag that isn't on `master`.

| Input | Effect |
|---|---|
| `tag` | The release tag; empty when the workflow runs on a tag |
| `dry_run` | The default. Builds, checks and keeps the zip for 30 days as the artifact `chrome-extension-<tag>`, but publishes nothing. Signs in to Google if that is set up |
| `publish_mode` = `upload_only` | The default. Uploads a draft; somebody submits it in the dashboard |
| `publish_mode` = `staged` | Also submits it for review. Once approved, it waits until somebody publishes it in the dashboard |
| `publish_mode` = `default` | Also submits it for review. Once approved, it goes live by itself |
| `only_if_changed` | Off by default. Leaves the store alone unless the extension changed since the version it has |

### What a release does

"Release CLI" starts the workflow for each release with `publish_mode` = `default` and
`only_if_changed` on. Nobody has to click anything in the dashboard:

- **The extension changed:** the new version is uploaded and submitted. It goes live once
  Google approves it.
- **It didn't change:** the store is left alone, so that there is no needless review. The zip
  is still attached to the GitHub Release.

The comparison is with the release tag of the version that the store has: the one in review,
approved but not yet published, or rejected, else the published one. It covers what goes into
the zip: `extensions/chrome` without its tests and docs, `LICENSE.md`, and the build tasks.
Drafts and cancelled submissions don't count, so the next release makes up for a run that failed.

If an older version is still in review, `staged` and `default` cancel that review before they
upload the newer one. `upload_only` never cancels a review.

To submit a release even though nothing changed, run the workflow by hand on its tag with
`dry_run` off, `publish_mode` = `default` and `only_if_changed` off. The store takes only a
version newer than the one it has. A tag pushed by hand only uploads a draft.

### What is live, and what is in review

- **In GitHub:** the summary of each
  [run](https://github.com/Work-Fort/Scope/actions/workflows/chrome-extension-publish.yml)
  that isn't a dry run lists the published and the submitted version with their states as the
  run found them, and then what it did.
- **In the [dashboard](https://chrome.google.com/webstore/devconsole):** the current state,
  and the reason if a version was rejected. A release without changes to the extension doesn't
  submit a rejected version again; the run warns about it.

| State | Meaning |
|---|---|
| `PUBLISHED` | Live |
| `PENDING_REVIEW` | Waiting for Google's review |
| `STAGED` | Approved, and waits until somebody publishes it (`staged`) |
| `REJECTED` | Refused; the dashboard says why |
| `CANCELLED` | Taken out of review, by a newer version or by hand |

### Variables

There are no secrets: the workflow signs in through Workload Identity Federation (WIF).

| Variable | Where | What |
|---|---|---|
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `chrome-publish` environment | `projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| `CHROME_PUBLISH_SERVICE_ACCOUNT` | `chrome-publish` environment | Email address of the service account |
| `CHROME_PUBLISHER_ID` | `chrome-publish` environment | Dashboard > Publisher > Settings |
| `CHROME_EXTENSION_ID` | **repository** | The 32 letters that the store gives the extension. Not secret |
| `CHROME_PUBLISH_WORKLOAD_IDENTITY_PROVIDER` | **repository** | Turns on [publishing by releases](#what-a-release-does). Same value as `GCP_WORKLOAD_IDENTITY_PROVIDER` |

`CHROME_EXTENSION_ID` must be on the repository because the desktop builds need it, and
they don't use the environment. With it, the released desktop programs for Linux and
Windows let this extension start them ([how](desktop/device-bridge.md#how-chrome-reaches-the-app)).
macOS builds have no device bridge yet, so they don't. The AUR package is built on the user's
machine, without the ID: there, run `workfort -install-browser-host <extension ID>` once.

### Setup

Every step works in a browser.

1. **Google Cloud**, in the [console](https://console.cloud.google.com), in Kazatronics' project:
   1. Under APIs & Services, enable the **Chrome Web Store API** and the **IAM Service
      Account Credentials API**.
   2. Under IAM & Admin > Service Accounts, create a service account for this alone. It needs
      no role in the project, and no key.
   3. Under IAM & Admin > Workload Identity Federation, use the provider for GitHub that
      Google Play has, or create one: OpenID Connect, issuer
      `https://token.actions.githubusercontent.com`, mapping `google.subject` =
      `assertion.sub`, condition `assertion.repository == 'Work-Fort/Scope'`.
   4. On the service account, give the role **Workload Identity User** to only this
      environment's jobs:

      ```text
      principal://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/subject/repo:Work-Fort/Scope:environment:chrome-publish
      ```

2. **Chrome Web Store**, in the [dashboard](https://chrome.google.com/webstore/devconsole):
   1. Register the publisher account. Its Google account needs 2-step verification.
   2. Under Account, add the service account's email address. A publisher can have only one
      service account.
3. **GitHub**, in the [environments](https://github.com/Work-Fort/Scope/settings/environments):
   create `chrome-publish`. Allow only tags that match `v*` to deploy to it, and add required
   reviewers only if each run should wait for an approval, also those of releases. Set the
   first three variables of the table.
4. **First upload.** The API can't create an item, so this one is by hand.
   1. Under [Actions](https://github.com/Work-Fort/Scope/actions/workflows/chrome-extension-publish.yml),
      choose **Run workflow**, a release tag that contains the workflow, and leave `dry_run`
      on. Missing variables are only warnings then.
   2. Download the artifact `chrome-extension-<tag>` from the run. GitHub wraps artifacts in
      a zip: unpack that once, and upload the `workfort-chrome-extension.zip` inside.
   3. In the dashboard, choose **New item** and upload it. Fill in the
      [Store listing and Privacy tabs](#what-the-store-asks), and submit it.
5. **Extension ID.** Copy it from the item's Package tab. Add it as `CHROME_EXTENSION_ID` to the
   [repository's variables](https://github.com/Work-Fort/Scope/settings/variables/actions). The
   next release has desktop programs that know the extension.
6. **Check.** Run the workflow on the next release tag with `dry_run` off and
   `publish_mode` = `upload_only`, and look at the draft in the dashboard.
7. **Turn it on.** Add `CHROME_PUBLISH_WORKLOAD_IDENTITY_PROVIDER` to the repository's
   variables. Releases then [publish the extension](#what-a-release-does) when it changed.
   Delete the variable to turn it off again.

Always run it on a tag: the environment refuses branches, so the `tag` input only helps
where its rules allow the branch.

## What the store asks

### Single purpose

> Lets an agent of the user's own WorkFort work in one browser tab that the user chose to share.

### Permissions

The Privacy tab asks for a reason for each permission in
[`manifest.json`](../extensions/chrome/public/manifest.json).

| Permission | Why the extension needs it |
|---|---|
| `debugger` | Reads and operates the tabs that the user shared, and no others: their accessibility tree, screenshots, clicks, typing and navigation. It also holds back a step to a website that the user hasn't approved, before the request leaves. **Share this tab** alone doesn't attach it: it is attached only while an agent is actively working on that tab, and detaches by itself after 15 seconds without an action, or when the share ends. Meanwhile Chrome shows its own bar, and Cancel there ends the share. While the user decides about a website that the page wants to go to, it stays attached. The commands are a fixed list in [`debuggee.ts`](../extensions/chrome/src/debuggee.ts); none comes from a message |
| `nativeMessaging` | The only connection of the extension: to the WorkFort application on the same computer, which passes on the agent's requests. The extension contacts no server |
| `activeTab` | The user shares the tab in front by opening the popup and pressing the button there |
| `tabs` | Reads the title and address of the shared tabs, to list for the user what is shared and to notice when it changes. Goes to one that the user clicks in that list. Notices which tab is in front, for the dot on the button, and when a shared one is closed, and closes windows that the shared page opens without approval |
| `storage` | Remembers the numbers of the shared tabs for the browser session (`storage.session`), to let go of them if Chrome restarts the extension's worker. Nothing is written to disk or synced |

`debugger` gets a closer look in review. Explain in the notes for the reviewer how to try
the extension: it does nothing without the WorkFort application running on the same computer.

**Remote code:** none. All code is in the zip, and it isn't minified. The functions that run
in the page come from [`page.ts`](../extensions/chrome/src/page.ts).

### Privacy

The store counts data as handled even when it only goes to a program on the same
computer, so the extension needs a privacy policy at a public address, and the data
form filled in. As of this writing:

- **What it handles:** while a tab is shared and an agent works in it, the content of that
  page (text, structure, screenshots), its address, and files that the user approved for
  upload. Pages can contain anything, such as names, messages or payment details.
- **Where it goes:** to the WorkFort application on the same computer, and from there to the
  agent on the fort that the user connected. What that agent does with it, such as sending
  it to a model provider, depends on the user's fort.
- **What it doesn't do:** no ads, analytics or tracking, no sale of data, no other tabs, and no
  browsing history. It keeps nothing after the share.
- **Data form:** declare "Website content". Decide with the policy at hand whether
  "Web history" and the kinds of personal data that a page can show belong there too.
- **Limited Use:** the policy, or a page one click from the website's home page, must say that
  the use of the data complies with the Chrome Web Store User Data Policy, including its
  Limited Use requirements.

Check this again when a release adds a permission or a new kind of data.

## Before submitting

- [ ] Privacy policy that covers the extension, at a public address, with the Limited Use statement
- [ ] A reason for each permission, and none that the extension doesn't use
- [ ] Data form that matches the policy
- [ ] Description, category and language
- [ ] Icon: 128 x 128 PNG (it is in the zip)
- [ ] Screenshots: 1 to 5, 1280 x 800 or 640 x 400, with sample data only
- [ ] Small promotional image: 440 x 280 (optional)
- [ ] Support contact
- [ ] Notes for the reviewer: how to get the WorkFort application and share a tab

## References

- [Chrome Web Store API](https://developer.chrome.com/docs/webstore/using-api) and its
  [service accounts](https://developer.chrome.com/docs/webstore/service-accounts)
- [`upload`](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/media/upload),
  [`publish`](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/publish),
  [`fetchStatus`](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/fetchStatus),
  [`cancelSubmission`](https://developer.chrome.com/docs/webstore/api/reference/rest/v2/publishers.items/cancelSubmission)
- [Privacy tab](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy) and
  [user data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)
- [Images](https://developer.chrome.com/docs/webstore/images)
- [Version numbers](https://developer.chrome.com/docs/extensions/reference/manifest/version)
