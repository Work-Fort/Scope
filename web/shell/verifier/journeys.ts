// SPDX-License-Identifier: Apache-2.0
/**
 * What an app may declare about itself: `mfe-verify.json` and `mfe-verify/fixtures/`
 * next to its `remoteEntry.js` (docs/frontend/mfe-verifier.md). All of it is
 * untrusted. It is data with narrow limits, never code, and only adds cases.
 */
import { digestOf, fileSetDigest, isRelativePath, type FileSet } from './digest.ts';

export const DECLARATION = 'mfe-verify.json';
export const FIXTURE_DIR = 'mfe-verify/fixtures/';

const MAX = { bytes: 256 * 1024, journeys: 20, steps: 50, fixtures: 200, text: 500 };

/** An element by its accessible role and name, or by a text that it shows. */
export type Target = { role: string; name?: string } | { text: string };

export type Step =
  | { action: 'open'; route: string }
  | { action: 'click' | 'expect_visible' | 'expect_hidden'; target: Target }
  | { action: 'fill'; target: Target; value: string }
  | { action: 'press'; key: string };

export interface Journey {
  id: string;
  steps: Step[];
}

/** One answer of the app's own API, or of storage that a signed link names. */
export interface Fixture {
  method: string;
  /** Path below the app's `apiBase` with an optional query, or an https URL. */
  path: string;
  status: number;
  contentType: string;
  body: Buffer;
}

export interface Declaration {
  journeysDigest?: string;
  fixturesDigest?: string;
  journeys: Journey[];
  fixtures: Fixture[];
  /** Why the declaration can't be used. */
  problem?: string;
}

type Raw = Record<string, unknown>;

function object(value: unknown, at: string, required: string[], optional: string[] = []): Raw {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${at} is no object`);
  for (const key of required) if (!(key in value)) throw new Error(`${at} has no "${key}"`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) throw new Error(`${at} has an unknown "${key.slice(0, 40)}"`);
  }
  return value as Raw;
}

function text(value: unknown, at: string, pattern = /^[^\p{Cc}]+$/u): string {
  if (typeof value !== 'string' || value.length > MAX.text || !pattern.test(value)) throw new Error(`${at} isn't valid`);
  return value;
}

function list(value: unknown, at: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new Error(`${at} is no list of at most ${max}`);
  return value;
}

/** A path of the app itself: never another host, and no way up. */
const ROUTE = /^\/(?!\/)[^\\\p{Cc}]*$/u;
const FIXTURE_PATH = /^(?:\/(?!\/)|https:\/\/)[^\\\s\p{Cc}]*$/u;

function target(value: unknown, at: string): Target {
  if (typeof value === 'object' && value !== null && 'text' in value) {
    return { text: text(object(value, at, ['text']).text, `${at}.text`) };
  }
  const raw = object(value, at, ['role'], ['name']);
  const role = text(raw.role, `${at}.role`, /^[a-z]+$/);
  return raw.name === undefined ? { role } : { role, name: text(raw.name, `${at}.name`) };
}

function step(value: unknown, at: string): Step {
  const action = (value as Raw | null)?.action;
  switch (action) {
    case 'open':
      return { action, route: text(object(value, at, ['action', 'route']).route, `${at}.route`, ROUTE) };
    case 'click':
    case 'expect_visible':
    case 'expect_hidden':
      return { action, target: target(object(value, at, ['action', 'target']).target, `${at}.target`) };
    case 'fill': {
      const raw = object(value, at, ['action', 'target', 'value']);
      return { action, target: target(raw.target, `${at}.target`), value: text(raw.value, `${at}.value`, /^[^\0]*$/u) };
    }
    case 'press':
      return { action, key: text(object(value, at, ['action', 'key']).key, `${at}.key`, /^[A-Za-z0-9+]{1,40}$/) };
    default:
      throw new Error(`${at} has an unknown action`);
  }
}

/** Reads what the artifact declares. Its digests are there also when it can't be used. */
export function readDeclaration(files: FileSet): Declaration {
  const own = [...files].filter(([path]) => path.startsWith(FIXTURE_DIR));
  const fixtureFiles = new Map(own.map(([path, bytes]) => [path.slice(FIXTURE_DIR.length), bytes]));
  const bytes = files.get(DECLARATION);
  const out: Declaration = {
    journeys: [],
    fixtures: [],
    ...(fixtureFiles.size > 0 ? { fixturesDigest: fileSetDigest(fixtureFiles) } : {}),
  };
  if (!bytes) return fixtureFiles.size > 0 ? { ...out, problem: `there are fixtures but no ${DECLARATION}` } : out;
  try {
    if (bytes.length > MAX.bytes) throw new Error(`it has more than ${MAX.bytes} bytes`);
    const root = object(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      'the file',
      ['version'],
      ['journeys', 'fixtures'],
    );
    if (root.version !== 1) throw new Error('version is not 1');
    // The journeys are the bytes that this digest names, so it is only there with some.
    const journeys = list(root.journeys ?? [], 'journeys', MAX.journeys);
    if (journeys.length > 0) out.journeysDigest = digestOf(bytes);
    out.fixtures = list(root.fixtures ?? [], 'fixtures', MAX.fixtures).map((value, i) => {
      const at = `fixtures[${i}]`;
      const raw = object(value, at, ['path'], ['method', 'status', 'content_type', 'file']);
      const status = raw.status ?? 200;
      if (!Number.isInteger(status) || (status as number) < 200 || (status as number) > 599) throw new Error(`${at}.status isn't valid`);
      const file = raw.file === undefined ? undefined : text(raw.file, `${at}.file`);
      const body = file === undefined ? Buffer.alloc(0) : fixtureFiles.get(file);
      if (!body || (file !== undefined && !isRelativePath(file))) throw new Error(`${at}.file isn't in ${FIXTURE_DIR}`);
      return {
        method: text(raw.method ?? 'GET', `${at}.method`, /^(GET|POST|PUT|PATCH|DELETE)$/),
        path: text(raw.path, `${at}.path`, FIXTURE_PATH),
        status: status as number,
        contentType: text(raw.content_type ?? 'application/json', `${at}.content_type`),
        body,
      };
    });
    out.journeys = journeys.map((value, i) => {
      const raw = object(value, `journeys[${i}]`, ['id', 'steps']);
      return {
        id: text(raw.id, `journeys[${i}].id`, /^[a-z0-9][a-z0-9_-]{0,63}$/),
        steps: list(raw.steps, `journeys[${i}].steps`, MAX.steps).map((s, j) => step(s, `journeys[${i}].steps[${j}]`)),
      };
    });
    if (new Set(out.journeys.map((j) => j.id)).size !== out.journeys.length) throw new Error('two journeys have the same id');
    if (out.journeys.some((j) => !j.steps.some((s) => s.action.startsWith('expect_')))) {
      throw new Error('a journey expects nothing, so it can never fail');
    }
    return out;
  } catch (e) {
    // Unreadable, it may hold journeys: say so rather than that there are none.
    return { ...out, journeysDigest: digestOf(bytes), journeys: [], fixtures: [], problem: `${DECLARATION}: ${(e as Error).message}` };
  }
}
