// SPDX-License-Identifier: Apache-2.0

import { create, type MessageInitShape } from '@bufbuild/protobuf';
import {
  BrowserBridgeResponseSchema,
  BrowserCancelOutcome,
  BrowserCapability,
  BrowserErrorCode,
  BrowserImageFormat,
} from '@workfort/proto';
import { originOf } from './origin';
import type { Policy, Request, Response } from './protocol';

const MAX_WAITING = 32;
/**
 * How many requests one generation can have. Their IDs are never forgotten, as a
 * request must not run twice. After that only `cancel` works, until the desktop app
 * starts a new generation.
 */
const MAX_REQUESTS = 100_000;
const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMER = 2 ** 31 - 1;
const MAX_SIDE = 8192;
const MAX_PICTURE = 32 * 1024 * 1024;

/** A refusal or a failure, for the agent. Never has a full URL or text of the page. */
export class ActionError extends Error {
  constructor(
    readonly code: BrowserErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type Result = NonNullable<MessageInitShape<typeof BrowserBridgeResponseSchema>['result']>;

/** One action while it runs. */
export interface Run {
  readonly signal: AbortSignal;
  /** Set right before the first step that can change the page. */
  touched: boolean;
}

export interface Performer {
  /**
   * Does one action and gives its answers, of which the last is terminal. Once the
   * signal is aborted it starts nothing more on the page and rejects soon.
   */
  perform(request: Request, run: Run): Promise<Result[]>;
}

interface Task {
  request: Request;
  state: 'waiting' | 'running' | 'ended';
  run?: Run & { abort: AbortController };
}

const CAPABILITY: Partial<Record<NonNullable<Request['action']['case']>, BrowserCapability>> = {
  snapshot: BrowserCapability.SNAPSHOT,
  screenshot: BrowserCapability.SCREENSHOT,
  navigate: BrowserCapability.NAVIGATE,
  click: BrowserCapability.CLICK,
  type: BrowserCapability.TYPE,
  select: BrowserCapability.SELECT,
  scroll: BrowserCapability.SCROLL,
  uploadApprovedFile: BrowserCapability.UPLOAD_APPROVED_FILE,
  wait: BrowserCapability.WAIT,
  listApprovedFiles: BrowserCapability.UPLOAD_APPROVED_FILE,
};

/** Refuses what no page could make valid. */
function valid({ action }: Request): boolean {
  switch (action.case) {
    case 'getCapabilities':
    case 'snapshot':
    case 'scroll':
    case 'listApprovedFiles':
      return true;
    case 'screenshot': {
      const { format, maxWidth, maxHeight, maxBytes } = action.value;
      return BrowserImageFormat[format] !== undefined && maxWidth <= MAX_SIDE && maxHeight <= MAX_SIDE && maxBytes <= MAX_PICTURE;
    }
    case 'navigate':
      return originOf(action.value.url) !== '';
    case 'click':
    case 'type':
    case 'select':
      return action.value.elementRef !== '';
    case 'uploadApprovedFile':
      return action.value.elementRef !== '' && (action.value.fileId !== '') !== action.value.fileIds.length > 0;
    case 'wait':
      return action.value.until.case !== undefined && !!action.value.until.value;
    case 'cancel':
      return action.value.targetRequestId !== '';
    default:
      return false;
  }
}

/**
 * One session_generation: the requests of one agent stream for the shared tab.
 * Nothing in it survives its end, and nothing runs twice.
 */
export class Session {
  /** Every request_id so far. Null is for what no cancel finds. */
  private readonly tasks = new Map<string, Task | 'ended' | null>();
  private waiting: Task[] = [];
  private running: Task | null = null;
  /** The last action hasn't let go of the page yet. */
  private busy = false;
  private over = false;

  constructor(
    readonly generation: bigint,
    /** What the user allows now; it can change. */
    public policy: Policy,
    private readonly performer: Performer,
    private readonly send: (r: Response) => void,
    /** The session ended by itself: the desktop app broke a rule. */
    private readonly failed: () => void = () => {},
    private readonly maxWaiting = MAX_WAITING,
  ) {}

  get ended(): boolean {
    return this.over;
  }

  receive(request: Request): void {
    if (this.over) return;
    const { requestId: id, action } = request;
    const bytes = new TextEncoder().encode(id).length;
    if (bytes === 0 || bytes > 128 || this.tasks.has(id)) {
      this.end(BrowserErrorCode.INVALID_REQUEST, 'A request_id is empty, too long or used already.');
      this.failed();
      return;
    }
    const full = this.tasks.size >= MAX_REQUESTS;
    if (!full) this.tasks.set(id, null);
    if (request.sessionGeneration !== this.generation) {
      this.refuse(id, BrowserErrorCode.STALE_SESSION_GENERATION, 'This is not the current session.');
    } else if (!valid(request)) {
      if (!full) this.tasks.set(id, 'ended');
      this.refuse(id, BrowserErrorCode.INVALID_REQUEST, 'The request is not valid.');
    } else if (action.case === 'getCapabilities') {
      this.answer(id, { case: 'capabilities', value: { capabilities: this.policy.capabilities } });
    } else if (action.case === 'cancel') {
      const target = action.value.targetRequestId;
      this.answer(id, { case: 'cancelResult', value: { targetRequestId: target, outcome: this.cancel(target) } });
    } else if (full || this.waiting.length >= this.maxWaiting) {
      if (!full) this.tasks.set(id, 'ended');
      this.refuse(id, BrowserErrorCode.QUEUE_FULL, 'Too many actions wait already.');
    } else {
      const task: Task = { request, state: 'waiting' };
      this.tasks.set(id, task);
      this.waiting.push(task);
      this.next();
    }
  }

  /**
   * Ends everything at once: the running action, all that wait, and the session.
   * Without a code nobody is there to be told.
   */
  end(code?: BrowserErrorCode, message = ''): void {
    if (this.over) return;
    this.over = true;
    const { running, waiting } = this;
    this.running = null;
    this.waiting = [];
    for (const task of running ? [running, ...waiting] : waiting) {
      this.interrupt(task);
      if (code !== undefined && code !== BrowserErrorCode.INVALID_REQUEST) this.fail(task, code, message);
    }
    if (code !== undefined) this.answer('', { case: 'error', value: { code, message } });
  }

  private cancel(id: string): BrowserCancelOutcome {
    const task = this.tasks.get(id);
    if (!task) return BrowserCancelOutcome.NOT_FOUND;
    if (task === 'ended') return BrowserCancelOutcome.ALREADY_COMPLETED;
    const began = task.state === 'running';
    if (began) this.running = null;
    else this.waiting = this.waiting.filter((t) => t !== task);
    this.interrupt(task);
    this.fail(task, BrowserErrorCode.CANCELLED, 'Cancelled on request.');
    return began ? BrowserCancelOutcome.CANCELLED_IN_FLIGHT : BrowserCancelOutcome.CANCELLED_BEFORE_EXECUTION;
  }

  /** Forgets the request, but never its ID. */
  private finish(task: Task): void {
    task.state = 'ended';
    this.tasks.set(task.request.requestId, 'ended');
  }

  private interrupt(task: Task): void {
    this.finish(task);
    task.run?.abort.abort();
  }

  private fail(task: Task, code: BrowserErrorCode, message: string): void {
    this.answer(task.request.requestId, { case: 'error', value: { code, message, notExecuted: !task.run?.touched } });
  }

  private refuse(id: string, code: BrowserErrorCode, message: string): void {
    this.answer(id, { case: 'error', value: { code, message, notExecuted: true } });
  }

  private answer(requestId: string, result: Result): void {
    this.send(create(BrowserBridgeResponseSchema, { requestId, sessionGeneration: this.generation, result }));
  }

  protected next(): void {
    if (this.busy || this.over) return;
    const task = this.waiting.shift();
    if (task) void this.start(task);
  }

  private async start(task: Task): Promise<void> {
    const { request } = task;
    const abort = new AbortController();
    const run = { abort, signal: abort.signal, touched: false };
    task.run = run;
    task.state = 'running';
    this.running = task;
    this.busy = true;
    const timer = setTimeout(
      () => {
        if (task.state !== 'running') return;
        this.running = null;
        this.interrupt(task);
        this.fail(task, BrowserErrorCode.TIMEOUT, 'The action took too long.');
      },
      Math.min(request.timeoutMs || DEFAULT_TIMEOUT, MAX_TIMER),
    );
    let results: Result[] = [];
    let error: ActionError | undefined;
    try {
      const needs = request.action.case && CAPABILITY[request.action.case];
      if (!needs || !this.policy.capabilities.includes(needs)) {
        throw new ActionError(BrowserErrorCode.CAPABILITY_DENIED, 'The user does not allow this kind of action.');
      }
      results = await this.performer.perform(request, run);
    } catch (e) {
      error = e instanceof ActionError ? e : new ActionError(BrowserErrorCode.INVALID_REQUEST, 'The browser could not do this.');
    }
    clearTimeout(timer);
    this.busy = false;
    // Otherwise a cancel, a timeout or the end came first, and has answered.
    if (task.state === 'running') {
      this.running = null;
      this.finish(task);
      if (error) this.fail(task, error.code, error.message);
      else for (const result of results) this.answer(request.requestId, result);
    }
    this.next();
  }
}
