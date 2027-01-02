# Approving `sudo` commands at the machine (Linux)

An agent that needs root for one command asks for it, and an admin of the machine approves or denies it on the desktop.
The agent's account never gets root itself. It is off until you set it up. Approving at the machine works offline;
[approving from elsewhere](#approving-from-elsewhere) goes through Flow and is a separate setting.

| Part | What it does |
|---|---|
| `workfort-sudo-approver` | The root service. Keeps the requests, decides who may do what, runs approved commands. |
| `workfort-sudo-approve` | The wrapper that agents run. It has no rights of its own. |
| The WorkFort application | Shows requests to admins and passes on their answers. |

## Before you turn it on

**One click approves, so the service must be able to trust who clicks.** It can tell which Linux user answered, but not
which program did. Therefore:

- **No agent may run under an admin's account**, or be able to start programs there, for example with an SSH key. It
  could approve its own requests: to the service, its click is the admin's. The setup can't check this for you.
- **Agent accounts must have no other way to become root**, or approval would mean nothing: an agent with another `sudo`
  rule, or in a group such as `docker`, can become root without asking. That is why the setup refuses to finish, and the
  service to run, while an agent account has any `sudo` rule except one for the wrapper, or is in a group that amounts
  to root (`wheel`, `sudo`, `docker`, `libvirt`, `disk`, `input` and others).
- The setup can't see every way to root. Check for files that agents can change and root runs (scripts, systemd units,
  timers), and for rules of polkit or `doas`.

## Setting it up

1. Create the config, owned by root, from the example:

   ```sh
   sudo install -Dm644 /usr/share/doc/workfort/sudo-approver.example.toml /etc/workfort/sudo-approver.toml
   ```

2. Set `admin_group` (`wheel` on Arch, `sudo` on Debian) and `agent_accounts` in it. There are no defaults for these, and
   an unknown or invalid setting stops the service.
3. Run the setup. It names every problem, and turns the service on only when there is none:

   ```sh
   sudo workfort-sudo-approver setup
   ```

`sudo workfort-sudo-approver check` only checks. After a change to the config, restart `workfort-sudo-approver.service`.

**A new `sudo` rule for an agent is only noticed at the next start of the service.** The setup and every start check the
rules; a running service doesn't. After changing sudoers, run `sudo workfort-sudo-approver check`. Groups are looked up
again for each request and each approval.

Agents need no `sudo` rule: the wrapper runs as they are. An existing rule for the wrapper keeps working, because the
wrapper then becomes the calling account again. Your own `sudo` doesn't depend on the service.

## Approving

WorkFort connects to the service by itself, also when it runs in the background (`workfort.service`, `--background`).
It needs no sign-in and no network for this. With `local_approval = false`, a click at the machine is refused, and only
signed answers count. Someone who isn't in the admin group sees nothing. After joining the group,
restart WorkFort.

- **Each new request is a notification** that stays until it is answered. **Deny** is always there. **Approve** is there
  only for a short command that the notification shows in full (see below); otherwise it says **Review**. A click on the
  notification itself opens Review and never approves.
- **A new request comes with a sound**, once: Flow's notification sound if it has one, otherwise WorkFort's own. There is
  none while WorkFort is muted, in quiet hours, or while Flow is muted in WorkFort's settings. If you chose the system
  sound for Flow there, or WorkFort can't play one, the notification server is asked for its sound instead.
- **Review** is a window of its own with the full command, the program, the folder, the warnings and the script. Approve
  works a second after the request appears, so that a click or key meant for something else can't approve.
- **Copy** beside the command and the script copies the exact text, with its hidden characters as they are rather than as
  the window writes them out.
- **After Approve the window goes on with the command**: that it runs and for how long, what it prints, and how it ended.
  Closing the window doesn't stop it. "Got the result" shows only once the service has given the result to the account
  that asked. This is for requests of this machine; for another machine's, the window closes as before.
- **The list has new requests first, then what you approved today**, with its output. Each admin sees only what they
  approved themselves, here or with their device.
- **A script has colours** if its `#!` line, or else the program that runs it, says that it is sh, bash, zsh, fish, Python
  or another language that WorkFort knows. They only help reading, and can be wrong: the text is the same with and
  without them. A script in another language, or of more than 100,000 characters, stays plain. Nothing is loaded from the
  network for this.
- **Closing a notification or the window only puts the request off.** It stays in the list: "Sudo Requests" in the tray
  menu, or "Show" on the note in the main window.
- After signing in, several waiting requests get one notification, which opens the list.
- A countdown shows only if the request expires. An answer, on whichever admin's desktop, closes the notification and
  the window everywhere, except where the admin who approved it has it open: there it shows how the command goes on.
- **Characters that don't show**, or that change the order of the text, are written out, such as `⟨U+202E⟩`. This
  changes only what you see, not what runs.

Only that window and the notification can answer. WorkFort's main window can't, because it also runs the web interfaces
of your fort's services.

### Notification servers

| Server | Buttons | What was checked |
|---|---|---|
| swaync 0.12 | Yes | Shown in full, closes with the request |
| dunst 1.13 | In a menu (middle click by default, or `dunstctl context`) | Shown in full, Review |
| mako 1.11 | None: a click opens Review; `makoctl menu` has the others | Four lines, Approve and Review through `makoctl` |
| GNOME, KDE Plasma | Yes, by their documentation | Not tested yet |

- **The limit for Approve on a notification.** mako shows four lines of about 35 characters with its default settings and
  cuts off the rest without a sign: with a command of 80 characters, the folder was gone. So WorkFort offers Approve only
  when the title, the command and the folder fit in four lines of 34 characters. That leaves two lines, about 60 characters, for
  a command in `/` whose program isn't a link. `inline_approve_max_length` can only lower this. If your notifications are
  smaller or your font is larger than the defaults, set it to 0.
- **A server without buttons**, or none at all: Review opens by itself. WorkFort asks for no keyboard focus then, but on
  Wayland the compositor decides, and sway gives it to new windows. Nothing in the window reacts to typing. To keep the
  focus where it is, use a rule such as `no_focus [title="^Sudo Requests"]` (sway).

### Waking the agent

When a request made with `--notify-agent`, or a job that asks every time and was started with it, has ended, WorkFort asks Flow to wake that agent, as the person who is signed
in. The message holds only the request's ID, the machine and the result: which agent to wake is only a claim, so nothing
that an agent wrote is passed on. The agent reads the output itself with `--output ID`. Without a connection to the fort,
this waits. If Flow refuses, WorkFort says so in the list, and the result stays on the machine.

When Flow knows the request, exactly one of the two wakes the agent:

| How it ended | Who wakes the agent |
|---|---|
| Answered at the machine | WorkFort, as above |
| Answered from elsewhere, expired, or ended without being run | The rule in Flow |
| Withdrawn by the agent | Nobody |

## Approving from elsewhere

An approver can answer on another desktop or on an Android phone, with a signature that this machine checks itself. **Flow only carries the
request and the answer; it can't approve anything.** The machine connects to Flow, and nothing connects to the machine.
With `local_approval = true` (the default) both ways work at once, and the first valid answer counts.

### Before you turn it on

- **A device on the list is as good as a password for root here.** Its desktop signs whatever its admin clicks, so the
  rule for agents applies there too: no agent may run under that account or be able to log in to it. **Never add a
  desktop where agents can log in as the approver, or start programs under that account. They could approve their own
  requests.** Use a phone for that, or another desktop.
- **The desktop needs this root service as well.** The service there keeps one signing key per admin, in a file that only
  root can read, and signs only answers to requests and
  [switching jobs off](#seeing-and-switching-off-jobs-from-elsewhere). It doesn't need `[remote]`, but it needs its own config, with at
  least one existing account in `agent_accounts` (one made for this is enough if no agent works there).
- **Requests are stored in Flow**: the command, the folder, the script and the preview. Everybody who may read the
  instance can read them, also later. **They must never contain secrets** such as passwords, tokens or keys. Say so in
  the instructions of your agents too.
- **For phones, Flow must advertise its notification path** (`--advertise-notification-path`). Without it, WorkFort on
  Android doesn't find Flow and shows no requests. Desktops don't need it.

### Setting it up

1. In Flow, create an instance for this machine only, and an identity for the machine that may read, write and
   transition work items on that instance and nothing else (`work_item:read`, `work_item:write`,
   `work_item:transition`). It must not be an approver.
2. Fill in `[remote]` in `/etc/workfort/sudo-approver.toml`. The example explains the settings. The token, or the key of
   the client certificate, must be root's file with mode 0600. It is read again for each connection, so another program
   can renew it. Don't change `machine_id` while requests are open: they name the old one, so no answer to them counts.

   **On a server, also set `local_approval = false`** (above `[remote]`). With the default, `true`, any program that runs
   under an admin's account there can approve through the service's socket, without a signature and without a `sudo`
   password. Keep `true` only on a desktop where an admin answers the popups.
3. Print the workflow, and give it to the instance: `template` is the body of `PATCH /v1/templates/{id}`, and `rules`
   are the instance's rules.

   ```sh
   sudo workfort-sudo-approver flow-template ROLE_ID
   ```

   `ROLE_ID` is the role whose members may answer. For people who sign in with OIDC, Flow takes roles from the groups of
   their sign-in, so it must be one of those. This only decides who may press the button in Flow. Which answers count is
   decided by the list of devices on the machine.
4. Restart `workfort-sudo-approver.service`. The journal says `Flow has this machine's requests` once it works.

### Devices

A device is a Linux desktop with this root service, or an Android phone with WorkFort. Each has a key of its own. On a
desktop, only the root service can read it. A phone makes it in the Android Keystore, in secure hardware if it has any, and
it can't leave the phone. WorkFort says so if a phone keeps it in software only.

On Android 12 to 14, bugs in Android affect this key. The phone needs a screen lock (PIN, pattern or password), or it can't
make the key. Removing the screen lock deletes the key: remove it from the machines and add the new one. After unlocking
with a face or another weak biometric, an answer can fail until the phone is unlocked with the PIN, pattern or password.

To see a device's public key and fingerprint, open Settings, General, Sudo approvals in WorkFort on that device and click
**Show Key…**. They are in a window of their own because web interfaces of other services run in the main one, and could
show you a wrong key there.

On the machine that is to be approved, as an admin and with your own `sudo` (not through a request of an agent):

```sh
sudo workfort-sudo-approver device add USER PUBLIC_KEY   # USER is the admin of this machine that it answers for
sudo workfort-sudo-approver device list
sudo workfort-sudo-approver device remove FINGERPRINT
```

**Compare the fingerprint with the one on the device itself** before you type `yes`: the key may have been swapped on its
way to you. Remove a device that is lost, sold or reset, on every machine that has it. Reinstalling WorkFort on a phone or
clearing its data makes a new key: remove the old one and add the new one. A removed device stops counting at once, without a restart. A change is logged in
`/var/lib/workfort-sudo-approver/devices.log` and the system's log. An agent's request can't change the list, not even an
approved one that runs this command directly. (An approved script runs as root and can change anything.)

### What the approver sees

The same window as at the machine: the list, and Review with the command, the folder, the script, the warnings and the
preview. All of it is read from the exact bytes whose SHA-256 the gate in Flow names and the answer is signed for. **The
title and description of the item in Flow are never shown there**, because they aren't part of what is signed. A request
whose bytes don't match, or that needs a newer WorkFort, is listed as one that can't be shown and can't be answered.

If an answer didn't count, the request comes back with the reason. That reason is marked as a message from Flow: it isn't
part of the signed request either.

A notification offers Approve only if the machine allows it and the notification shows all of the request. On a locked
phone, answering asks to unlock it first, and from Android 9 on the key itself doesn't sign while the phone is locked.
While WorkFort is muted or in quiet hours, a phone shows requests without a sound.

### What is checked

An answer counts only if all of this is true. Denying is checked in the same way.

1. The device is on this machine's list, and its owner is in the admin group now.
2. The signature (ECDSA with P-256 and SHA-256) is valid for the key on the list. It is not post-quantum; there is a
   [proposal for a version that is](approval-signature-migration.md).
3. What was signed names this machine, this request, the SHA-256 of the exact bytes that the machine sent, and the same
   decision that Flow reports.
4. The request is still open, and then everything that is checked for an answer at the machine.

An answer that fails is logged as `remote_answer_refused`, and the request goes back to the approvers with the reason in
the field `last_answer_refused`. **After three of them the request ends as `not_run`.** An item that somebody closes in
Flow counts as one of the three, and the request is filed again.

**When Flow can't be reached**, requests wait on the machine, however long that takes, and answers at the machine still
work. Afterwards the machine compares all its requests with Flow's items and does what is missing. Someone who controls
Flow can hold answers back or use up the three attempts, but can't approve or deny.

## For agents

```sh
workfort-sudo-approve systemctl restart nginx         # prints the request's ID and returns
workfort-sudo-approve --script ./fix.sh --verbose     # a script, with its arguments
workfort-sudo-approve --wait ID                       # waits, prints the output, exits with the exit code
workfort-sudo-approve --output ID                     # the output so far
workfort-sudo-approve --status ID                     # JSON
workfort-sudo-approve --cancel ID                     # withdraws it
```

- A request waits until an admin answers, also across a restart of the machine. `expires_after_seconds` changes that.
- An identical open request returns the ID of the first. Each account may have `max_open_requests` open,
  and make 10 new ones in 10 minutes (`max_requests_per_window`, `request_window_seconds`). Withdrawn and denied ones
  count.
- Commands run without a terminal or input, with a clean environment, in the folder where the request was made.
- Only the account that asked and the admin who approved it can read the output. The last 100 approved requests of each account are kept,
  and apart from them the last 100 others.
- With `--notify-agent ID`, WorkFort wakes that Hive agent when the request has ended. This also works for
  [jobs that ask every time](#jobs-that-ask-every-time).
- `--wait` exits with 125 if the command didn't run or its exit code is unknown.
- **Never put secrets in a command, a script or anything it prints as a preview**: admins see them, the command is
  logged, and with approval from elsewhere all of it is stored in Flow. Have the command read a secret from a file that
  only root can read.

**Programs and scripts.** Only root may be able to change the program. To run something of your own, use `--script`: the
service stores its own copy, shows the admin that text and runs that copy. A script must be valid UTF-8, start with `#!`
and be at most 1 MiB. A larger one is refused: split the change into several scripts.

**Run from `/` when the folder doesn't matter** (`cd / && workfort-sudo-approve …`). Many programs read settings from the
folder they run in. If others can change that folder, as with your home or a checkout, the admin gets a warning and has to
open the Review window.

## Approved jobs

A job is a command that was approved once and then starts without asking, such as the deploy of a service that happens many
times a day. A file that only root can change says exactly what runs, who may start it and which values may differ. There
are none until you install one. A job can also [ask every time](#jobs-that-ask-every-time), with a preview.

```toml
#!/usr/bin/workfort-sudo-approver install-job
name = "deploy"
description = "Deploys one image of a service"
executable = "/usr/local/sbin/deploy-service"
args = ["--service", { input = "service" }, "--image", { input = "digest" }]
accounts = ["deployer"]
timeout_seconds = 600
# Every other file that the program reads or runs.
files = ["/etc/deploy/web.yaml", "/etc/deploy/chat.yaml"]

[inputs.service]
description = "The service to deploy"
choices = ["web", "chat"]

[inputs.digest]
description = "The image's digest"
pattern = "sha256:[0-9a-f]{64}"
```

| Field | Meaning |
|---|---|
| `name` | Lowercase letters, digits and `-`. The file is `/etc/workfort/sudo-jobs/<name>.toml`. |
| `description` | One line, at most 1000 bytes. |
| `executable`, `args` | The program, as an absolute path, and its arguments. |
| `accounts` | The Linux accounts that may start the job. Nobody else can, admins included. |
| `timeout_seconds` | A run that takes longer is stopped, with everything it started. At most 86400. |
| `files` | Every script and config that the program uses and that isn't in `args`. **The service can't find these by itself, so list all of them**, also those in `cwd` or in a folder that `args` names. |
| `folders` | Folders that the program or the preparation reads files from, such as a checkout. Everything in them is checked at every start. |
| `cwd` | The folder it runs in. `/` if absent. |
| `ask_every_time` | `true`: an admin approves each run. |
| `preparation` | Only with `ask_every_time`: what runs first, to show the admin what the run would do. |
| `inputs` | Each has `choices`, or a `pattern` (a regular expression) that must match the whole value. |

**An input is always one whole argument** and never goes through a shell. Every input must be given. Whatever the job
file allows, a value can't be empty, start with `-`, be longer than 1024 bytes or have characters other than printable
ASCII. Don't use secrets as inputs: they are logged and listed.

**At every start the service checks** that only root can change the job file, the program, the interpreter in its `#!`
line, the folder, everything in `files` and `folders`, each path in the arguments, and the folders in which programs are looked up.
Symlinks are resolved first, and every parent folder counts. If one fails, nothing runs.

**For a folder in `args` or `cwd`, only the folder itself is checked, not the files in it.** If the program reads files
there, list each of them in `files`, or the whole folder in `folders`.

**In `folders`, one file that somebody else can change stops the job**, and so does anything but files, folders and
symlinks. A symlink must lead to a file that only root can change, or into one of the `folders`. This is checked right
after the start, so the reason is in `--wait ID`. An agent's request to install a job checks only the folders
themselves; `install-job` then checks what is in them.

### Starting one

```sh
workfort-sudo-approve --jobs                                          # those you may start, with their inputs
workfort-sudo-approve --start-job deploy service=web digest=sha256:…  # starts at once, prints the run's ID
workfort-sudo-approve --wait ID                                       # as for a request; exits with 124 on a timeout
workfort-sudo-approve --job-runs                                      # your latest runs
```

A job runs once at a time: a second start is refused, not queued. It runs like an approved command: as root through
`sudo`, without a terminal or input, with a clean environment.

### Jobs that ask every time

For what an admin has to see each time, such as a deploy with Pulumi, an Ansible play or an upgrade. An unprivileged account
first prepares a preview. The admin reviews it, and the approved run then uses the plan that was saved with it.

```toml
#!/usr/bin/workfort-sudo-approver install-job
name = "pulumi-up"
description = "Deploys a Pulumi stack"
executable = "/usr/local/sbin/stack-up"
args = [{ input = "stack" }, { saved_plan = true }]
accounts = ["deployer"]
timeout_seconds = 1800
# The whole checkout, with everything that is installed in it.
folders = ["/srv/infra"]
ask_every_time = true

[preparation]
account = "pulumi-preview"
executable = "/usr/local/bin/stack-preview"
args = [{ input = "stack" }, { saved_plan = true }]
timeout_seconds = 600

[inputs.stack]
choices = ["dns", "ca"]
```

1. The agent starts it like any job, and gets the ID at once.
2. **The preparation runs** as `account`, through `sudo`, with a clean environment and that account's own home. What it
   prints on its standard output is the preview.
3. **An admin gets a request with the preview**, always in the Review window or, with `[remote]`, also through Flow.
   Above the preview the service writes the job's name and description, the inputs, the account that made the preview and
   the SHA-256 of the saved plan. Everything after "What follows was printed by" comes from the preparation. `--status`
   says `preparing`, then `open`.
4. **After the approval the service checks everything again** and runs the job as root, once.

| Field of `preparation` | Meaning |
|---|---|
| `account` | A Linux account only for this, with credentials that can read but not change anything. Nobody else may be able to use it ([what is checked](#the-account-for-the-preparation)). |
| `executable`, `args`, `cwd`, `files`, `timeout_seconds` | As for the job itself. Only root may be able to change these files too. |

**`{ saved_plan = true }` stands for the path of the plan**, in both `args` or in neither. The preparation gets a path that
it can write to. Once it has ended, the service copies the file to where only root can read or change it, and the
approved run gets the path of that copy. The plan is at most 64 MiB. It is deleted when the run has ended, or when the
request is denied, withdrawn or expires. **The program must use only that plan and stop when it no longer fits**: the
service can't check what a program does with it.

**Without a saved plan, the preview is only a forecast.** The run then works out again what to do.

**The plan doesn't contain the code, so list the checkout in `folders`.** The service takes one SHA-256 of each folder
before the preparation: of all paths, types, modes, link targets and contents in it. It compares them after the
preparation and again right before the approved run. If a file was changed, added or removed, nothing runs. So neither
program may write there, not even as root. **The preparation must print the full commit that it used**, such as with
`git -C /srv/infra rev-parse HEAD`, because the service doesn't know about Git and the admin has to see it.

#### The account for the preparation

The admin believes the preview, and root runs its plan. So nobody but the service and root may be able to use the
account or change what it reads. A fitting one, which can't log in:

```sh
sudo useradd --system --user-group --create-home --shell /usr/sbin/nologin pulumi-preview
```

It is refused if it

- is root, an agent or an account that starts the job, or is in a group that amounts to root;
- is in the same group as an agent, its primary group included;
- isn't in `/etc/passwd` itself, but for example in a directory service, or shares its user ID;
- has a password that isn't locked in `/etc/shadow`;
- has SSH keys in the files that `sshd -T -C user=…` names, or `sshd` may accept others for it (`AuthorizedKeysCommand`,
  `TrustedUserCAKeys`). A `Match User` block with `PubkeyAuthentication no` in `sshd_config` rules those others out;
- has a home that somebody else can change or, if it is missing, create;
- has a `sudo` rule.

`install-job`, `check-job` and `check` check all of this. The service checks it again before each preparation, except for
the `sudo` rules. **If `sshd` is installed but doesn't answer, the account is refused**, for example when it has no host
keys yet (`ssh-keygen -A`) or a `Match` block depends on the client's address.

**The service can't check everything**: whether an agent can change files in that home or the credentials there, or log in
in another way, such as with Kerberos or another SSH server.

**Nobody is asked, and nothing runs, when the preparation**

- prints more than 1 MiB (nothing is ever cut off: split the change), text that isn't valid UTF-8, or nothing;
- exits with another code than 0, or runs out of time;
- should save a plan and leaves none.

`--wait` then says why and prints its error output to the agent, so don't let it print secrets. An admin sees only the
standard output: if problems on the standard error matter for the review, let the program redirect them there.

**An approved run is refused** if the job file, the program, a file in `files` or one that is a whole argument,
anything in `folders`, the folder, or the saved plan isn't what it was when the job was started, if the job was switched off, or if the account may
no longer start it. The agent then has to start the job again.

- From its start to its end a job is busy, also while it waits for an admin, so that no other run of it makes the preview
  wrong. A second start is refused with the ID of the first. `--cancel ID` withdraws it, also during the preparation.
- It counts as a request for `max_open_requests` and `max_requests_per_window`, and expires like one.
- **An answer can take hours, so let WorkFort wake the agent**: `workfort-sudo-approve --notify-agent ID --start-job
  pulumi-up stack=dns`. The option comes before `--start-job`. The agent is woken when the job has completed (also if it
  ran out of time), was denied, expired or didn't run, and also when its preparation failed and nobody was asked. Such a
  failed preparation counts for `max_requests_per_window` too. A job that starts without asking refuses the option: use
  `--wait`.
- An input that only the preparation gets doesn't show in the command, so the admin gets a warning with its value.
- If the service restarts, a request that waits stays. A preparation is stopped, and the job has to be started again.

### Adding, changing and switching off

An admin uses `sudo`:

```sh
sudo workfort-sudo-approver install-job deploy.toml   # adds or replaces it; check-job only checks
sudo workfort-sudo-approver remove-job deploy
sudo workfort-sudo-approver jobs                      # all jobs, broken ones too
sudo workfort-sudo-approver runs deploy               # who started it, with which inputs, and the result
sudo workfort-sudo-approver job-off deploy            # no new runs; one in progress goes on
sudo workfort-sudo-approver job-on deploy
```

**An agent asks for each of these like for any command**, and an admin approves it in the Review window. To add or change
a job, it submits the job file itself, so that Review shows all of it:

```sh
workfort-sudo-approve --script deploy.toml    # needs the first line of the example above
```

The admin gets a warning that names the job and the accounts that can then run it as root without asking, and another if
its program is a shell or can start other programs, or if it powers off, restarts or suspends the machine. A job file
that couldn't be installed is refused right away, before anyone is asked.

- A job that is off stays off when its file is installed again.
- A request for `job-on` always needs Review: Approve isn't offered on its notification.
- Changes count at once. The service needs no restart.
- The last 100 runs of each job are kept. The journal has all of them, with the account, the inputs and the result.
- If the service restarts during a run, the run goes on, keeps its time limit and keeps the job busy. Its exit code is
  then `unknown`. While the service is stopped, nothing enforces the time limit.
- A timeout doesn't reach what the program started through another service, such as a container or a systemd unit.

### Seeing and switching off jobs from elsewhere

With `[remote]` set, WorkFort on another desktop or an Android phone shows the jobs of all your machines: open Settings,
General, Fixed jobs and click **Show Jobs…**, or click **Fixed Jobs** in the list of requests. For each job it shows
whether it is on, and its last 10 runs: who started them, when, with which inputs and how they ended. **The output of a
run never leaves the machine.** A run of a job that asks every time is shown once it was approved and has started; until
then it is a request. The inputs leave the machine: everybody who may read the machine's instance in Flow can read them.

**Switch Off** takes one tap. The device signs it, and the machine switches the job off only if all of this is true:

1. The device is on this machine's list, its owner is in the admin group now, and the signature is valid.
2. What was signed says that it switches a job off, and names this machine and this job. An approval of a command doesn't
   count, and this doesn't count as one.
3. It names the job's current `nonce`, a random value that changes each time the job is switched. So an old Off can't be
   used again.

No new run starts then, and one in progress goes on. WorkFort shows the job as on until the machine reports that it is
off. If the machine refuses, WorkFort shows why, and the journal has it as `remote_job_off_refused`.

**There is no way to switch a job on from there.** That takes `job-on` on the machine: by an admin with `sudo`, or as an
agent's request that an admin approves in Review.

What Flow holds about jobs isn't signed. Someone who controls Flow can show wrong runs or a wrong state and hold an Off
back, but can't switch a job on or off.

**What this needs in Flow:**

- The steps `fixed_job` and `fixed_job_removed` in the workflow. **If you set the instance up before they existed, print
  the workflow again with `flow-template` and update the template.** Until then the journal has an error about it once
  the machine has a job; requests work as before.
- `work_item:write` on the machine's instance for the people who may switch jobs off, because WorkFort leaves the signed
  Off in the job's item. Without it WorkFort says "You may not do this in Flow."

## What the service guarantees

- **Who is calling** comes from the kernel (`SO_PEERCRED`), and only the user ID. The groups are looked up again when a
  client connects, when it answers, and for each message it is sent.
- **Admins can't ask, and others can't answer.** Accounts that aren't admins are never told about others' requests.
- **Answers from elsewhere** count only with a valid signature by a device on the machine's list
  ([what is checked](#what-is-checked)).
- **A preview comes from an account that only the service and root can use**, as far as
  [this can be checked](#the-account-for-the-preparation). The plan that runs is the root-owned copy made before anyone
  was asked, with the SHA-256 that the admin saw, and everything in the job's `folders` is as it was for the preview.
- **At most once.** An approved request is stored as used before its command starts. If the service or the machine stops
  meanwhile, the command isn't run again: the result says `not_run`, or that the outcome is unknown.
- **What was approved is what runs.** The service checks the program's SHA-256, the folder, the script's copy and the
  account's right to ask again after the approval. If one changed, nothing runs and the agent is told why.
- **Approve on the notification** is only offered for a short command of plain characters without a warning. Shells,
  interpreters, editors, programs that start others, commands that power off, restart or suspend the machine (such as
  `rtcwake -m off`, `reboot` or `systemctl suspend`), arguments that name files others can change or create, a folder
  that others can change, and every script need the Review window. So does a command that runs in `state_dir`,
  `jobs_dir` or `plans_dir`, or names a path in them, the config file, or a folder that contains any of these, such as
  `/etc` or `/`, also through a symlink: deleting a job's state file, for one, would switch the job back on.

A script gets a warning too if it seems to contain such a power command. This looks for the usual commands by name, so a
script without the warning can still do it: read the script.

**Not covered:** the contents of other files that a command reads. A file named as an argument that others can change or
create gets a warning. Use `--script` instead of `bash some-file`.

## Logging

The service writes a line of JSON to the journal for each request, answer, start and end, for each job that is switched
or changed, for each preparation that starts, succeeds or fails, and for everything it refuses:

```sh
journalctl -u workfort-sudo-approver
```

Commands run through `sudo` as root, so they are also in `sudo`'s own log. With `Defaults log_subcmds` in sudoers, so are
the commands that they start.

**Don't set `log_subcmds` on Fedora.** Its `sudo` is built with `--disable-intercept`: with the option set, 7 of 25
commands were killed by `SIGHUP` at their start in a test of `sudo` 1.9.17p2 without this service. Arch's `sudo` of the
same version had none.

## The socket

`/run/workfort-sudo-approver/approver.sock` carries one JSON object per line. With admins it speaks the
`workfort.scope.v1` types of [Work-Fort/Proto](https://github.com/Work-Fort/Proto)
(`proto/workfort/scope/v1/sudo_approval.proto`), and with the wrapper the messages in
`go/scope/internal/sudoapprover`.

- `device_key` comes first after connecting: the public key with which this machine signs for the connected admin.
- `sign` has the bytes of another machine's request and a decision, and is answered with `signed` or an `error`. The
  service writes the signed statement itself, so nothing else can be signed. This needs no `[remote]`.
- `sign_job_off` names another machine, its job and the job's `nonce`, and is answered in the same way, with the nonce as
  the `id`. There is no message for switching a job on.
- `finished` goes to one admin, first the one who answered, and again every 30 seconds until `finished_ack`.
- `runs` asks to be told how the requests go on that this admin approved: a `run` for each that runs or was approved in
  the last 25 hours, and again on every change. `run_output` has an `id`, a `stream` and an `offset`, and is answered
  with a part of the output. Nobody gets these without asking. Work-Fort/Proto doesn't have them yet: they are in
  `go/scope/internal/sudoapprover/runs.go`.
- For jobs, admins can send the wrapper's messages too, on the same connection.
- `error` codes: `invalid`, `unknown_type`, `invalid_decision`, `not_found`, `not_open` (answered, expired or withdrawn
  already), `not_admin` (the connection closes too), `not_finished`, `local_approval_off`, `unsupported_version` (of a
  request to sign), `internal`; for jobs also `not_allowed`, `invalid_input`, `broken_job`, `unsafe_files`, `job_off` and
  `already_running`.

A password or fingerprint prompt after Approve could be added later as a setting: the service would ask for it itself
before it runs the command, and the messages would stay the same.

## Tests

`go test ./internal/sudoapprover` in `go/scope` needs no root: it uses made-up accounts and a stand-in for `sudo` and for Flow.
Those for jobs that ask every time can't run as root.
The job tests fail where others can write to a folder in `PATH`, such as `/usr/local/bin` on GitHub's runners, because
the service refuses to run jobs there.
`mise run test-go-sudo-approver-root` uses real ones. It adds accounts and `sudo` rules, so run it on a throwaway machine
only.
