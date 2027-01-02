# Hardware keys in the WorkFort application

Approving, signing a CA certificate, and unlocking a secret with a YubiKey, without leaving the app. **Only the renewal of
CA certificates is connected to a service**, on desktop, and only for a fort that says how, or whose pins were imported
([below](#renewing-ca-certificates)). No service hands out any other request, so the app refuses those (`NotConnected` in
`go/scope/internal/hardwarekey`). **GAP:** the Android app still refuses all of them (`go/scope/internal/native/hardwarekey.go`).

| Part | What it does |
|---|---|
| `go/scope/internal/hardwarekey/` | All rules and protocols. `device` reaches the keys; `screen` has the screens for Linux (GTK), macOS (AppKit) and Windows (Win32). |
| `HardwareKeyActivity.kt`, `HardwareKeyLinks.kt` | The Android screen, and moving bytes over NFC and USB. |

## Rules

- **Web content passes in a request ID and reads one word of status.** There is no call for bytes, URLs, slots or APDUs.
  The app fetches the request itself, checks it, and shows it on a native screen, where the PIN is typed too.
- **Consent is for exactly what was shown.** The request is fetched again before the key is used; any change or expiry
  stops it.
- **Nothing is retried.** A PIN is sent once, and only to the enrolled key: any other key is recognized first. For FIDO2
  on Windows, Windows asks for the PIN, and decides itself about another try.
- **A key has two PINs, so the screen and the errors always say which one:** "PIV PIN" or "FIDO2 PIN". A wrong one uses up
  a try.
- **The key is never asked twice for one request.** A note is on disk before it is asked. If the answer gets lost, the
  request stays "outcome unknown" until its service says what became of it. After that, only a new request helps.
- **The three operations don't replace each other**, and none falls back to a browser.
- **No PIN, key, or decrypted data** in logs, on disk, in errors or in web content. Kotlin buffers are
  overwritten after use. Copies that the systems make (the text fields of GTK, AppKit, Windows and Android, Android's NFC
  and USB stack) are beyond the app's control.

### Approving (FIDO2)

The proof is a signature over a fresh challenge and the digest of the request, with PIN and touch. It needs **a
credential of its own**, enrolled for the RP ID `workfort-native-approval:v1`. That isn't a domain name and the signed
data isn't WebAuthn's, so it can't pass as a website's login, and passkeys such as Pocket ID's can't be used here. PRF
(`hmac-secret`) output is no proof and isn't requested.

The credential, the signed data and the verifier's check are the same on every system. Only the way to the key differs:

- **Linux, macOS, Android:** the app speaks CTAP2 with the key and takes the PIN on its own screen.
- **Windows** gives only administrators access to FIDO keys, so the app asks `webauthn.dll`. The app's screen shows the
  request first; then Windows asks for PIN and touch in its own window. Only the enrolled credential on a USB key is
  allowed: no Windows Hello and no phone. Windows signs the hash of whatever bytes it gets, so it takes the same
  statement as CTAP2. Its answer passes the same check (signature, PIN and touch flags, counter) before it counts.
- **macOS' `ASAuthorization`** isn't used: it takes only RP IDs that are domain names tied to the app.

### Signing a CA certificate (PIV, P-384)

What is signed is the certificate's `TBSCertificate`, not the CSR. Before the key is used, the app compares every field
with a profile pinned in the app: issuer and its key, subject, public key, validity, path length, key usage, name limits,
key identifiers. An unknown extension is refused, also a non-critical one. A CSR must be for the approved subject
and prove possession of the approved key. The finished certificate is verified up to the pinned root before it is handed
over.

**The CSR may be empty**, but only if the profile pins both
`subject` and `subject_public_key` and the certificate has exactly those, byte for byte. Then the pins alone say whose key
it is, and nothing proves possession: whoever pins the key has to know that it is the right one. A CSR that isn't empty is
always checked in full, and a wrong one is refused also when an empty one would do.

### Renewing CA certificates

**Settings > Forts > Certificate renewal** (desktop) lists every fort whose renewal is known, with the end of its certificates and
"Renew CA certificates". Nobody has to import anything: the fort says how its certificates are renewed, and the app verifies it.
The renewal is for the chosen fort, whichever one is open. A page can also open that of the open fort with the request ID
`certificate-renewal`, and can say nothing else about it.

**What the fort says** is `certificate_renewal` in `GET /api/services` (`CertificateRenewalDescriptor` in Work-Fort/Proto). Native
code reads it with the user's sign-in, and doesn't follow a redirect. It never comes from `/api/discovery` or from a page.
Nobody signs in for the renewal, and nothing is sent to its server, before all of this holds (`VerifyRenewalDescriptor`):

- `fort` is the fort's own name for itself, or its host or address. `identity_issuer` is the one that signs the user in to the fort.
- `redirect_uri` is `http` on `127.0.0.1` or `localhost`. Without a port, the app takes a free one. `api` is on https, unless the
  fort itself is on http; then the log has a warning. The audience isn't the client, and neither `openid` nor `offline_access` is asked for.
- Every key's `issuer_cert_der` leads to one root that **this computer** trusts: the system's, the app's own, or the one that the fort's
  own connection was verified with. A root that only the fort names doesn't count.
- Each `current_cert_der` is signed by one of these keys. The new certificate gets its subject, key and name limits, at most its path
  length, and at most its duration or `max_validity_secs`, whichever is shorter. A current certificate with limits that the new one
  couldn't have (purposes, policies, unknown critical extensions) is refused.
- The connected YubiKey has the serial number and the key in the slot of one of them. This reads no certificate from the
  key, and needs no PIN and no touch.

Then a short native window shows the fort, its address, the renewal server and the YubiKey, and below them all fingerprints,
subjects, limits and dates. "Continue" saves them in `certificate-renewal-confirmed.json` (mode `0600`) in the app's configuration
folder. The next renewal doesn't ask, unless something has changed: then the window says what. A shorter duration or path
length is no change. If the fort can't be reached, what the user confirmed before counts; if it says something wrong, nothing does.

`Renewal` is the client of `workfort.issuer.v1` (`certificate_renewal.proto` in Work-Fort/Proto):

1. The user signs in with the browser for the issuer's API only (see below), and the app asks the issuer to **prepare** one
   certificate for each pinned profile. The idempotency key is on disk first, so a lost answer gives the same operation.
2. The app checks every entry against its own pins before it shows the first one.
   An empty `csr_der` counts in the entry's digest as an empty field, `0:\n`: the format stays
   `workfort.issuer.certificate-renewal-entry.v1`.
3. Each certificate has its own review, PIN and touch. **It is on disk before the next one is signed**, in the app's private
   folder, bound to the operation, its generation and the entry's digest. Before each one, the issuer is asked for the
   operation again: it has to be the same and still open.
4. All certificates are delivered together (**complete**). The window closes as soon as the issuer has them: the install, up to
   10 minutes, goes on without it, and the settings show it in place of the date. Every 15 seconds the app asks the issuer,
   as long as the sign-in lasts, and the fort. **If the fort has the new certificates, the install is done**, whatever the
   issuer says. Nobody is asked to sign in for that, so after a restart of the app only the fort is asked. If nobody has
   said after an hour that it is done, it counts as stopped. "Try again" then goes on without the key. It signs nothing twice.
5. The app keeps the end of the new certificates. The settings show that date or the one that the fort's certificates have, whichever is later.

| What went wrong | What the next opening does |
|---|---|
| The key was asked, and no certificate is on disk | Nothing: `outcome_unknown`, until the issuer has ended the operation. Then the user can start a new one |
| The app was closed after a signature | Asks the issuer, checks the pins and the saved certificates again, and goes on with the next entry |
| The answer to the delivery got lost | Reads the status. If nothing arrived, it sends the same certificates again |
| The upload of a certificate failed (`partial_install`) | Sends the same certificates again, then `retry-install`. The key isn't used |
| Nothing: all are uploaded, and the CAs pick them up within about 10 minutes (`installing`) | Reads the status, and sends nothing |

Status words for the page, besides those of every request: `pending` (unfinished), `installing` (the issuer has everything),
`partial_install`. Only `completed` means that the issuer has seen every certificate in use.

**The token** is an access token (`at+jwt`) with the issuer's API as its only audience. The app asks for it with `resource`
(RFC 8707) and without `openid`, because with `openid` the provider gives a token for the sign-in. The app refuses any other
token before it is sent, never sends the user's own sign-in there, and keeps the token in memory only.

**Imported pins** are `certificate-renewal.json` in the app's configuration folder: a list with one object for each fort. DER is
in base64. For a fort that is in it, it counts instead of what the fort says. With a mistake in it, none of it counts (the log says why).

"Import renewal pins" in the menu beside "Certificate renewal" opens the system's file dialog; the app
checks the chosen file as below. Then a native window, which no page can answer, says whether these pins are added or replace the ones in use, and shows every issuer with its fort, and the SHA-256
fingerprints of its hardware keys and of the keys that get a certificate. Only if the user agrees there does the app replace
`certificate-renewal.json` in one step (mode `0600`). Otherwise nothing changes, and a refusal says what is wrong with the file. The new
pins count at once, without a restart. While a hardware-key window is open, the import is refused. A file for a test issuer and
one for the real issuer are imported the same way. The page learns only the forts' addresses and names, the names of issuers, and dates.

| Field | What it is |
|---|---|
| `fort` | The fort's address, as the app has it |
| `api`, `issuer` | The root of the issuer's API, and the name of the certificate issuer |
| `identity_issuer`, `client_id`, `redirect_uri` | The provider, a public client there, and its `http://127.0.0.1:<port>/<path>` (or `localhost`, and the port may be left out) |
| `audience`, `scopes` | Of the token. `openid` and `offline_access` are refused |
| `profiles` | `name`, `issuers`, `root`, `subject`, `subject_public_key`, `max_validity_secs`, `path_len`, `name_constraints` (`null`: there must be none) |
| `keys` | `key_id`, `label`, `serial`, `slot` (a number: 131 is slot 83), `public_key` (SubjectPublicKeyInfo) |

### Unlocking a secret (PIV, P-256)

The key opens an `age` identity (`age-plugin-yubikey` format), that opens the document, and the one selected secret is
sealed to a pinned recipient. The identity never leaves the native code. `age` files with JSON are built in. SOPS is only
in the tests: its integration belongs to Infrastructure and plugs in as a `DocumentFormat`.

Every unlock needs its own confirmation of the request and its recipient on the native screen, and the PIN again.
The screen shows a long recipient shortened, with the SHA-256 fingerprint of all of it.

### Requirements for the key

YubiKey firmware 5.3 or later for PIV (serial number and slot metadata), and a PIN policy other than "never". Only one
key may be connected at a time.

| Touch policy of the slot | Signing (P-384) | Unlocking (P-256) |
|---|---|---|
| "always" | Yes | Yes |
| "cached" | Refused | Only if the app's own profile for this key allows it (`UnlockProfile`, `touch: always_or_cached`) |
| "never" | Refused | Refused |

A profile names one key by serial number, slot and public key. It is pinned in the app: a request can't contain one, and
without one only "always" is accepted. No profile is pinned yet.

**A cached touch doesn't prove that someone is at the key.** For 15 seconds after a touch the key answers without
another one. An action that needs that proof must get it from a separate, fresh FIDO2 approval that was verified, or be
refused.

## What has been checked

**No physical key has been used yet.** The automated tests (`go/scope/internal/hardwarekey`) run every case below with keys in
software, over the same framing that the transports use: the normal case, wrong key, second key, cancelling, wrong and blocked
PIN, no touch, removal before and after the key is asked, lost answer, stale or changed request, restart, unsuitable key, and
two unlocks within the time of one cached touch. `mise run test-go-desktop` opens the real windows, reads them, types a PIN
and clicks. With `SCREENSHOTS=folder` it also saves pictures of them, except on Windows.

| Platform | Built here | Screen | Transports in code | Physical key |
|---|---|---|---|---|
| Linux | Yes | GTK, looked at with synthetic content | USB: PC/SC, FIDO over `hidraw` | **GAP** |
| Android | Yes | Native (Activity). **GAP:** nobody has looked at it | NFC; USB: CCID, FIDO over HID | **GAP**; also needs a source of test requests |
| macOS | **GAP:** only CI compiles it | AppKit. **GAP:** nobody has looked at it | USB: PC/SC, FIDO over IOKit | **GAP** |
| Windows | Compiled and vetted; only CI runs it | Win32. **GAP:** nobody has looked at it | USB: PC/SC, FIDO through `webauthn.dll` | **GAP** |
| iOS | **GAP**: there is no iOS app | **GAP** | **GAP** | **GAP** |

Of the systems' own WebAuthn services only `webauthn.dll` is used, not `androidx.credentials` or `ASAuthorization`.

Go can't overwrite every copy of a secret: text, and buffers inside the `age` library, stay until their memory is reused.

## Checking real devices

Use **a key that holds nothing else**. Never use an operational key, not even an empty slot on it. These steps haven't
been tried yet. Linux, with `pcscd` running and `ykman` and libfido2's tools installed:

```sh
# Once per test key. Set a PIN for PIV and for FIDO2 first.
ykman list --serials
ykman piv keys generate -a ECCP384 --pin-policy ONCE --touch-policy ALWAYS 83 sign.pem
ykman piv keys generate -a ECCP256 --pin-policy ONCE --touch-policy ALWAYS 82 unlock.pem
{ head -c32 /dev/urandom | base64; echo workfort-native-approval:v1; echo tester; head -c32 /dev/urandom | base64; } |
  fido2-cred -M -o credential /dev/hidrawN
fido2-cred -V -i credential    # prints the credential ID, then the public key: save that as approve.pem

```

**GAP:** the program that ran the three operations against such a key (`device_check`) was part of the Rust crate and went with
it. It has to be written again on `go/scope/internal/hardwarekey` first. On Windows, use an account without administrator
rights, because approving has to work there.

Record each operation with: the right key; the other test key; a wrong PIN (once); no touch; unplugging before the touch
and while it blinks; `pcscd` stopped. This checks the core and the system's transports, not the app's screen. Checking the
screens and Android needs requests from a test service, which the reviewed contract has to bring.

## Dependencies

The Go modules are in `go/scope/go.mod`. On Linux the app loads `libpcsclite` (BSD) at run time if it is there; without it, only
PIV requests are refused.
