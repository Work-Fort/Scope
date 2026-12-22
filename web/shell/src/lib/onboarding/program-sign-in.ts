/**
 * The sign-in step of Antigravity, Claude and Copilot: what the person sees for each
 * answer of Hive, as a pure function of what Hive said and when. No DOM, no
 * network (see `controller.ts` for the calls).
 *
 * The link, the codes and the answer are secrets: nothing here logs them or
 * puts them in an error.
 */
import { ANTHROPIC_DEFAULT_MODEL, ANTIGRAVITY_DEFAULT_MODEL, OPENAI_DEFAULT_MODEL, type ProgramOption } from './providers';
import { HiveError, type HiveApi, type HiveModel, type SignInRequest, type SignInSnapshot, type TeamProfile } from './hive-signin';

/** How often the sign-in is read while its screen is open. */
export const SIGN_IN_POLL_MS = 3000;
/** Without a link after this long, the sign-in service is not answering yet. */
export const SIGN_IN_SLOW_MS = 60_000;
/** A start expires after this long (Hive). */
export const SIGN_IN_START_EXPIRES_MS = 5 * 60_000;
/** A wrong code can take 2 minutes to be refused; after this long "Try again" is offered. */
export const SIGN_IN_CHECK_SLOW_MS = 3 * 60_000;
/** How long the model list of Claude or ChatGPT is waited for. */
export const MODELS_WAIT_MS = 60_000;

/** What the sign-in screen shows. Holds secrets (link, code); never saved or logged. */
export interface SignInView {
  /** "ChatGPT", "Antigravity", "Claude" or "GitHub Copilot". */
  product: string;
  /** No link yet. */
  preparing: boolean;
  /** No link after a minute. */
  slow: boolean;
  /** ChatGPT: the app opened the browser and waits for the person there. */
  inBrowser: boolean;
  /** A safe (`https:`) link to open. */
  url: string | null;
  /** The sign-in page sent a link that is not `https:`. */
  unsafeLink: boolean;
  userCode: string | null;
  /** Show the field for the code. */
  needsInput: boolean;
  /** A link is open and nothing is typed here (Copilot): the sign-in ends on the provider's page. */
  waiting: boolean;
  /** The code was sent and is being checked. */
  checking: boolean;
  checkingSlow: boolean;
  /** Hive's reason (or ours), when the sign-in failed. */
  failedReason: string | null;
  /** The earlier sign-in still works (`connected` together with `failed`). */
  stillWorks: boolean;
  /** The start or the link ran out. */
  expired: boolean;
  /** A different link appeared while this screen was open. */
  newLink: boolean;
  /** A call of the person's click is under way. */
  busy: boolean;
  /** What went wrong with the last click (409, 403, …). */
  error: string | null;
  /** The model is being chosen and saved. */
  finishing: boolean;
  finishError: string | null;
  /** Grows when what was typed must be cleared. */
  answerEpoch: number;
}

export function blankView(product: string, answerEpoch = 0): SignInView {
  return {
    product,
    preparing: false,
    slow: false,
    inBrowser: false,
    url: null,
    unsafeLink: false,
    userCode: null,
    needsInput: false,
    waiting: false,
    checking: false,
    checkingSlow: false,
    failedReason: null,
    stillWorks: false,
    expired: false,
    newLink: false,
    busy: false,
    error: null,
    finishing: false,
    finishError: null,
    answerEpoch,
  };
}

/** The reason as the keeper sends it, with a capital first letter. Only shown, never mapped. */
export function reasonText(reason: string | null | undefined): string {
  const r = (reason ?? '').trim();
  return r ? r.charAt(0).toUpperCase() + r.slice(1) : '';
}

/** The link to show: `https:` only. */
export function safeLink(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Takes the secrets of the sign-in out of a message. */
export function scrub(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 3) out = out.split(s).join('…');
  }
  return out;
}

/** The answer typed: trimmed, one line. Returns the text, or a reason in `error`. */
export function checkAnswer(raw: string): { answer: string; error?: undefined } | { answer?: undefined; error: string } {
  const answer = raw.trim();
  if (!answer) return { error: 'Enter the code first.' };
  if (/[\r\n]/.test(answer)) return { error: 'The code is one line. Remove the line breaks and try again.' };
  return { answer };
}

/** The exact text that is encrypted to the request's key. */
export function loginAnswerPayload(request: SignInRequest, answer: string): string {
  return JSON.stringify({
    version: 1,
    kind: 'login-answer',
    request_id: request.request_id,
    account_id: request.account_id,
    host_id: request.host_id,
    answer,
  });
}

/** What the screen says about a failed call of Hive. */
export function hiveProblem(err: unknown, what: string): string {
  if (err instanceof HiveError) {
    if (err.status === 403) return 'The permission to sign in is missing. Ask the person who runs this WorkFort.';
    return err.message || what;
  }
  if (typeof err === 'string') return err;
  if (err instanceof Error && err.message) return err.message;
  return what;
}

/**
 * The body of the team default to save: only `account`, `model` and the
 * existing `settings`. If the account or the model changes, the settings that
 * belong to the old model are left out. Nothing else of the existing default
 * (preset, routing, `updated_by`, `updated_at`, ...) is sent: Hive refuses it.
 */
export function teamDefaultBody(
  existing: TeamProfile | null | undefined,
  account: string,
  model: string,
): TeamProfile {
  const body: TeamProfile = { account, model };
  const same = existing?.account === account && existing?.model === model;
  const settings = existing?.settings;
  if (same && settings && typeof settings === 'object') body.settings = settings;
  return body;
}

export type Decision = { done: true } | { done: false; view: SignInView };

/**
 * Follows one sign-in attempt. Hive drops a start and a request when they run
 * out, so this remembers what was open and decides by the browser's own clock.
 */
export class SignInTracker {
  startedAt: number;
  /** The request that is open, or was until Hive stopped returning it. */
  requestId: string | null = null;
  request: SignInRequest | null = null;
  /** The request an answer was sent for. */
  sentFor: string | null = null;
  sentAt = 0;
  private newLink = false;
  /** Grows when what was typed must be cleared. */
  answerEpoch = 0;
  private last: SignInSnapshot | null = null;

  constructor(
    private readonly product: string,
    now: number,
  ) {
    this.startedAt = now;
  }

  /** "Try again": a new start. */
  restart(now: number): void {
    this.startedAt = now;
    this.requestId = null;
    this.request = null;
    this.sentFor = null;
    this.newLink = false;
    this.answerEpoch++;
  }

  markSent(requestId: string, now: number): void {
    this.sentFor = requestId;
    this.sentAt = now;
    this.answerEpoch++;
  }

  /** The open request, if an answer may be sent for it. */
  answerable(now: number): SignInRequest | null {
    const r = this.request;
    if (!r || !r.needs_input || this.sentFor === r.request_id) return null;
    if (this.requestExpired(now)) return null;
    return r;
  }

  private requestExpired(now: number): boolean {
    const at = this.request?.expires_at ? Date.parse(this.request.expires_at) : NaN;
    return Number.isFinite(at) && at <= now;
  }

  /** What was open ran out: its request, or (with none) the 5 minutes of the start. */
  private lapsed(now: number): boolean {
    return this.request ? this.requestExpired(now) : now - this.startedAt >= SIGN_IN_START_EXPIRES_MS;
  }

  /** The last answer of Hive looked at again, for example after an answer was sent. */
  reobserve(now: number): Decision | null {
    return this.last ? this.observe(this.last, now) : null;
  }

  observe(s: SignInSnapshot, now: number): Decision {
    this.last = s;
    const req = s.request ?? null;
    if (req) {
      if (this.requestId && req.request_id !== this.requestId) {
        // A different link: drop the old one and what was typed.
        this.newLink = true;
        this.sentFor = null;
        this.answerEpoch++;
      }
      this.requestId = req.request_id;
      this.request = req;
    }
    const pending = !!s.start_requested_at || !!req;
    // While a start or a request is open, a `failed` state is the old one
    // (Hive keeps it until the attempt ends): it is never about this attempt.
    const failedFresh = s.state === 'failed' && !pending;

    // Connected with nothing open always goes on, however late it is noticed.
    if (!pending && !failedFresh && s.state === 'connected' && s.connected) {
      return { done: true };
    }

    const view = blankView(this.product, this.answerEpoch);

    if (failedFresh && !req) {
      view.failedReason = reasonText(s.reason) || 'The sign-in did not work.';
      view.stillWorks = s.connected;
      return { done: false, view };
    }

    if (req && !this.requestExpired(now)) {
      this.fillLive(view, req, now);
      return { done: false, view };
    }

    if (this.requestId) {
      const checking = this.sentFor === this.requestId && !this.requestExpired(now);
      if (!req && checking && this.request) {
        // Hive no longer lists it, but the answer is on its way.
        this.fillLive(view, this.request, now);
        return { done: false, view };
      }
      view.expired = true;
      return { done: false, view };
    }

    if (now - this.startedAt >= SIGN_IN_START_EXPIRES_MS) {
      view.expired = true;
      return { done: false, view };
    }
    view.preparing = true;
    view.slow = now - this.startedAt >= SIGN_IN_SLOW_MS;
    return { done: false, view };
  }

  private fillLive(view: SignInView, req: SignInRequest, now: number): void {
    view.newLink = this.newLink;
    view.checking = this.sentFor === req.request_id;
    // Once the code is sent, the link and the user code are used up: hide them.
    view.url = view.checking ? null : safeLink(req.url);
    view.unsafeLink = !view.checking && !!req.url && !view.url;
    view.userCode = !view.checking && req.user_code ? req.user_code : null;
    view.checkingSlow = view.checking && now - this.sentAt >= SIGN_IN_CHECK_SLOW_MS;
    view.needsInput = !!req.needs_input && !view.checking;
    view.waiting = !!view.url && !view.needsInput;
    // No link yet: still preparing.
    view.preparing = !view.url && !view.unsafeLink && !view.checking && !view.needsInput;
    view.slow = view.preparing && now - this.startedAt >= SIGN_IN_SLOW_MS;
  }
}

/** The account to use: an existing one of this kind with this keeper, else a new one with a free name. */
export async function pickAccount(hive: HiveApi, option: ProgramOption, keeper: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const accounts = await hive.listAccounts();
    const mine = accounts.filter((a) => a.kind === option.accountKind && a.keeper === keeper);
    if (mine.length > 0) return (mine.find((a) => a.name === option.accountName) ?? mine[0]).name;
    const taken = new Set(accounts.map((a) => a.name));
    let name: string = option.accountName;
    for (let n = 2; taken.has(name); n++) name = `${option.accountName}-${n}`;
    try {
      // No `credential_ref`: Hive fills in the name. Never changes an existing account.
      await hive.createAccount({ name, kind: option.accountKind, keeper });
      return name;
    } catch (err) {
      // Someone took the name meanwhile: look again once.
      if (err instanceof HiveError && err.status === 409 && attempt === 0) continue;
      throw err;
    }
  }
}

/** The models to choose from: those Hive still offers. */
export function offeredModels(models: readonly HiveModel[]): string[] {
  return models.filter((m) => m && m.id && !m.unavailable_since && m.hidden !== true).map((m) => m.id);
}

/**
 * Claude and ChatGPT: the default if the keeper lists it, else the first listed,
 * else the default. Copilot has no default, as its models depend on the plan:
 * the first listed, or an error.
 */
export function listedModel(option: ProgramOption, listed: readonly string[]): string {
  if (option.id === 'copilot') {
    if (listed.length > 0) return listed[0];
    throw new Error('You’re signed in, but the list of GitHub Copilot’s models has not arrived yet. Wait a moment, then try again.');
  }
  const preferred = option.id === 'chatgpt' ? OPENAI_DEFAULT_MODEL : ANTHROPIC_DEFAULT_MODEL;
  if (listed.includes(preferred)) return preferred;
  return listed[0] ?? preferred;
}

export function antigravityModel(): string {
  return ANTIGRAVITY_DEFAULT_MODEL;
}
