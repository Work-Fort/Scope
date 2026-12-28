# Hardware keys in the WorkFort application

Approving, signing a CA certificate, and unlocking a secret with a YubiKey, without leaving the app. **Nothing uses this
yet:** no service hands out such requests, so the app refuses every one (`NotConnected` in
`src-tauri/src/hardware_key/mod.rs`). Connecting a service needs a reviewed contract first (`BindingSource`).

| Part | What it does |
|---|---|
| `crates/hardware-key` | All rules and protocols. Knows no app shell, web view or phone API. |
| `src-tauri/src/hardware_key/` | The screens for Linux (GTK), macOS (AppKit) and Windows (Win32), the Android bridge (JNI), and the two commands for web content. |
| `go/scope/internal/hardwarekey/` | The same rules, protocols and desktop screens in Go, for the desktop app on the Go core, which doesn't ship yet. `device` reaches the keys, `screen` has the screens. |
| `HardwareKeyActivity.kt`, `HardwareKeyLinks.kt` | The Android screen, and moving bytes over NFC and USB. |

## Rules

- **Web content passes in a request ID and reads one word of status.** There is no call for bytes, URLs, slots or APDUs.
  The app fetches the request itself, checks it, and shows it on a native screen, where the PIN is typed too.
- **Consent is for exactly what was shown.** The request is fetched again before the key is used; any change or expiry
  stops it.
- **Nothing is retried.** A PIN is sent once, and only to the enrolled key: any other key is recognized first. For FIDO2
  on Windows, Windows asks for the PIN, and decides itself about another try.
- **The key is never asked twice for one request.** A note is on disk before it is asked. If the answer gets lost, the
  request stays "outcome unknown" until its service says what became of it. After that, only a new request helps.
- **The three operations don't replace each other**, and none falls back to a browser.
- **No PIN, key, or decrypted data** in logs, on disk, in errors or in web content. Rust and Kotlin buffers are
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

The Linux screens were looked at with synthetic content (`shows_a_synthetic_request` in `dialog_linux.rs`), and so were
the Windows ones, but under Wine, without Windows' own look, title bar and scaling (`shows_synthetic_requests` in
`flow.rs`). **Nobody has looked at the macOS and Android screens yet.** The same test shows the macOS ones on a Mac;
Android needs a source of test requests. That `webauthn.dll` takes the RP ID and the signed data was not tried either.

The same tests also passed as Windows programs under Wine.

| Platform | Built here | Screen | Transports in code | Physical key |
|---|---|---|---|---|
| Linux | Yes | Native (GTK) | USB: PC/SC, FIDO over `hidraw` | **GAP** |
| Android | Yes | Native (Activity) | NFC; USB: CCID, FIDO over HID | **GAP**; also needs a source of test requests |
| macOS | Type-checked with clippy; CI runs the tests | Native (AppKit). **GAP:** nobody has looked at it | USB: PC/SC, FIDO over IOKit | **GAP** |
| Windows | Type-checked with clippy; CI runs the tests | Native (Win32), looked at under Wine only | USB: PC/SC, FIDO through `webauthn.dll` | **GAP** |
| iOS | **GAP**: there is no iOS app | **GAP** | **GAP** | **GAP** |

Of the systems' own WebAuthn services only `webauthn.dll` is used, not `androidx.credentials` or `ASAuthorization`.

### The Go port

Its tests (`go/scope/internal/hardwarekey`) run the same cases with keys in software, and compare the digest of a request
with the Rust crate's. **No physical key was used here either.** `mise run test-go-desktop` opens the real windows, reads
them, types a PIN and clicks. With `SCREENSHOTS=folder` it also saves pictures of them, except on Windows.

| Platform | Built here | Screen | Transports in code |
|---|---|---|---|
| Linux | Yes | GTK, looked at with synthetic content | USB: PC/SC, FIDO over `hidraw` |
| macOS | **GAP:** only CI compiles it | AppKit. **GAP:** nobody has looked at it | USB: PC/SC, FIDO over IOKit |
| Windows | Compiled and vetted; only CI runs it | Win32. **GAP:** nobody has looked at it | USB: PC/SC, FIDO through `webauthn.dll` |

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

cargo run -p hardware-key --example device_check -- sign sign.pem SERIAL 83
cargo run -p hardware-key --example device_check -- unlock unlock.pem SERIAL 82
# On a test key whose slot 82 was made with --touch-policy CACHED. Without the last word it has to be refused.
cargo run -p hardware-key --example device_check -- unlock unlock.pem SERIAL 82 cached
cargo run -p hardware-key --example device_check -- approve approve.pem CREDENTIAL_ID
```

`device_check` also runs on macOS and Windows, with the same arguments. Make the credential on Linux, or on macOS with the
path that `fido2-token -L` prints. On Windows, use an account without administrator rights, because `approve` has to work
there; `sign` and `unlock` show the PIN while it is typed.

Record each operation with: the right key; the other test key; a wrong PIN (once); no touch; unplugging before the touch
and while it blinks; `pcscd` stopped. This checks the core and the system's transports, not the app's screen. Checking the
screens and Android needs requests from a test service, which the reviewed contract has to bring.

## Dependencies

New ones, all under Apache-2.0, MIT or BSD terms: `aes`, `cbc`, `ciborium`, `hkdf`, `hmac`, `p256`, `p384`, `x509-cert`,
`age-core`, `pcsc` (macOS and Windows), `core-foundation` and the
`objc2` crates (macOS), and `windows-sys` (Windows). The last three were in the app already, through Tauri. On Linux the app loads `libpcsclite` (BSD) at run time if it is there;
without it, only PIV requests are refused.
