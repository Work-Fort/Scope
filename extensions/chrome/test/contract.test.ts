// SPDX-License-Identifier: Apache-2.0

// The cases of workfort.scope.v1 itself, against this extension's session.
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { BrowserBridgeRequestSchema, BrowserBridgeResponseSchema, BrowserCapabilitiesSchema, BrowserErrorCode, toWireJson } from '@workfort/proto';
import { describe, expect, it } from 'vitest';
import { originOf } from '../src/origin';
import { decodeHostMessage, type Response } from '../src/protocol';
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
  sends: JsonValue[];
}

describe('sessions', () => {
  it.each(vectors.sessions)('$id', async (c) => {
    let sent: JsonValue[] = [];
    let session: Stepped | null = null;
    let page = c.page_origin;
    const executed: string[] = [];
    let complete = (_: Step): void => {};
    const approved = (o: string) => c.approved_origins.includes(o);
    const performer: Performer = {
      async perform({ requestId, action }, run) {
        if (!approved(action.case === 'navigate' ? originOf(action.value.url) : page)) {
          throw new ActionError(BrowserErrorCode.ORIGIN_APPROVAL_REQUIRED, '');
        }
        run.touched = true;
        executed.push(requestId);
        return new Promise<Result[]>((resolve, reject) => {
          run.signal.addEventListener('abort', () => reject(new Error('aborted')));
          complete = (step) => {
            page = step.page_origin ?? (action.case === 'navigate' ? originOf(action.value.url) : page);
            if (step.error) reject(new ActionError(code(step.error), ''));
            else resolve([{ case: 'actionOk', value: { targetOrigin: approved(page) ? page : '' } }]);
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
      expect(sent, step.op).toEqual(step.sends);
    }
    expect(executed).toEqual(c.executed);
    expect(!!session && !session.ended).toBe(c.open);
  });
});
