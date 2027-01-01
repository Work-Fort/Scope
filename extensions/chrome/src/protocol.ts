// SPDX-License-Identifier: Apache-2.0

/**
 * The messages between this extension and the WorkFort desktop app, over Chrome's
 * Native Messaging. PROTOCOL.md has the rules. Every message has exactly one of
 * the keys below. Actions, answers and errors are the messages of
 * workfort.scope.v1 in ProtoJSON.
 */

import { fromJson, type JsonValue, type MessageShape } from '@bufbuild/protobuf';
import {
  BrowserBridgeRequestSchema,
  BrowserBridgeResponseSchema,
  BrowserCapabilitiesSchema,
  BrowserCapability,
  BrowserErrorCode,
  toWireJson,
} from '@workfort/proto';
import { isOrigin } from './origin';

export const HOST_NAME = 'app.workfort.browser_bridge';
export const PROTOCOL_VERSION = 1;

/** Most bytes of a picture in one response, before base64. */
export const MAX_SCREENSHOT_CHUNK = 512 * 1024;
/** Most bytes of an answer: 1 MiB, the limit of workfort.scope.v1. */
export const MAX_RESPONSE = 1024 * 1024;
/** Of a longer file, the desktop app sends more only after `file_received`. */
export const MAX_UNASKED = 32 * 1024 * 1024;

/** A file or a folder that the user shares. */
export interface ApprovedFile {
  /** The websites that may get it. */
  origins: string[];
  /** Every http and https website may get it. */
  allowAnyOrigin: boolean;
  /** It stands for the files whose IDs begin with its own and a dot, and is none itself. */
  folder: boolean;
}

export type Request = MessageShape<typeof BrowserBridgeRequestSchema>;
export type Response = MessageShape<typeof BrowserBridgeResponseSchema>;

/** What the user allows now. */
export interface Policy {
  capabilities: BrowserCapability[];
  approvedOrigins: string[];
  /** Every http and https website is approved. Files still go only where their own entries say. */
  allowAnyOrigin: boolean;
  /** By their opaque IDs. */
  files: Map<string, ApprovedFile>;
}

/** What the user has approved for this ID, if anything. */
export function approvalOf(files: Policy['files'], fileId: string): ApprovedFile | undefined {
  const own = files.get(fileId);
  if (own) return own.folder ? undefined : own;
  const dot = fileId.indexOf('.');
  const folder = dot > 0 && dot < fileId.length - 1 ? files.get(fileId.slice(0, dot)) : undefined;
  return folder?.folder ? folder : undefined;
}

export type HostMessage =
  | { kind: 'hello'; protocolVersion: number }
  /** The desktop app shows the title of the shared page to the user. */
  | { kind: 'tab_title_wanted' }
  /** The desktop app can show the user who may use the share. */
  | { kind: 'device_access_offered' }
  | { kind: 'session_start'; shareId: string; generation: bigint; agentName: string; policy: Policy }
  | { kind: 'policy'; shareId: string; policy: Policy }
  | { kind: 'request'; request: Request }
  | { kind: 'decision'; shareId: string; blockId: string; approved: boolean }
  | { kind: 'file_chunk'; transferId: string; name: string; mimeType: string; totalBytes: number; offset: number; data: string }
  | { kind: 'file_refused'; transferId: string; code: BrowserErrorCode }
  | { kind: 'session_end'; shareId: string; generation: bigint }
  | { kind: 'share_end'; shareId: string };

export type ShareEndReason = 'USER_STOPPED' | 'TAB_CLOSED' | 'HOST_ENDED' | 'FAILED';

export type ExtensionMessage =
  | { hello: { protocol_version: number; extension_version: string } }
  | { share: { share_id: string; target_origin: string } }
  | { session_ready: { share_id: string; session_generation: string; target_origin: string } }
  | { response: JsonValue }
  | { blocked: { share_id: string; block_id: string; kind: 'NAVIGATION' | 'POPUP'; origin: string; url: string } }
  | { block_gone: { share_id: string; block_id: string } }
  | { file_request: { transfer_id: string; request_id: string; session_generation: string; file_id: string; origin: string } }
  | { file_cancel: { transfer_id: string } }
  /** The page has this much of a file over MAX_UNASKED. */
  | { file_received: { transfer_id: string; offset: number } }
  /** The user wants to choose files for the share. */
  | { share_files: { share_id: string } }
  /** Only to a desktop app that wants it. */
  | { tab_title: { share_id: string; title: string; origin: string } }
  /** The user wants to choose who may use the share. Only to a desktop app that offers it. */
  | { open_device_access: { share_id: string } }
  | { share_ended: { share_id: string; reason: ShareEndReason } };

export const encodeResponse = (r: Response): ExtensionMessage => ({ response: toWireJson(BrowserBridgeResponseSchema, r) });

/** The message can't be read. Says nothing of what was in it. */
export class ProtocolError extends Error {}

type Reader<T> = (value: unknown, name: string) => T;

const bad = (name: string): never => {
  throw new ProtocolError(`${name} is not valid`);
};

/** Reads an object that has these fields and no others. */
function object<T extends Record<string, Reader<unknown>>>(value: unknown, name: string, readers: T): { [K in keyof T]: ReturnType<T[K]> } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad(name);
  for (const key of Object.keys(value)) if (!Object.hasOwn(readers, key)) bad(`a field of ${name}`);
  const out: Record<string, unknown> = {};
  for (const [key, read] of Object.entries(readers)) out[key] = read((value as Record<string, unknown>)[key], key);
  return out as { [K in keyof T]: ReturnType<T[K]> };
}

const text =
  (max: number, min = 1): Reader<string> =>
  (v, name) =>
    typeof v === 'string' && v.length >= min && v.length <= max ? v : bad(name);
const optional =
  <T>(read: Reader<T>, otherwise: T): Reader<T> =>
  (v, name) =>
    v === undefined ? otherwise : read(v, name);
const list =
  <T>(read: Reader<T>): Reader<T[]> =>
  (v, name) =>
    Array.isArray(v) ? v.map((x) => read(x, name)) : bad(name);
const count: Reader<number> = (v, name) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : bad(name));
const flag: Reader<boolean> = (v, name) => (typeof v === 'boolean' ? v : bad(name));
const origin: Reader<string> = (v, name) => (typeof v === 'string' && isOrigin(v) ? v : bad(name));
const base64: Reader<string> = (v, name) =>
  typeof v === 'string' && v.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(v) ? v : bad(name);
/** A uint64 is a decimal string, as in ProtoJSON. */
const generation: Reader<bigint> = (v, name) => {
  if (typeof v !== 'string' || !/^[1-9][0-9]{0,19}$/.test(v)) return bad(name);
  const n = BigInt(v);
  return n < 1n << 64n ? n : bad(name);
};
const id = text(128);
/** Shown to the page: a name, never a path. */
const fileName: Reader<string> = (v, name) => {
  const s = text(255)(v, name);
  return /[/\\\p{Cc}]/u.test(s) || s === '.' || s === '..' ? bad(name) : s;
};
const fileError: Reader<BrowserErrorCode> = (v, name) => {
  if (v === 'BROWSER_ERROR_CODE_FILE_NOT_APPROVED') return BrowserErrorCode.FILE_NOT_APPROVED;
  if (v === 'BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH') return BrowserErrorCode.FILE_ORIGIN_MISMATCH;
  return bad(name);
};

const policy: Reader<Policy> = (v, name) => {
  const p = object(v, name, {
    capabilities: optional(
      (c) => fromJson(BrowserCapabilitiesSchema, { capabilities: c as JsonValue }).capabilities,
      [] as BrowserCapability[],
    ),
    approved_origins: optional(list(origin), []),
    allow_any_origin: optional(flag, false),
    files: optional(
      list((f, n) => object(f, n, { file_id: id, origins: list(origin), folder: optional(flag, false), allow_any_origin: optional(flag, false) })),
      [],
    ),
  });
  return {
    capabilities: p.capabilities,
    approvedOrigins: p.approved_origins,
    allowAnyOrigin: p.allow_any_origin,
    files: new Map(p.files.map((f) => [f.file_id, { origins: f.origins, allowAnyOrigin: f.allow_any_origin, folder: f.folder }])),
  };
};

const messages: { [K in HostMessage['kind']]: (v: unknown) => Extract<HostMessage, { kind: K }> } = {
  hello: (v) => ({ kind: 'hello', protocolVersion: object(v, 'hello', { protocol_version: count }).protocol_version }),
  tab_title_wanted: (v) => (object(v, 'tab_title_wanted', {}), { kind: 'tab_title_wanted' }),
  device_access_offered: (v) => (object(v, 'device_access_offered', {}), { kind: 'device_access_offered' }),
  session_start: (v) => {
    const m = object(v, 'session_start', {
      share_id: id,
      session_generation: generation,
      agent_name: optional(text(200, 0), ''),
      policy,
    });
    return { kind: 'session_start', shareId: m.share_id, generation: m.session_generation, agentName: m.agent_name, policy: m.policy };
  },
  policy: (v) => {
    const m = object(v, 'policy', { share_id: id, policy });
    return { kind: 'policy', shareId: m.share_id, policy: m.policy };
  },
  // Not lenient, as other readers of workfort.scope.v1 are: a request that asks for
  // a debugger command, a path or a tab must fail, not run without it.
  request: (v) => ({ kind: 'request', request: fromJson(BrowserBridgeRequestSchema, v as JsonValue, { ignoreUnknownFields: false }) }),
  decision: (v) => {
    const m = object(v, 'decision', { share_id: id, block_id: id, approved: flag });
    return { kind: 'decision', shareId: m.share_id, blockId: m.block_id, approved: m.approved };
  },
  file_chunk: (v) => {
    const m = object(v, 'file_chunk', {
      transfer_id: id,
      name: fileName,
      mime_type: optional(text(255, 0), ''),
      total_bytes: count,
      offset: count,
      data: base64,
    });
    return {
      kind: 'file_chunk',
      transferId: m.transfer_id,
      name: m.name,
      mimeType: m.mime_type,
      totalBytes: m.total_bytes,
      offset: m.offset,
      data: m.data,
    };
  },
  file_refused: (v) => {
    const m = object(v, 'file_refused', { transfer_id: id, code: fileError });
    return { kind: 'file_refused', transferId: m.transfer_id, code: m.code };
  },
  session_end: (v) => {
    const m = object(v, 'session_end', { share_id: id, session_generation: generation });
    return { kind: 'session_end', shareId: m.share_id, generation: m.session_generation };
  },
  share_end: (v) => ({ kind: 'share_end', shareId: object(v, 'share_end', { share_id: id }).share_id }),
};

/** Reads a message of the desktop app, and refuses everything that isn't in PROTOCOL.md. */
export function decodeHostMessage(message: unknown): HostMessage {
  const keys = typeof message === 'object' && message !== null ? Object.keys(message) : [];
  const kind = keys[0] as HostMessage['kind'];
  if (keys.length !== 1 || !Object.hasOwn(messages, kind)) throw new ProtocolError('not a message of this protocol');
  try {
    return messages[kind]((message as Record<string, unknown>)[kind]);
  } catch (e) {
    // The words of the JSON reader can repeat what was in the message.
    throw e instanceof ProtocolError ? e : new ProtocolError(`${kind} is not valid`);
  }
}
