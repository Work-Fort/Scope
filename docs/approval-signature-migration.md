# Moving `sudo` approval signatures to post-quantum algorithms

**Status: proposal, for architecture review. Nothing here is implemented.** Version 1 of remote approval stays as it is
until a version 2 is reviewed and built. This page lists what the approval path signs and hashes today, says which
guidance applies, proposes a version 2, and ends with the [choices that are still open](#open-choices).

How approval works today is in [sudo-approver.md](sudo-approver.md).

## Summary

- **Version 1 signs with ECDSA on P-256 with SHA-256. That is classical, not post-quantum**, and P-256 isn't in either
  profile below. A longer hash alone would not change that.
- **Proposed for version 2:** pure ML-DSA-87 signatures, and SHA-384 for every digest that this application defines.
- **ECDSA P-384 with SHA-384 only as a documented exception** for devices that can't do ML-DSA-87. It is classical too.
- **No negotiation.** Root chooses the version on the machine that is approved, every device is enrolled again with a new
  key, and nothing falls back to version 1 by itself.
- **The biggest obstacles are outside the signature code:** Flow's gate refuses a SHA-384 reference, and
  Android's Keystore has ML-DSA only from API level 37.

## Guidance, and what it does not say

Source: NSA Cybersecurity Advisory PP-26-4956, *Immediate Actions to Push Toward Post-Quantum*, version 1.0, December 2026
(PDF with SHA-256 `5a77407358a0a585ac3821895e3aeba12503cc3f55a0ee152f4c0d1ebbce786a`).

| Where | Signatures | Hashes |
|---|---|---|
| Page 6, Table I: CNSA 2.0 | ML-DSA-87 (FIPS 204) | SHA-384 or SHA-512 |
| Page 7, Table II: CNSA 1.0, classical | ECDSA on P-384, or RSA with at least 3072 bits | SHA-384 |

| Kind | Statement |
|---|---|
| Applicable as guidance | The tables are profiles for US national security systems. WorkFort uses them to choose algorithms. |
| Applicable as guidance | Page 1 asks for an inventory and names elliptic curves other than P-384 and P-521 as something to look for. P-256 in version 1 is such a finding. |
| Transitional choice | Page 4 says that an interim solution *may* be CNSA 1.0, for systems that can't be upgraded yet. P-384 would be that, not the goal. |
| Our choice | SHA-384 rather than SHA-512: it is the one hash that is in both tables. |
| Not verified | Whether any WorkFort installation has to follow CNSA at all, or by when. |
| Not verified | Whether a validated cryptographic module is needed, and whether the libraries below would count as one. |

**Using these algorithms is not compliance, and nothing in WorkFort may say so.** The name of a hash doesn't tell which
profile something follows either: SHA-384 is in both tables, and also in use where neither applies.

Two other things don't cover these signatures:

- **Hybrid post-quantum TLS** protects a connection's key exchange. It doesn't sign an approval.
- **The exception for hardware keys.** FIDO2 on current YubiKeys has no P-384 or ML-DSA, so
  [hardware-key approvals](hardware-key.md) stay on P-256 for now. The keys here are made by software or by Android's
  Keystore, so that reason doesn't apply to them.

## Inventory of version 1

### Signatures

There is one signature algorithm, `ecdsa-p256-sha256`: ASN.1 DER signatures over the exact statement bytes. ECDSA hashes
them with SHA-256 itself.

| What is signed | Signed by | Verified by |
|---|---|---|
| `RemoteApprovalStatement`: approve or deny one request | A desktop's root service (`Service::sign`), or a phone (`SudoDeviceKey.sign`) | The root service of the machine that asked (`Service::check_answer`) |
| `RemoteJobDisableStatement`: switch one fixed job off | The same (`Service::sign_job_off`, `FixedJobs.statement`) | The same (`Service::check_job_off`) |

The desktop app never signs. It passes the request's bytes to its root service, checks that the statement that comes back
is about that request, and sends it on. Requests themselves are **not signed**: an approver relies on Flow's access rules
for where a request came from. The signature protects the machine from a wrong answer, not the approver from a made-up
request.

### Keys

| Key | Where | Protection |
|---|---|---|
| One for each admin of a desktop | `<state_dir>/device-keys/<uid>.json` (PKCS#8) | A file that only root can read. Made in software. |
| One for each phone | Android Keystore, `workfort_sudo_approval_key`, P-256, SHA-256 only | Can't be exported. StrongBox if there is one, else the phone's secure environment, else software (the app says so). |
| Enrolled public keys | `<state_dir>/devices.json` on each machine that can be approved | Only root can change it. `device add` compares the fingerprint by eye. |

A public key is a SubjectPublicKeyInfo (SPKI) in DER, in exactly one accepted form. **Its key ID, which is also the
fingerprint that people compare, is the SHA-256 of those bytes.** The verifier uses the algorithm that is stored with the
key and refuses an answer that names another one.

### Digests

All are SHA-256. "Wire" means that other programs or versions depend on it.

| Digest | Over | Used for | Reach |
|---|---|---|---|
| `request_sha256` | The exact bytes of `RemoteApprovalRequest` | Binds the answer to the request. Also the gate's `ref`, a field of the Flow item, the attachment's file name and the ID in the app's list | Wire, disk |
| `key_id` | The SPKI | Names a key; fingerprint | Wire, disk, people |
| `executable_sha256` | The program | It is still the same when it runs | Disk |
| `script_sha256`, `details_sha256` | The stored script; the preview | The stored copy is unchanged | Disk, audit log |
| `fingerprint` of a request | Program, arguments, script hash, agent | Finds an identical open request. Not a security check | Disk |
| `job_sha256`, and `version` of a job | The job file; its hash, inode and change time | The job is unchanged; a new version gets a new nonce | Disk |
| `pins`, `folders` | Files, and whole folders, that a job uses | Nothing changed between preview and run | Disk |
| `plan_sha256` | The saved plan | The approved plan is the one that runs. **Also shown in the preview, so it is in the signed request** | Disk, text in the request |
| `fixed_job_off_seen` | The text of the last Off | Shows that an Off was dealt with. The web interface computes it too | Wire |
| `subject_digest` | Flow's own description of the gate | Flow refuses an approval for another visit. The root service doesn't rely on it | Flow's |

The hashes of the program, files and folders aren't in the signed request. The approver signs for paths, arguments and the
script's text; the service then checks its own hashes. They can therefore change without a change of the wire format.
Random values (request IDs, job nonces) aren't digests and stay.

Digests that belong to others are out of scope: image digests in job inputs, commit IDs, and Flow's `subject_digest`.

### Who reads and writes it

| Part | Role in version 1 |
|---|---|
| `remote_approval.proto`, `remote_job.proto`, `sudo_approval.proto` (Proto) | The messages, the meaning of `algorithm` and `key_id`, and samples for every language |
| `crates/sudo-approver` | Makes requests, signs for desktops, verifies, keeps everything on disk |
| The Go port of that service (in review) | The same bytes and the same files, tested against the Rust service |
| `src-tauri/src/sudo_approval`, `go/scope/internal/sudoapproval` | The desktop clients |
| `RemoteApproval.kt`, `FixedJobs.kt`, `SudoDeviceKey.kt`, `FlowApprovals.kt` | The Android client |
| `web/shell/src/sudo` | Shows requests, jobs and the device's key |
| Flow | Carries the request as an attachment and the signature as it is. **It never verifies a signature.** |

## What limits a new version

Read from the code as it is now. These decide the order of the rollout.

1. **Flow refuses SHA-384 references.** A gate's `ref` must be 40 or 64 hex digits, or `sha256:` and 64. A SHA-384 has 96.
   The item can't enter the gate, so nobody sees the request. Flow must accept it first.
2. **The gate names one field**, `{{field.request_sha256}}`, for all items of a machine. Flow reads it only when an item
   enters the gate, and freezes the result for that visit. See [open visits](#open-visits-when-the-workflow-changes).
3. **Old clients refuse version 2, but don't say why.** They take only a `ref` of 64 hex digits, and check that before they
   download the request. So they list it as one that can't be shown, because "its gate doesn't name a request". They never
   get to the check that would say that a newer version is needed. An old root service is another case: if it is given
   the bytes of a version 2 request to sign, it does read the version, and refuses with `unsupported_version`.
4. **`devices.json` must keep its form.** The reader refuses unknown fields, and one such entry makes the whole list
   unreadable. An entry with an unknown algorithm counts as damaged: an answer by that device is then neither accepted
   nor refused, and is tried again and again.
5. **`device-keys/<uid>.json` must keep its form.** With another algorithm in it, an old service can't sign for that admin.
6. **The config refuses unknown settings**, so an old service doesn't start with a new one in the file.
7. **Clients keep one device key.** A second `device_key` message would replace the first one. Messages of an unknown type
   are ignored.
8. **Sizes are fine for the transport, but not for people.**

   | | P-256 now | P-384 | ML-DSA-87 |
   |---|---|---|---|
   | Signature | about 72 bytes | about 104 bytes | 4627 bytes |
   | SPKI public key | 91 bytes | 120 bytes | 2614 bytes |
   | The same in Base64 | 124 characters | 160 characters | 3488 characters |

   Flow takes signatures up to 16 KiB and statements up to 64 KiB, and a line to the root service can be 12 MiB. But
   nobody should have to paste 3488 characters into a `sudo` command.

### Implementations

Only maintained, standard ones; no cryptography of our own. Checked on 2026-12-28 in the documentation and, for
`aws-lc-rs`, the source of the release. **None of it has been built or run for this proposal.**

| Where | P-384 | ML-DSA-87 |
|---|---|---|
| Rust | `ring` 0.17, already used | Not in `ring` 0.17. `aws-lc-rs` 1.20.0 has it in its stable interface, except for context strings. |
| Go | Standard library | [`crypto/mldsa`](https://pkg.go.dev/crypto/mldsa) and `crypto/x509` [from Go 1.27](https://go.dev/doc/go1.27). This repository is on 1.26. |
| Android | Keystore; [StrongBox lists only P-256](https://developer.android.com/privacy-and-security/keystore) | [Keystore from API level 37](https://developer.android.com/reference/android/security/keystore/KeyProperties#KEY_ALGORITHM_ML_DSA_87). The app supports level 24 and is compiled against 36. Which phones do it in secure hardware is not verified. |

So on phones with StrongBox, either new algorithm would probably mean leaving it. That is a real loss against someone
who has the phone, and has to be weighed against the gain.

## Proposed version 2

### Algorithms

| Name | Use | Input |
|---|---|---|
| `ml-dsa-87` | The default, and the only one unless root allows another | The exact statement bytes, pure ML-DSA, empty context |
| `ecdsa-p384-sha384` | Only as a documented exception for one device | The exact statement bytes; ECDSA hashes them with SHA-384 as its standard says |

- **The statement is never hashed before ML-DSA signs it.** ML-DSA takes the message itself. Signing a SHA-384 of it, or
  using HashML-DSA, would be another scheme that standard verifiers refuse.
- **The context string stays empty.** Not every library has a stable interface for it. The `purpose` in the statement
  already keeps signatures for different things apart.
- Public keys are SPKI in DER. For ML-DSA-87 that is as in [RFC 9881](https://www.rfc-editor.org/rfc/rfc9881), where
  algorithm parameters must be absent. For ECDSA they must be there and name the curve, P-384
  ([RFC 5480](https://www.rfc-editor.org/rfc/rfc5480)). As now, exactly one form is accepted. The verifier must check that
  itself, because `aws-lc-rs` also takes bare keys. Private keys on a desktop are PKCS#8 with the seed.
- A key ID is the lowercase hex SHA-384 of the SPKI. Its 96 digits are shown in full, in groups of four.

### Messages

New messages rather than new meanings for old fields:

```proto
// Names and numbers are for the review.
message RemoteApprovalStatementV2 {
  int32 version = 1;          // 2
  string purpose = 2;         // "workfort-remote-approval"
  string machine_id = 3;
  string request_id = 4;
  string request_sha384 = 5;  // of the exact request bytes
  string decision = 6;        // "approve" or "deny"
  string algorithm = 7;       // of the key that signs
  string key_id = 8;          // SHA-384 of its SPKI
}
```

- The request has the fields of version 1 with `version` 2. `RemoteJobDisableStatementV2` gets `version` 2, `algorithm`
  and `key_id` in the same way, and keeps `nonce`.
- **`algorithm` and `key_id` are inside what is signed.** The verifier compares them with the enrolled key. The copies next
  to the signature only help to find the key.
- The rule of version 1 stays: **whoever makes a message writes its bytes once, and everybody else stores, hashes, signs
  and verifies exactly those bytes.** Nobody parses and writes them again.
- The Flow item gets one neutral field, `request_digest`, which the gate names for both versions. `request_sha256`
  stays on items of version 1. The gate's kind stays too, so that old clients at least list the request as one that
  they can't show. Their text doesn't mention a newer version, and can't be changed any more. Clients from step 2 of
  the rollout on know a `ref` of 96 digits.
- A new message, `device_key_v2`, tells the desktop app about the second key. Old apps ignore it. `sign` stays: the
  version in the request's bytes decides which key and statement are used. **`sign_job_off` has no such bytes and needs
  an explicit version.**

### How the machine decides

A root-owned setting in `[remote]`, for example `approval_version`, says which version new requests get. What it means
when it is absent depends on [whether version 2 was ever activated](#activation-is-remembered). **One request has
exactly one version, fixed when it is made and stored with it.** It is never offered in both, because an attacker
would then choose the weaker one.

An answer of version 2 counts only if all of this is true, in this order:

1. The request is open, and its stored version is 2.
2. The key is on the list for version 2, and its owner is an admin now.
3. The key's stored algorithm is allowed on this machine, and is the one named next to the signature.
4. The signature is valid over the exact statement bytes.
5. In the statement, the version, purpose, machine, request, `request_sha384`, `algorithm` and `key_id` are the expected
   ones, and the decision is the one that Flow reports.
6. Everything that version 1 checks after that.

**Requests of version 1 are checked exactly as today**, with version 1 keys only. Neither kind of key counts for the other
version. Flow, a client and a request can't change the version, and an error never leads to version 1.
**Version 1 verification stays until the last open request of version 1 has ended**, also after version 2 is activated.

An Off for a job has no request with a version. Its nonce is therefore issued for the version that is set, and changing
the setting makes a new nonce for every job. An Off of the other version then no longer counts, also not a saved one.

**Replay and expiry stay as they are:** random IDs used once, approval stored before anything runs, a job nonce that is
replaced in the same step, and `expires_at` enforced by the service's own clock. A valid signature is not a time stamp: an
old one stays valid but finds no open request.

**The limit of three stays as it is too.** It counts only answers that were checked and found invalid while the request was
open. As now, an item that somebody closes in Flow counts as one, and the same answer is never counted twice. These
don't count:

- An answer that can't be checked at the moment: the setting and the state file below don't agree, the device list is
  damaged or can't be read, or the disk fails. The request stays open, and the service tries again. (A device list that
  isn't there is an empty one, as now: then the device isn't on it, and that does count.)
- An answer to a request that has expired or ended, so also a replayed one. There is nothing open to count for.
- An Off for a job. It is refused and logged, but has no limit.

### Activation is remembered

"Absent means version 1" is right for a machine that never had version 2, and a silent downgrade for one that has. So the
service has to know which it is. Root activates version 2 with a command, which writes **a state file that only root can
change**, for example `<state_dir>/approval-policy.json`. It is written atomically, and holds the version in force and, for
each change, who made it, when and why. The setting and the state must agree:

| State file | Setting | Result |
|---|---|---|
| None, and no trace of version 2 | Absent or `1` | Version 1. **This is every installation of today; it needs no change** |
| None, and no trace of version 2 | `2` | Closed: version 2 must be activated with the command |
| None, but a trace of version 2 | Any | Closed: the state was lost |
| Prepared: version 2 keys may be enrolled, version 1 is in force | Absent or `1` | Version 1 |
| Prepared | `2` | Closed: not activated yet |
| Version 2 in force | `2` | Version 2 |
| Version 2 in force | Absent or `1` | **Closed: a missing setting is not a way back** |
| Rolled back to version 1 by the command | Absent or `1` | Version 1 |
| Rolled back to version 1 by the command | `2` | Closed until it is activated again |
| Damaged, unreadable, of an unknown form, or others can change it | Any | Closed |
| Any | Unknown, misspelled or of the wrong type | The service doesn't start, as with any config error today |

- **Closed** means that remote approval stops in both versions. No request is filed, and no answer or Off is judged or
  counted. Open requests stay open and still expire. The reason is in the audit log. Approval at the machine itself, where
  it is allowed, still works, so an admin can repair it there. Otherwise that needs another way in as root.
- **A trace** is `devices-v2.json` or a stored request of version 2. The state "prepared" is therefore written before
  the first of them. A version 2 key for signing is no trace: it is for approving other machines.
- **The service never writes a missing state again by itself**, and never guesses one. Root does it with the command, which
  is logged.
- The limit of this: root can replace the config and the whole state folder with an old copy. The service can't tell that
  from an old installation. If the state folder is just lost, `devices.json` is lost with it, and no device counts.

### On disk

| Version 1, unchanged | Version 2, new |
|---|---|
| `devices.json` | `devices-v2.json` |
| `device-keys/<uid>.json` | `device-keys-v2/<uid>.json` |
| | `approval-policy.json`: [the version in force](#activation-is-remembered) |
| `request.json` with `*_sha256` | The same file with a format version and `*_sha384`, **without the required version 1 fields** |

An old service can't read a version 2 record, skips it and never runs it. While it is installed, the output of such
requests can't be read with `--output` either. **Don't write both digests**: an old service
would then take a version 2 request for one of its own and accept a version 1 signature for it.

New records use SHA-384 for the program, script, preview, plan, files, folders and job file. A record that exists keeps
its SHA-256 and is checked with it until it ends. The hash of folders keeps its rule of putting each part's length first,
with SHA-384 inside and outside. The job's `version` contains its hash, so every job gets a new nonce once at the upgrade.
That is harmless: a job that was off stays off, and an Off that was signed before must be signed again.

`fixed_job_off_seen` is only a mark for the display. It can stay SHA-256 or move together with the clients that compute it.

### Enrollment

1. The new version makes a second key next to the first one. **The old key is never replaced or converted, and signs
   nothing about the new one**: whoever can forge P-256 could otherwise enroll a key of their own.
2. An admin of the machine adds it with their own `sudo`, and compares the whole fingerprint with the one on the device.
   `device add` should read long keys from a file or standard input, and name the algorithm before the question.
3. `device list` shows version and algorithm. Removing a device offers to remove both of its keys.
4. On a phone that can't make an ML-DSA-87 key in its Keystore, the app says so. It doesn't make another kind unasked.

## Rollout and rollback

| Step | What | Going back |
|---|---|---|
| 0 | Review this page and settle the open choices | |
| 1 | Proto: the new messages, with samples for every language. Flow: accept 96 hex digits as a `ref` | Nothing uses them yet |
| 2 | Services and clients that know version 2. The setting stays absent or `1`. Services write `request_digest` on new items and add it to all open ones | **Remove `approval_version` from the config, even if it is `1`.** Then install the old version |
| 3 | The machine's workflow names `request_digest`. Only after step 2 on that machine, and when every open item has the field | The old workflow first, then as in step 2 |
| 4 | Enroll the new keys. The state file says "prepared" from here on | Remove them. For an old service, also as in steps 3 and 2 |
| 5 | Activate version 2 with the command, machine by machine, starting with one that has another way in. **Flow must have step 1 by now** | See below |
| 6 | When no request of version 1 is open: remove its keys from the list | Enroll again, by hand |
| 7 | A later release drops version 1, for machines that have done step 6 | |

**P-256 protects nothing less until step 6.** As long as a version 1 key is enrolled and the setting can be 1, the machine
is as strong as version 1.

### Open visits when the workflow changes

**Nothing has to be drained before step 3.** Flow fills in the gate's subject when an item enters the gate, and stores it
for that visit. Neither the added field nor the new workflow changes a visit that is open:

- **An item that stays at the gate keeps its version 1 `ref`, its `subject_digest` and the approvals it has.** It ends under
  them, checked as version 1.
- **An item that enters the gate again**, for example after an answer that didn't count, gets a new subject from
  `request_digest`. For a request of version 1 that is the same SHA-256 as before, so Flow accepts it even without
  step 1. It is a new visit, so approvals of the earlier one don't count for it.

This holds under these conditions:

1. **Add the field first, then switch the workflow.** That goes for every open item, also one that was just answered: it
   may go back to the gate. Without the field it can't, and its request waits unseen until it expires or is withdrawn.
2. **Change only the `ref` in the gate's subject.** The subject stays on, and `require_signature` stays as it is. Changing
   either could cost an open visit its approvals.
3. **Flow takes 96 digits (step 1) before any item of version 2 enters or re-enters a gate.**
4. **Version 1 verification and its keys stay until those visits have ended** (step 6). Requests without an expiry can stay
   open for as long as nobody answers; then answer or withdraw them.

### Going back from version 2

**Going back from step 5** is a decision of root on that machine, is logged, and never happens by itself:

1. Go back to version 1 with the command, with the new service still installed. It asks for a reason, notes the change in
   the state file and the audit log, and the setting is removed or set to `1` with it. **Editing or losing the setting alone
   closes remote approval instead.** New requests are of version 1. Open ones of version 2 keep it: let them end or
   withdraw them.
2. Only then, if needed, restore the old workflow, **remove the setting from the config, also if it is `1`** (the old
   service doesn't start with it), and install the old service.

An old service doesn't know the state file, and uses version 1 whatever it says. Only its refusal to start with
`approval_version = 2` in the config stands in the way of installing one by mistake. When a newer service is installed
again, it reads the state: after a rollback with the command it goes on with version 1, otherwise it is closed.

If the old service is installed too early, it skips open version 2 requests and withdraws their items in Flow. Nothing
runs. But the records stay on disk, and a newer service would file them again later. That is why they must end first.

## Tests

The version 1 cases run with the Rust and the Go service. The version 2 cases run with each service that gets version 2,
which [choice 7](#open-choices) decides. If that is only Go, Rust has no version 2 tests and takes part as the old service.
Both desktop clients and Android are tested where they take part.

### Same bytes everywhere

- Fixed samples in Proto: request, statements, SPKI, key ID and signature for each algorithm. Each implementation of
  an algorithm verifies the signatures of all others. ML-DSA signatures may be randomized, so tests verify them and
  never compare them with a signature made again.
- The official FIPS 204 test vectors for ML-DSA-87 in the CI of each library version that is used.
- A statement with other spacing or order of fields, signed as such, is valid. The same one written again after signing is
  not.
- **All version 1 samples and tests stay unchanged and pass.**

### Mixed versions

| Service | Request | Client or device | Expected |
|---|---|---|---|
| Old | 1 | New | Works as today, signed with the version 1 key |
| New, set to 1 | 1 | Old | Works as today |
| New, set to 2 | 2 | Old client, desktop or Android | Listed as one that can't be shown: "its gate doesn't name a request". Not downloaded, no signature, nothing runs. **The text doesn't mention a newer version** |
| New, set to 2 | 2 | Old root service, given the request's bytes to sign directly or by a new app | `unsupported_version`, no signature, the request stays open |
| New, set to 2 | 2 | New, but not enrolled for 2 | Refused and counted, also if its version 1 key is enrolled |
| New, just set to 2 | 1, still open | Old or new | Works as version 1 until it ends |
| New, set back to 1 | 2, still open | New | Works as version 2 until it ends |
| Old, after a rollback | 2, on disk | Any | Skipped, never runs, item withdrawn |
| New | 2 | Flow without step 1 | Can't enter the gate. Not shown to anyone, nothing runs, the error is logged |

### Open visits

With requests of version 1 that are open while steps 2 to 5 happen:

| Case | Expected |
|---|---|
| At the gate the whole time: field added, workflow switched, version 2 activated, then answered | The same `ref`, `subject_digest` and earlier approvals throughout. The version 1 answer counts and the command runs once |
| The same, with an approval given before the switch and read by the service after it | It counts |
| An answer that doesn't count, before or after the switch, and then the item goes back to the gate | A new visit with the same SHA-256 as `ref`. An approval of the earlier visit doesn't count; a new version 1 answer does. The number of invalid answers is kept |
| Entering the gate again after the switch, without `request_digest` | Refused by Flow, nothing runs, the error is logged. After the field is added, it works |
| The same with a `request_digest` that isn't the digest of the request | Clients can't show it, and an answer with it doesn't count |
| An answer by a version 2 key for an open request of version 1 | Refused and counted |
| Version 2 enters or re-enters a gate, with Flow before and after step 1 | Refused by Flow before, works after |
| The old workflow restored while version 1 is at the gate, and on re-entry | As in the first and third case, from `request_sha256` |

### The version in force

Each case also after a restart of the service. "Closed" is as [above](#activation-is-remembered).

| Case | Expected |
|---|---|
| Untouched version 1 installation: no setting, no state file | Version 1, as today |
| **Version 2 activated, then the setting is lost, and the service restarts** | Closed. No version 1 request is filed, no version 1 answer counts |
| Version 2 activated, then the setting is changed to `1` by hand | Closed |
| Version 2 activated, then the state file is lost, with the setting at `2` | Closed |
| Version 2 activated, then both are lost, with `devices-v2.json` or a version 2 request still there | Closed |
| The state file is damaged, empty, of an unknown form, or others can change it | Closed |
| The setting is `2` without activation | Closed |
| The setting is unknown, misspelled or of the wrong type | The service doesn't start |
| A valid answer arrives while closed, and the policy is then repaired | Not counted as invalid; it counts after the repair if the request is still open |
| Stopped in the middle of activation or rollback | The old version, the new one, or closed. Never version 1 after a completed activation |
| Rollback with the command | Version 1, with who, when and why in the state file and the audit log |
| Old service with `approval_version` in the config, `1` or `2` | It doesn't start. Without the setting it does |
| Old service after a rollback, then the new one again | Version 1. Without the rollback command: closed |

### Must be refused

**Counted** says whether the refusal is one of the three that end a request. It applies while the request is open.

| Group | Cases | Counted |
|---|---|---|
| Downgrade | Version 1 statement or key for a version 2 request, and the other way round; `algorithm` changed next to the signature or inside; P-384 where root hasn't allowed it; ML-DSA-44 or ML-DSA-65 | Yes |
| Wrong scheme | HashML-DSA; ML-DSA over the SHA-384 of the statement; a context that isn't empty; P-384 with SHA-256; P-256 with SHA-384 | Yes |
| Signature | None, empty, cut off, one byte longer, one bit changed; by another enrolled device; key ID that is a SHA-256 or isn't on the list | Yes |
| Digest | SHA-256 or uppercase hex in `request_sha384`; a SHA-384 cut to 64 digits; the digest of a request with one byte changed | Yes |
| Meaning | Another machine, request, purpose or version; a decision that is empty, unknown or differs from Flow's; an Off used as an approval | Yes |
| Keys, at enrollment | Bare key; SPKI with extra bytes or a wrong length; P-256 key. **ML-DSA-87:** any algorithm parameters, also NULL. **P-384:** parameters that are missing, spell out the curve, or name another one | No answer is involved |
| Keys, in the list | The same in `devices-v2.json`; key ID that doesn't match its key; unknown algorithm | No: can't be checked |
| Disk | List, key file or state file that others can change or that can't be read; the disk is full when the answer is stored | No: can't be checked |
| Records | Record with both digests; record without a version but with version 2 fields | No: skipped, never runs |
| Changed since the request | Program, script, plan or folder | No: the approval counts, but the request ends without running |
| Replay | The same answer twice; an answer after the end, after a restart, and after a rollback and upgrade | No: judged already, or nothing is open |
| Expiry | A valid answer after `expires_at`, also when Flow delivers it late | No: it has ended |
| Off for a job | An old nonce; one saved before the setting changed; the other version; an approval used as an Off | No: refused each time, and the job stays on |

Every answer that is checked and refused, and every refused Off, must leave a line in the audit log. Three different counted
answers must end the request, and two must not. Any number of refusals that aren't counted must not end it. An answer to a
request that isn't open must change nothing.

## Open choices

For the architecture review, before any of this is built.

| # | Question | Recommendation |
|---|---|---|
| 1 | Is CNSA 2.0 a goal that we choose or a requirement that someone has, and by when? | Treat it as a goal, and claim nothing, until someone names a requirement |
| 2 | What about phones without ML-DSA-87 in the Keystore? Wait on version 1, P-384 in the Keystore, or ML-DSA in software with the key encrypted by the Keystore | Leave them on version 1 at first, and use a desktop for machines on version 2. Software keys give up what the Keystore is for |
| 3 | Is P-384 allowed at all? | Leave it out of the first release. If it is needed: for each device, allowed by root, with a reason and an end date |
| 4 | Does a phone on ML-DSA need secure hardware, given that StrongBox may not do it? | Show where the key is, as today, and let the admin decide at enrollment |
| 5 | ML-DSA-87 alone, or together with a classical signature in case one of them breaks? | Alone: simpler, and in Table I. Two signatures would protect against a flaw in a young implementation, so the review should decide it knowingly |
| 6 | Is a validated module required for the root service? | Not known. It decides between library builds, so settle it before choosing one |
| 7 | `aws-lc-rs` in the root service (C code and a bigger build), or only the Go service? | If the Go service replaces the Rust one first, build version 2 only there and keep Rust on version 1 |
| 8 | When does version 1 end? | A date for each machine. Without one, step 6 never comes |
| 9 | Flow's own `subject_digest` is SHA-256 | A separate decision for Flow. The root service doesn't rely on it |
| 10 | Should requests be signed by the machine, so that approvers know where they came from? | Not part of this move. Decide it separately, but before the new messages are final |
