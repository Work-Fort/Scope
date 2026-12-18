/**
 * Declarative slash-command manifests, v1.
 *
 * A service advertises `commands_path` in its `/ui/health` manifest (passed
 * through Pylon and the BFF as `ServiceEntry.commands_path`); Scope fetches
 * `GET /forts/<fort>/api/<service><commands_path>` and exposes the commands
 * it describes through the slash-command bridge (`commands.ts`).
 *
 * Everything here is untrusted input: the manifest is parsed strictly but
 * forgivingly (a bad entry is skipped, never the whole manifest), and every
 * path a manifest names is sandboxed under the owning service, both as
 * written and after `{arg}` substitution.
 */

/** Largest manifest body read, in bytes. */
export const MANIFEST_MAX_BYTES = 64 * 1024;
/** Commands read per manifest; later entries are ignored. */
export const MANIFEST_MAX_COMMANDS = 32;
/** Aliases allowed per command. */
export const MANIFEST_MAX_ALIASES = 4;
/** Largest static markdown `body`, in bytes. */
export const MANIFEST_MAX_BODY_BYTES = 16 * 1024;
/** Largest markdown `endpoint` response, in bytes. */
export const ENDPOINT_MAX_BYTES = 32 * 1024;
/** Longest `commands_path`, in bytes. */
export const COMMANDS_PATH_MAX_BYTES = 256;

/** A command name or alias, without the leading `/` and without `:`. */
export const COMMAND_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export type ManifestAction =
  | { kind: 'navigate'; route: string; emptyRoute?: string }
  | { kind: 'markdown'; body: string; title?: string }
  | { kind: 'markdown'; endpoint: string; title?: string };

export interface ManifestCommand {
  name: string;
  aliases: string[];
  description: string;
  usage?: string;
  argPlaceholder?: string;
  requiresArg: boolean;
  /** Manifest-level shareability; always false for `navigate`. */
  shareable: boolean;
  action: ManifestAction;
}

export interface ParsedManifest {
  commands: ManifestCommand[];
  /** Why entries (or the manifest) were left out; for diagnostics only. */
  errors: string[];
}

const encoder = new TextEncoder();
export const byteLength = (s: string): number => encoder.encode(s).length;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL = /%(2e|2f|5c)/i;
const ARG = '{arg}';

/**
 * Whether a raw path (or path template, with `{arg}` placeholders) is a safe
 * service-relative path: starts with `/`, and has no `.`/`..` segments, `//`,
 * `\`, control characters, scheme or host, percent-encoded traversal
 * (`%2e`, `%2f`, `%5c`) or braces other than `{arg}`.
 *
 * `allowQuery` permits a `?query` / `#fragment` tail (route and endpoint
 * templates); path segments are checked before it.
 */
export function isSafeServicePath(path: unknown, opts: { allowQuery?: boolean; allowArg?: boolean } = {}): path is string {
  if (typeof path !== 'string' || !path.startsWith('/')) return false;
  const raw = opts.allowArg ? path.split(ARG).join('x') : path;
  if (/[{}]/.test(raw)) return false;
  if (raw.includes('//') || raw.includes('\\') || CONTROL_CHARS.test(raw)) return false;
  if (raw.includes('://') || ENCODED_TRAVERSAL.test(raw)) return false;
  if (!opts.allowQuery && /[?#]/.test(raw)) return false;
  return !hasDotSegment(raw);
}

/** True when the path part (before `?`/`#`) has a `.` or `..` segment. */
function hasDotSegment(path: string): boolean {
  const end = path.search(/[?#]/);
  const pathPart = end === -1 ? path : path.slice(0, end);
  return pathPart.split('/').some((seg) => seg === '.' || seg === '..');
}

/** A valid `commands_path`: a safe path without query or fragment, at most 256 bytes. */
export function isSafeCommandsPath(path: unknown): path is string {
  return typeof path === 'string' && byteLength(path) <= COMMANDS_PATH_MAX_BYTES && isSafeServicePath(path);
}

/**
 * Substitutes `{arg}` (URI-component encoded) into a sandboxed template and
 * re-checks the result. Null when the substitution produces a `.`/`..`
 * segment or an empty segment (`//`).
 */
export function substituteArg(template: string, arg: string): string | null {
  const out = template.split(ARG).join(encodeURIComponent(arg));
  if (out.includes('//') || hasDotSegment(out)) return null;
  return out;
}

/**
 * Joins a sandbox `prefix` (e.g. `/forts/home/flow`) and a service-relative
 * `path`, and verifies the URL still resolves strictly under the prefix (no
 * normalization by the URL parser). Null otherwise.
 */
export function joinUnder(prefix: string, path: string): string | null {
  const joined = `${prefix}${path}`;
  let resolved: URL;
  try {
    resolved = new URL(joined, 'http://scope.invalid');
  } catch {
    return null;
  }
  if (resolved.origin !== 'http://scope.invalid') return null;
  const end = joined.search(/[?#]/);
  const pathPart = end === -1 ? joined : joined.slice(0, end);
  if (resolved.pathname !== pathPart) return null;
  if (!resolved.pathname.startsWith(`${prefix}/`)) return null;
  return joined;
}

class Invalid extends Error {}

function optString(entry: Record<string, unknown>, key: string, max: number): string | undefined {
  const v = entry[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new Invalid(`${key} must be a string`);
  const trimmed = v.trim();
  if (trimmed.length > max) throw new Invalid(`${key} is longer than ${max} characters`);
  return trimmed || undefined;
}

function optBool(entry: Record<string, unknown>, key: string): boolean | undefined {
  const v = entry[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new Invalid(`${key} must be a boolean`);
  return v;
}

function parseAction(raw: unknown): ManifestAction {
  if (!isObject(raw)) throw new Invalid('action must be an object');
  if (raw.kind === 'navigate') {
    if (!isSafeServicePath(raw.route, { allowQuery: true, allowArg: true })) throw new Invalid('action.route is not a safe service path');
    const action: ManifestAction = { kind: 'navigate', route: raw.route };
    if (raw.empty_route !== undefined && raw.empty_route !== null) {
      if (!isSafeServicePath(raw.empty_route, { allowQuery: true })) throw new Invalid('action.empty_route is not a safe service path');
      action.emptyRoute = raw.empty_route;
    }
    return action;
  }
  if (raw.kind === 'markdown') {
    const title = optString(raw, 'title', 120);
    const hasBody = raw.body !== undefined && raw.body !== null;
    const hasEndpoint = raw.endpoint !== undefined && raw.endpoint !== null;
    if (hasBody === hasEndpoint) throw new Invalid('action needs exactly one of body or endpoint');
    if (hasBody) {
      if (typeof raw.body !== 'string' || !raw.body.trim()) throw new Invalid('action.body must be a non-empty string');
      if (byteLength(raw.body) > MANIFEST_MAX_BODY_BYTES) throw new Invalid('action.body is larger than 16 KiB');
      return title ? { kind: 'markdown', body: raw.body, title } : { kind: 'markdown', body: raw.body };
    }
    if (!isSafeServicePath(raw.endpoint, { allowQuery: true, allowArg: true })) throw new Invalid('action.endpoint is not a safe service path');
    return title ? { kind: 'markdown', endpoint: raw.endpoint, title } : { kind: 'markdown', endpoint: raw.endpoint };
  }
  throw new Invalid(`action.kind ${JSON.stringify(raw.kind ?? null)} is not supported`);
}

function parseCommand(raw: unknown): ManifestCommand {
  if (!isObject(raw)) throw new Invalid('entry must be an object');
  const name = raw.name;
  if (typeof name !== 'string' || !COMMAND_NAME_RE.test(name)) throw new Invalid('name must match ^[a-z][a-z0-9-]{0,31}$');
  let aliases: string[] = [];
  if (raw.aliases !== undefined && raw.aliases !== null) {
    if (!Array.isArray(raw.aliases) || raw.aliases.length > MANIFEST_MAX_ALIASES) {
      throw new Invalid(`aliases must be a list of at most ${MANIFEST_MAX_ALIASES} names`);
    }
    if (!raw.aliases.every((a) => typeof a === 'string' && COMMAND_NAME_RE.test(a))) {
      throw new Invalid('aliases must match ^[a-z][a-z0-9-]{0,31}$');
    }
    aliases = [...new Set(raw.aliases as string[])].filter((a) => a !== name);
  }
  if (typeof raw.description !== 'string') throw new Invalid('description is required');
  const description = raw.description.trim();
  if (!description || description.length > 120) throw new Invalid('description must be 1 to 120 characters');
  const usage = optString(raw, 'usage', 120);
  const argPlaceholder = optString(raw, 'arg_placeholder', 60);
  const requiresArg = optBool(raw, 'requires_arg') ?? false;
  const shareable = optBool(raw, 'shareable');
  const action = parseAction(raw.action);
  const cmd: ManifestCommand = {
    name,
    aliases,
    description,
    requiresArg,
    // Navigation never produces shareable output.
    shareable: action.kind === 'navigate' ? false : (shareable ?? true),
    action,
  };
  if (usage) cmd.usage = usage;
  if (argPlaceholder) cmd.argPlaceholder = argPlaceholder;
  return cmd;
}

/** Parses an untrusted manifest body (already JSON-decoded). Never throws. */
export function parseCommandManifest(raw: unknown): ParsedManifest {
  if (!isObject(raw)) return { commands: [], errors: ['manifest is not a JSON object'] };
  if (raw.version !== 1) {
    return { commands: [], errors: [`unsupported manifest version ${JSON.stringify(raw.version ?? null)}`] };
  }
  if (!Array.isArray(raw.commands)) return { commands: [], errors: ['manifest has no commands list'] };
  const commands: ManifestCommand[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  if (raw.commands.length > MANIFEST_MAX_COMMANDS) {
    errors.push(`only the first ${MANIFEST_MAX_COMMANDS} of ${raw.commands.length} commands are read`);
  }
  raw.commands.slice(0, MANIFEST_MAX_COMMANDS).forEach((entry, i) => {
    try {
      const cmd = parseCommand(entry);
      if (seen.has(cmd.name)) throw new Invalid(`name "${cmd.name}" is used twice`);
      seen.add(cmd.name);
      commands.push(cmd);
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      errors.push(`commands[${i}]: ${err.message}`);
    }
  });
  return { commands, errors };
}

/** Decodes a JSON body of at most `maxBytes`; throws `Error` with a reason otherwise. */
export async function readLimitedJson(res: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`response is larger than ${maxBytes} bytes`);
  const text = await res.text();
  if (byteLength(text) > maxBytes) throw new Error(`response is larger than ${maxBytes} bytes`);
  return JSON.parse(text);
}
