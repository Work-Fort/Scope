/**
 * Mock Combine and Flow for one game with a long history: 1,200 builds, two
 * releases waiting for the user among 40 approvals for other things.
 */
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
  ApproveWorkItemRequestSchema,
  fromWireJson,
  GetWebBundleVisibilityResponseSchema,
  ItemGateSchema,
  ListWebBundleBuildsResponseSchema,
  SearchWorkItemsResponseSchema,
  SetWebBundleVisibilityRequestSchema,
  SetWebBundleVisibilityResponseSchema,
  toWireJson,
  WebBundleChannelKind,
  WebBundleErrorSchema,
  WebBundlePromotionSchema,
  type PromotedWebBundle,
  type WorkItemRow,
  WorkItemRowSchema,
} from '@workfort/proto';
import { answerPromoted, GAMES } from './arcade.fixture';

export const GAME = GAMES[0];
export const APP = { projectId: GAME.promotion!.projectId, appId: GAME.promotion!.appId };
export const COMBINE = '/forts/home/api/combine/api/v1/bundles';
export const FLOW = '/forts/home/api/flow/v1';

/** Stable hex text that looks like a hash. */
function hex(seed: number, length: number): string {
  let x = (seed + 1) * 2654435761;
  let out = '';
  while (out.length < length) {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    out += x.toString(16).padStart(8, '0');
  }
  return out.slice(0, length);
}

export interface MockBuild { sourceSha: string; digest: string; jobId: string; uploadedAt: Date }
/** Newest first. */
export const BUILDS: MockBuild[] = Array.from({ length: 1200 }, (_, i) => ({
  sourceSha: hex(i, 40),
  digest: hex(i + 50_000, 64),
  jobId: `job_${1200 - i}`,
  uploadedAt: new Date(Date.UTC(2026, 11, 23, 15) - i * 5 * 3_600_000),
}));

interface Waiting { build: MockBuild; channel: string; prior: number; subject: number }
interface Answer { status: number; body: unknown }

export class MockFort {
  mayBuild = true;
  mayApprove = true;
  canChange = true;
  /** Who can play, by channel; "team" when nobody set it. */
  visibility: Record<string, string> = {};
  /** What each channel is for. A channel without one answers no kind, as an older Combine does. */
  kinds: Record<string, WebBundleChannelKind | undefined> = {
    live: WebBundleChannelKind.RELEASE,
    preview: WebBundleChannelKind.TEST,
  };
  /** Channel to live build and revision. */
  live: Record<string, { build: MockBuild; revision: number }> = {
    live: { build: BUILDS[4], revision: 412 },
    preview: { build: BUILDS[1], revision: 890 },
  };
  waiting: Record<string, Waiting> = {
    wi_promote: { build: BUILDS[0], channel: 'live', prior: 412, subject: 1 },
    wi_rollback: { build: BUILDS[700], channel: 'live', prior: 412, subject: 2 },
  };
  /** Approvals for other things; Flow's filters leave them out. */
  others = 40;
  /** More waiting releases of this game. */
  moreReleases = 0;
  /** Changes a row of Flow's item search before it is sent. */
  editRow: (row: WorkItemRow) => void = () => {};
  /** The query of each item search. */
  searches: URLSearchParams[] = [];
  /** Answers instead of the usual ones, by `METHOD path`. */
  override: Record<string, Answer> = {};
  approvals: { item: string; body: any }[] = [];
  requests: string[] = [];

  /** Someone else's release goes live. */
  release(channel: string, build: MockBuild) {
    this.live[channel] = { build, revision: this.live[channel].revision + 1 };
  }

  channels(): PromotedWebBundle[] {
    return Object.entries(this.live).map(([channel, l]) => ({
      ...GAME,
      visibility: this.visibility[channel] ?? 'team',
      promotion: this.promotion(channel, l),
    }));
  }

  private promotion(channel: string, l: { build: MockBuild; revision: number }) {
    return create(WebBundlePromotionSchema, {
      ...APP,
      channel,
      digest: l.build.digest,
      sourceSha: l.build.sourceSha,
      revision: BigInt(l.revision),
      kind: this.kinds[channel],
      promotedAt: timestampFromDate(new Date(Date.UTC(2026, 11, 22, 18))),
    });
  }

  private error(status: number, code: string): Answer {
    return { status, body: toWireJson(WebBundleErrorSchema, create(WebBundleErrorSchema, { code, message: code })) };
  }

  /** Null for a request it doesn't know. */
  answer(method: string, url: string, body?: any): Answer | null {
    const { pathname: path, searchParams: query } = new URL(url, 'http://fort.test');
    this.requests.push(`${method} ${path}`);
    const set = this.override[`${method} ${path}`];
    if (set) return set;
    const app = `${APP.projectId}/${APP.appId}`;

    if (method === 'POST' && path === `${COMBINE}/promoted`) {
      return answerPromoted(body, body.project_ids ? [...this.channels(), ...GAMES.slice(1)] : GAMES);
    }
    if (path === `${COMBINE}/builds/${app}`) {
      if (!this.mayBuild) return this.error(404, 'not_found');
      const start = Number((query.get('page_token') ?? 'p0').slice(1));
      const end = start + Number(query.get('page_size') ?? 50);
      const page = create(ListWebBundleBuildsResponseSchema, {
        builds: BUILDS.slice(start, end).map((b) => ({
          receipt: { ...APP, sourceSha: b.sourceSha, digest: b.digest, jobId: b.jobId, uploadedAt: timestampFromDate(b.uploadedAt) },
          liveChannels: Object.keys(this.live).filter((c) => this.live[c].build === b),
        })),
        nextPageToken: end < BUILDS.length ? `p${end}` : '',
      });
      return { status: 200, body: toWireJson(ListWebBundleBuildsResponseSchema, page) };
    }
    const channel = path.split('/').at(-1)!;
    if (path === `${COMBINE}/promotions/${app}/${channel}`) {
      const l = this.live[channel];
      return l
        ? { status: 200, body: toWireJson(WebBundlePromotionSchema, this.promotion(channel, l)) }
        : this.error(404, 'not_promoted');
    }
    const visibility = (c: string) => ({
      visibility: { ...APP, channel: c, visibility: this.visibility[c] ?? 'team', kind: this.kinds[c], canChange: this.canChange },
    });
    if (path === `${COMBINE}/visibility/${app}/${channel}`) {
      return { status: 200, body: toWireJson(GetWebBundleVisibilityResponseSchema, create(GetWebBundleVisibilityResponseSchema, visibility(channel))) };
    }
    if (method === 'POST' && path === `${COMBINE}/visibility`) {
      const req = fromWireJson(SetWebBundleVisibilityRequestSchema, body);
      const kind = req.kind || this.kinds[req.channel];
      if (kind === WebBundleChannelKind.TEST && req.visibility === 'signed_in') return this.error(409, 'test_channel');
      this.visibility[req.channel] = req.visibility;
      this.kinds[req.channel] = kind;
      return { status: 200, body: toWireJson(SetWebBundleVisibilityResponseSchema, create(SetWebBundleVisibilityResponseSchema, visibility(req.channel))) };
    }

    if (path === `${FLOW}/items`) {
      this.searches.push(query);
      const mine = [`project_id:${APP.projectId}`, `app_id:${APP.appId}`];
      const found: [string, Waiting | null][] = this.mayApprove
        ? [
            ...Array.from({ length: this.others }, (_, i): [string, null] => [`wi_other${i}`, null]),
            ...Object.entries(this.waiting),
            ...Array.from({ length: this.moreReleases }, (_, i): [string, Waiting] => [
              `wi_more${i}`, { build: BUILDS[10 + i], channel: 'live', prior: 412, subject: 1000 + i },
            ]),
          ]
        : [];
      // As Flow does: other kinds and other apps' releases never match.
      const filtered = query.get('subject_kind') === 'web-bundle-release' && mine.every((m) => query.getAll('subject_action').includes(m));
      const matches = filtered ? found.filter(([, w]) => w) : found;
      const withSubject = query.getAll('include').includes('subject');
      const items = matches.slice(0, Number(query.get('limit') ?? 15)).map(([id, w]) => {
        const row = create(WorkItemRowSchema, {
          id, title: `Release ${GAME.launch!.title}`, stepType: 'gate', isTerminal: false,
          subject: withSubject && w ? this.gate(w).subject : undefined,
        });
        this.editRow(row);
        return row;
      });
      return { status: 200, body: toWireJson(SearchWorkItemsResponseSchema, create(SearchWorkItemsResponseSchema, { items, total: matches.length })) };
    }
    const [, item, action] = /\/items\/([^/]+)\/(gate|approve)$/.exec(path) ?? [];
    const w = this.waiting[item];
    if (action === 'gate') {
      const gate = w ? this.gate(w) : create(ItemGateSchema, {});
      return { status: 200, body: toWireJson(ItemGateSchema, gate) };
    }
    if (action === 'approve') {
      this.approvals.push({ item, body });
      if (!w) return { status: 422, body: { title: 'Unprocessable Entity' } };
      if (fromWireJson(ApproveWorkItemRequestSchema, body).subjectDigest !== hex(w.subject, 64)) return { status: 409, body: { title: 'Conflict' } };
      if (this.live[w.channel].revision !== w.prior) {
        // As Flow does: back at the gate with a new subject.
        w.prior = this.live[w.channel].revision;
        w.subject += 100;
        return { status: 409, body: { title: 'Conflict' } };
      }
      delete this.waiting[item];
      this.release(w.channel, w.build);
      return { status: 200, body: { id: item } };
    }
    return null;
  }

  private gate(w: Waiting) {
    return create(ItemGateSchema, {
      canApprove: this.mayApprove,
      canReject: this.mayApprove,
      subject: {
        kind: 'web-bundle-release',
        ref: w.build.sourceSha,
        digest: hex(w.subject, 64),
        details: [
          { key: 'destination', label: 'Destination', value: `${APP.projectId} / ${APP.appId}` },
          { key: 'channel', label: 'Channel', value: w.channel },
          { key: 'artifact_digest', label: 'Bundle digest', value: w.build.digest },
          { key: 'expected_prior_revision', label: 'Replaces revision', value: String(w.prior) },
        ],
      },
    });
  }
}
