# Provider Sign-In (desktop app)

An agent account in Hive can use a person's ChatGPT subscription. The WorkFort desktop app signs the user in to ChatGPT and hands the result, encrypted, to the sign-in keeper that runs next to the agents. Your page only starts it and shows the state.

```
Page ──start(account)──> app ──sign-in──> ChatGPT (system browser)
                          └──encrypted──> Hive ──> keeper (decrypts, stores, renews)
```

No token, code or encrypted copy ever reaches the page.

## `window.__WORKFORT_PROVIDER_SIGNIN__`

The shell sets it before any service UI loads, **only in the desktop app**. In a browser and on Android it is missing: tell the user that the WorkFort desktop app is needed.

| Member | Signature | Description |
|---|---|---|
| `providers` | `readonly string[]` | Providers this app can sign in to: `["openai-chatgpt"]` |
| `start` | `({ provider, account }) => Promise<Result>` | Signs in and delivers the result. `account` is the Hive account name. Never rejects |
| `cancel` | `() => Promise<void>` | Cancels the running sign-in, if any |

```ts
type Result =
  | { status: 'delivered' }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string }; // a sentence to show to the user
```

```ts
const signin = window.__WORKFORT_PROVIDER_SIGNIN__;
if (signin?.providers.includes('openai-chatgpt')) {
  const result = await signin.start({ provider: 'openai-chatgpt', account: 'my-account' });
  if (result.status === 'failed') showError(result.reason);
}
```

- **`delivered` is not `connected`.** Hive has the encrypted sign-in, and the keeper still has to collect and check it. Keep reading the state from Hive.
- **One at a time.** Starting again cancels a sign-in that is still running; its promise resolves to `cancelled`.
- **Cancelling late has no effect.** Once the app is sending the result to Hive, it finishes and reports `delivered` or `failed`.
- **Time limit.** The user has 10 minutes in the browser, or less if Hive's request expires sooner.
- **Button text.** OpenAI asks for "Continue with ChatGPT".

## What the app calls in Hive

With the user's own Hive access (`agent:manage`), for the fort in the page's address:

| Call | Use |
|---|---|
| `GET /v1/catalog/accounts/{account}/sign-in` | Reads the keeper's open request, before the browser opens |
| `POST /v1/catalog/accounts/{account}/sign-in/sealed` | Delivers `{ request_id, sealed }`; 202 means accepted |

`sealed` is a binary [age](https://age-encryption.org) file for the request's X25519 key, as standard base64. The app trusts Hive to pass on the keeper's real key.

## What the user sees in the browser

| Signed in | Failed |
|---|---|
| ![Page after a successful sign-in](./images/provider-sign-in-done.png) | ![Page after a failed sign-in](./images/provider-sign-in-failed.png) |

The page appears once Hive has accepted the result, so it reports what really happened.
