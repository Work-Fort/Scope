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
2. **The gate names one field**, `{{field.request_sha256}}`, for all items of a machine.
3. **Old clients refuse version 2 safely.** They list such a request as one that can't be shown and can't be answered.
   An old root service refuses to sign for it (`unsupported_version`).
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

So on phones with StrongBox, either new algorithm would probably mean leaving it. That is a real loss against someone who has the
phone, and has to be weighed against the gain.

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
- Public keys are SPKI in DER: for ML-DSA-87 as in [RFC 9881](https://www.rfc-editor.org/rfc/rfc9881), without algorithm
  parameters. As now, exactly one form is accepted. The verifier must check that itself, because `aws-lc-rs` also takes
  bare keys. Private keys on a desktop are PKCS#8 with the seed.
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
- The Flow item gets one neutral field, `request_digest`, which the gate names for both versions. `request_sha256` stays on
  items of version 1. The gate's kind stays too, so that old clients show that something waits for a newer version.
- A new message, `device_key_v2`, tells the desktop app about the second key. Old apps ignore it. `sign` stays: the
  version in the request's bytes decides which key and statement are used. **`sign_job_off` has no such bytes and needs
  an explicit version.**

### How the machine decides

A root-owned setting in `[remote]`, for example `approval_version`, says which version new requests get. It is `1` if
absent. **One request has exactly one version, fixed when it is made and stored with it.** It is never offered in both,
because an attacker would then choose the weaker one.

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

An Off for a job has no request with a version. Its nonce is therefore issued for the version that is set, and changing
the setting makes a new nonce for every job. An Off of the other version then no longer counts, also not a saved one.

**Replay and expiry stay as they are:** random IDs used once, approval stored before anything runs, a job nonce that is
replaced in the same step, `expires_at` enforced by the service's own clock, and three answers that don't count end a
request. A valid signature is not a time stamp: an old one stays valid but finds no open request.

### On disk

| Version 1, unchanged | Version 2, new |
|---|---|
| `devices.json` | `devices-v2.json` |
| `device-keys/<uid>.json` | `device-keys-v2/<uid>.json` |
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
| 2 | Services and clients that know version 2. The setting stays at 1. Services write `request_digest`, also on open items | Install the old version |
| 3 | The machine's workflow names `request_digest`. Only after step 2 on that machine | The old workflow first, then the old service |
| 4 | Enroll the new keys | Remove them |
| 5 | Set version 2, machine by machine, starting with one that has another way in | See below |
| 6 | When no request of version 1 is open: remove its keys from the list | Enroll again, by hand |
| 7 | A later release drops version 1 | |

**P-256 protects nothing less until step 6.** As long as a version 1 key is enrolled and the setting can be 1, the machine
is as strong as version 1.

**Going back from step 5** is a decision of root on that machine, is logged, and never happens by itself:

1. Set version 1 again with the new service still installed. New requests are of version 1. Open ones of version 2 keep it:
   let them end or withdraw them.
2. Only then, if needed, restore the old workflow, **remove the new setting from the config** (the old service doesn't
   start with it), and install the old service.

If the old service is installed too early, it skips open version 2 requests and withdraws their items in Flow. Nothing
runs. But the records stay on disk, and a newer service would file them again later. That is why they must end first.

## Tests

Every case runs with the Rust and the Go service, and with both desktop clients and Android where they take part.

### Same bytes everywhere

- Fixed samples in Proto: request, statements, SPKI, key ID and signature for each algorithm. Each language verifies the
  signatures of all others. ML-DSA signatures may be randomized, so tests verify them and never compare them with a
  signature made again.
- The official FIPS 204 test vectors for ML-DSA-87 in the CI of each library version that is used.
- A statement with other spacing or order of fields, signed as such, is valid. The same one written again after signing is
  not.
- **All version 1 samples and tests stay unchanged and pass.**

### Mixed versions

| Service | Request | Client or device | Expected |
|---|---|---|---|
| Old | 1 | New | Works as today, signed with the version 1 key |
| New, set to 1 | 1 | Old | Works as today |
| New, set to 2 | 2 | Old | Shown as needing a newer version. No signature, nothing runs |
| New, set to 2 | 2 | New app, old root service on that desktop | `unsupported_version`, the request stays open |
| New, set to 2 | 2 | New, but not enrolled for 2 | Refused and counted, also if its version 1 key is enrolled |
| New, just set to 2 | 1, still open | Old or new | Works as version 1 until it ends |
| New, set back to 1 | 2, still open | New | Works as version 2 until it ends |
| Old, after a rollback | 2, on disk | Any | Skipped, never runs, item withdrawn |
| Any | 2 | Flow without step 1 | Not shown to anyone, nothing runs, the error is logged |

### Must be refused

| Group | Cases |
|---|---|
| Downgrade | Version 1 statement or key for a version 2 request, and the other way round; `algorithm` changed next to the signature or inside; P-384 where root hasn't allowed it; ML-DSA-44 or ML-DSA-65; the setting absent, unknown or misspelled |
| Wrong scheme | HashML-DSA; ML-DSA over the SHA-384 of the statement; a context that isn't empty; P-384 with SHA-256; P-256 with SHA-384 |
| Keys | Bare key; SPKI with parameters, extra bytes or a wrong length; P-256 key in `devices-v2.json`; key ID that is a SHA-256 or doesn't match; unknown algorithm in the list |
| Signature | Empty, cut off, one byte longer, one bit changed; by another enrolled device |
| Digest | SHA-256 or uppercase hex in `request_sha384`; a SHA-384 cut to 64 digits; one byte of the request changed |
| Meaning | Another machine, request, purpose or version; a decision that is empty, unknown or differs from Flow's; an approval used as an Off and the reverse |
| Replay | The same answer twice; after the end, after a restart and after a rollback and upgrade; an Off with an old nonce, or saved before the setting changed |
| Expiry | A valid answer after `expires_at`, also when Flow delivers it late |
| Disk | Record with both digests; record without a version but with version 2 fields; program, script, plan or folder changed after the request; list or key file that others can change |

Each refusal must leave a line in the audit log, and three must still end the request.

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
