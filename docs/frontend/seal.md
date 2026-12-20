# Sealing a secret (`window.__WORKFORT_SEAL__`)

Lets a service page (Hive's API key form) encrypt text to an [age](https://age-encryption.org) public key, so the secret reaches the receiver (a keeper) without the service's server ever seeing it.

The shell sets it before any service UI loads, in the **browser, the desktop app and Android**. (`__WORKFORT_PROVIDER_SIGNIN__` stays desktop-only; pages use its presence to detect the desktop app.)

```ts
seal({ publicKey, content }: { publicKey: string; content: string }): Promise<string>
```

| Argument | Description |
|---|---|
| `publicKey` | The open request's X25519 key, `age1...` |
| `content` | The text to encrypt (Hive builds JSON). The helper never looks inside it |

The result is a binary age file as standard base64. Hive's page reads the request, builds the content and posts `{ request_id, sealed }`; the helper only encrypts.

## Errors

It rejects with a fixed message, never containing the content or the key:

| Message | When |
|---|---|
| `Invalid public key` | Not a valid X25519 `age1...` key |
| `Sealed content is too large` | The age file would exceed 64 KiB (65536 bytes) |
| `Could not seal the content` | `content` is not a string |

The content is never logged.

## Who sees the key

**The page itself sees the key the user types**, and so does any script running in it. Hive's server doesn't: it only receives the age file, which only the keeper's private key opens. Don't send the plain value anywhere else.

## Implementation notes

- Uses `age-encryption` (npm), pinned exactly, loaded on the first call only, so the initial bundle doesn't grow.
- Source: `web/shell/src/lib/seal.ts`. Type: next to the other `__WORKFORT_*` globals in `mobile.ts`.
- Tests: unit tests (`seal.test.ts`), the real-browser spec `e2e/seal.spec.ts`, and `mise run test-seal-go`, which checks that a Go age program decrypts the result (as `test-sealed-go` does for the desktop sign-in).
