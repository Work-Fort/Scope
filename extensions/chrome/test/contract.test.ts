// SPDX-License-Identifier: Apache-2.0

// The cases of workfort.scope.v1 itself, against this extension's session.
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { BrowserBridgeRequestSchema, BrowserBridgeResponseSchema, BrowserCapabilitiesSchema, BrowserErrorCode, toWireJson } from '@workfort/proto';
import { describe, expect, it } from 'vitest';
import { originOf } from '../src/origin';
import { approvalOf, decodeHostMessage, type ApprovedFile, type Request, type Response } from '../src/protocol';
import { ActionError, Session, type Performer, type Result } from '../src/session';
import vectors from './fixtures/scope_browser_bridge_v1.json';

const code = (name: string) => BrowserErrorCode[name.replace('BROWSER_ERROR_CODE_', '') as keyof typeof BrowserErrorCode];
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** Starts an action only when the case says so. */
class Stepped extends Session {
  private go = false;
  protected override next(): void {
    if (this.go) super.next();
  }
  step(): void {
    this.go = true;
    this.next();
    this.go = false;
  }
}

describe('requests', () => {
  it.each(vectors.requests)('reads $id', ({ body }) => {
    const m = decodeHostMessage({ request: body });
    expect(m.kind === 'request' && toWireJson(BrowserBridgeRequestSchema, m.request)).toEqual(body);
  });

  it.each(vectors.request_checks)('checks: $id', async ({ body, code: want }) => {
    const sent: Response[] = [];
    const all = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const ran: string[] = [];
    const performer: Performer = { perform: async (r) => (ran.push(r.requestId), []) };
    const s = new Session(7n, { capabilities: all, approvedOrigins: [], allowAnyOrigin: false, files: new Map() }, performer, (r) => sent.push(r));
    s.receive(fromJson(BrowserBridgeRequestSchema, body as unknown as JsonValue));
    await settle();
    expect(ran).toEqual(want ? [] : ['r-1']);
    if (want) expect(sent[0]?.result).toMatchObject({ case: 'error', value: { code: code(want), notExecuted: true } });
  });
});

interface Step {
  op: string;
  session_generation?: string;
  request?: JsonValue;
  error?: string;
  page_origin?: string;
  iframe?: string;
  origin?: string;
  approved_origins?: string[];
  files?: Record<string, string[]>;
  sends: JsonValue[];
}

/** A document of the page with its elements. */
interface Doc {
  origin: string;
  elements: string[];
}

const approvals = (files: object): Map<string, ApprovedFile> =>
  new Map(Object.entries(files as Record<string, string[]>).map(([id, origins]) => [id, { origins, folder: false, allowAnyOrigin: false }]));

/**
 * What the extension itself sends for a list of files: the desktop app fills in the page that
 * begins at this cursor, or refuses it. Its tests run the same cases.
 */
function beforeTheHost(sends: JsonValue[], request: Request | undefined): JsonValue[] {
  if (request?.action.case !== 'listApprovedFiles') return sends;
  const { cursor } = request.action.value;
  return sends.map((s) => {
    const { request_id, session_generation, error } = s as Record<string, any>;
    if (request_id !== request.requestId || (error && error.code !== 'BROWSER_ERROR_CODE_INVALID_REQUEST')) return s;
    return { request_id, session_generation, approved_files: cursor ? { next_cursor: cursor } : {} } as JsonValue;
  });
}

describe('sessions', () => {
  it.each(vectors.sessions)('$id', async (c) => {
    let sent: JsonValue[] = [];
    let session: Stepped | null = null;
    let page: Doc = { origin: c.page_origin, elements: c.elements };
    let iframes = new Map<string, Doc>(Object.entries(c.iframes));
    let origins = c.approved_origins;
    let files = approvals(c.files);
    const several = 'multiple' in c ? (c.multiple as string[]) : [];
    const executed: string[] = [];
    let asked: Request | undefined;
    let complete = (_: Step): void => {};
    const approved = (o: string) => o !== '' && originOf(o) === o && origins.includes(o);
    /** What the shared tab checks, in its order. */
    const admit = ({ action }: Request) => {
      const refuse = (name: string) => {
        throw new ActionError(code(name), '');
      };
      if (!approved(action.case === 'navigate' ? originOf(action.value.url) : page.origin)) refuse('ORIGIN_APPROVAL_REQUIRED');
      const ref = (action.value as { elementRef?: string }).elementRef;
      if (!ref) return;
      const doc = [page, ...iframes.values()].find((d) => d.elements.includes(ref));
      if (!doc) return refuse('INVALID_REQUEST');
      if (!approved(doc.origin)) refuse('ORIGIN_APPROVAL_REQUIRED');
      if (action.case !== 'uploadApprovedFile') return;
      const ids = action.value.fileIds.length ? action.value.fileIds : [action.value.fileId];
      const all = ids.map((id) => approvalOf(files, id));
      if (all.some((f) => !f)) refuse('FILE_NOT_APPROVED');
      if (all.some((f) => !f!.origins.includes(doc.origin))) refuse('FILE_ORIGIN_MISMATCH');
      if (ids.length > 1 && !several.includes(ref)) refuse('INVALID_REQUEST');
    };
    const performer: Performer = {
      async perform(request, run) {
        const { requestId, action } = request;
        asked = request;
        if (action.case === 'listApprovedFiles') return [{ case: 'approvedFiles', value: { nextCursor: action.value.cursor } }];
        admit(request);
        run.touched = true;
        executed.push(requestId);
        return new Promise<Result[]>((resolve, reject) => {
          run.signal.addEventListener('abort', () => reject(new Error('aborted')));
          complete = (step) => {
            const next = step.page_origin ?? (action.case === 'navigate' ? originOf(action.value.url) : undefined);
            if (next !== undefined) [page, iframes] = [{ origin: next, elements: [] }, new Map()];
            if (step.error) reject(new ActionError(code(step.error), ''));
            else resolve([{ case: 'actionOk', value: { targetOrigin: approved(page.origin) ? page.origin : '' } }]);
          };
        });
      },
    };
    const send = (r: Response) => {
      const json = toWireJson(BrowserBridgeResponseSchema, r) as { error?: { message?: string } };
      delete json.error?.message;
      sent.push(json as JsonValue);
    };
    for (const step of c.steps as Step[]) {
      sent = [];
      asked = undefined;
      switch (step.op) {
        case 'open': {
          const { capabilities } = fromJson(BrowserCapabilitiesSchema, { capabilities: c.capabilities });
          const policy = { capabilities, approvedOrigins: c.approved_origins, allowAnyOrigin: false, files: new Map() };
          session = new Stepped(BigInt(step.session_generation!), policy, performer, send, undefined, c.max_waiting);
          break;
        }
        case 'request':
          session?.receive(fromJson(BrowserBridgeRequestSchema, step.request!));
          break;
        case 'start':
          session?.step();
          break;
        case 'complete':
          complete(step);
          break;
        case 'load_iframe':
          iframes.set(step.iframe!, { origin: step.origin!, elements: [] });
          break;
        case 'set_approvals':
          [origins, files] = [step.approved_origins!, approvals(step.files!)];
          break;
        case 'stop':
          session?.end(BrowserErrorCode.CANCELLED);
          break;
        case 'close_target':
          session?.end(BrowserErrorCode.TARGET_CLOSED);
          break;
        case 'disconnect':
          session?.end();
          break;
        default:
          throw new Error(step.op);
      }
      await settle();
      expect(sent, step.op).toEqual(beforeTheHost(step.sends, asked));
    }
    expect(executed).toEqual(c.executed);
    expect(!!session && !session.ended).toBe(c.open);
  });
});
