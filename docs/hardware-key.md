# Hardware keys in the WorkFort application

Approving, signing a CA certificate, and unlocking a secret with a YubiKey, without leaving the app. **Nothing uses this
yet:** no service hands out such requests, so the app refuses every one (`NotConnected` in
`src-tauri/src/hardware_key/mod.rs`). Connecting a service needs a reviewed contract first (`BindingSource`).

| Part | What it does |
|---|---|
| `crates/hardware-key` | All rules and protocols. Knows no app shell, web view or phone API. |
| `src-tauri/src/hardware_key/` | The Linux screen (GTK), the Android bridge (JNI), and the two commands for web content. |
| `HardwareKeyActivity.kt`, `HardwareKeyLinks.kt` | The Android screen, and moving bytes over NFC and USB. |

## Rules

- **Web content passes in a request ID and reads one word of status.** There is no call for bytes, URLs, slots or APDUs.
  The app fetches the request itself, checks it, and shows it on a native screen, where the PIN is typed too.
- **Consent is for exactly what was shown.** The request is fetched again before the key is used; any change or expiry
  stops it.
- **Nothing is retried.** A PIN is sent once, and only to the enrolled key: any other key is recognized first.
- **The key is never asked twice for one request.** A note is on disk before it is asked. If the answer gets lost, the
  request stays "outcome unknown" until its service says what became of it. After that, only a new request helps.
- **The three operations don't replace each other**, and none falls back to a browser.
- **No PIN, key, or decrypted data** in logs, on disk, in errors or in web content. Rust and Kotlin buffers are
  overwritten after use. Copies that the systems make (GTK's and Android's text fields, Android's NFC and USB stack) are
  beyond the app's control.

### Approving (FIDO2)

The proof is a signature over a fresh challenge and the digest of the request, with PIN and touch. It needs **a
credential of its own**, enrolled for the RP ID `workfort-native-approval:v1`. That isn't a domain name and the signed
data isn't WebAuthn's, so it can't pass as a website's login, and passkeys such as Pocket ID's can't be used here. PRF
(`hmac-secret`) output is no proof and isn't requested.

### Signing a CA certificate (PIV, P-384)

What is signed is the certificate's `TBSCertificate`, not the CSR. Before the key is used, the app compares every field
with a profile pinned in the app: issuer and its key, subject, public key, validity, path length, key usage, name limits,
key identifiers. An unknown extension is refused, also a non-critical one. The CSR must prove possession of the approved
key. The finished certificate is verified up to the pinned root before it is handed over.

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

**No physical key has been used yet.** The automated tests run every case below with keys in software, over the same
framing that the transports use (`crates/hardware-key/tests/ceremony.rs`): the normal case, wrong key, second key,
cancelling, wrong and blocked PIN, no touch, removal before and after the key is asked, lost answer, stale or changed
request, restart, unsuitable key, and two unlocks within the time of one cached touch.

The Linux screens were looked at with synthetic content (`shows_a_synthetic_request` in `dialog_linux.rs`). **Nobody has
looked at the Android screen yet**: it needs a source of test requests.

| Platform | Built here | Screen | Transports in code | Physical key |
|---|---|---|---|---|
| Linux | Yes | Native (GTK) | USB: PC/SC, FIDO over `hidraw` | **GAP** |
| Android | Yes | Native (Activity) | NFC; USB: CCID, FIDO over HID | **GAP**; also needs a source of test requests |
| macOS | Only the core crate, type-checked | **GAP**: none, requests are refused | USB: PC/SC. **GAP:** FIDO | **GAP** |
| Windows | Only the core crate, type-checked | **GAP**: none, requests are refused | USB: PC/SC. **GAP:** FIDO (needs `webauthn.dll` or admin rights) | **GAP** |
| iOS | **GAP**: there is no iOS app | **GAP** | **GAP** | **GAP** |

System WebAuthn (`androidx.credentials`, `ASAuthorization`, `webauthn.dll`) isn't used anywhere.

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

cargo run -p hardware-key --example device_check -- sign sign.pem SERIAL 83
cargo run -p hardware-key --example device_check -- unlock unlock.pem SERIAL 82
# On a test key whose slot 82 was made with --touch-policy CACHED. Without the last word it has to be refused.
cargo run -p hardware-key --example device_check -- unlock unlock.pem SERIAL 82 cached
cargo run -p hardware-key --example device_check -- approve approve.pem CREDENTIAL_ID
```

Record each operation with: the right key; the other test key; a wrong PIN (once); no touch; unplugging before the touch
and while it blinks; `pcscd` stopped. This checks the core and the Linux transports, not the app's screen. Checking the
screens and Android needs requests from a test service, which the reviewed contract has to bring.

## Dependencies

New ones, all under Apache-2.0, MIT or BSD terms: `aes`, `cbc`, `ciborium`, `hkdf`, `hmac`, `p256`, `p384`, `x509-cert`,
`age-core`, and `pcsc` (macOS and Windows only). On Linux the app loads `libpcsclite` (BSD) at run time if it is there;
without it, only PIV requests are refused.
