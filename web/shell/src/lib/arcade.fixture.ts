/** Mock of Combine's promoted list with 1,200 games, for the unit and browser tests. */
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
  fromWireJson,
  ListPromotedWebBundlesRequestSchema,
  ListPromotedWebBundlesResponseSchema,
  PromotedWebBundleSchema,
  toWireJson,
  WebBundleChannelKind,
  WebBundleErrorSchema,
  type PromotedWebBundle,
} from '@workfort/proto';

const FIRST = ['Antler', 'Harbor', 'Copper', 'Midnight', 'Paper', 'Signal', 'Velvet', 'Glacier', 'Ember', 'Orbit', 'Thicket', 'Lantern'];
const SECOND = ['Dash', 'Courier', 'Keep', 'Drift', 'Garden', 'Relay', 'Tactics', 'Rally', 'Depths', 'Workshop'];
const TEAMS = ['Moose Games', 'Night Shift', 'Pixel Foundry', 'North Dock', 'Small Hours', 'Tin Robot', 'Blue Door', 'Long Weekend'];
const CONTROLS = [
  { input: 'Arrow keys', action: 'Move' },
  { input: 'Space', action: 'Jump' },
  { input: 'Mouse', action: 'Aim' },
  { input: 'E', action: 'Use' },
  { input: 'Esc', action: 'Pause' },
];

const pad = (n: number, width: number) => String(n).padStart(width, '0');

/** 1,200 games of 60 teams, in the list's order (by title). Every seventh has no cover. */
export const GAMES: PromotedWebBundle[] = Array.from({ length: 1200 }, (_, i) => {
  const team = i % 60;
  const round = Math.floor(i / 120);
  const title = `${FIRST[i % 12]} ${SECOND[Math.floor(i / 12) % 10]}${round ? ` ${round + 1}` : ''}`;
  const suffix = Math.floor(team / TEAMS.length);
  return create(PromotedWebBundleSchema, {
    promotion: {
      projectId: `prj_${pad(i, 4)}`,
      appId: `app_${pad(i, 4)}`,
      channel: 'live',
      kind: WebBundleChannelKind.RELEASE,
      digest: pad(i, 64),
      revision: 1n,
      sourceSha: pad(i, 40),
      promotedAt: timestampFromDate(new Date(Date.UTC(2026, 11, 20) - i * 3_600_000)),
    },
    launch: {
      entryPoint: 'index.html',
      title,
      cover: i % 7 === 3 ? '' : 'cover.png',
      controls: CONTROLS.slice(0, (i + Math.floor(i / 12)) % (CONTROLS.length + 1)),
    },
    visibility: 'signed_in',
    projectName: title,
    teamId: `team_${pad(team, 2)}`,
    teamDisplayName: `${TEAMS[team % TEAMS.length]}${suffix ? ` ${suffix + 1}` : ''}`,
  });
}).sort((a, b) => {
  const [x, y] = [a.launch!.title, b.launch!.title];
  return x < y ? -1 : x > y ? 1 : a.promotion!.projectId < b.promotion!.projectId ? -1 : 1;
});

/** Answers a promoted list request the way `web_bundle.proto` describes it. */
export function answerPromoted(raw: unknown, games = GAMES): { status: number; body: unknown } {
  const req = fromWireJson(ListPromotedWebBundlesRequestSchema, raw as never);
  if (req.allProjects && req.projectIds.length > 0) {
    return {
      status: 400,
      body: toWireJson(
        WebBundleErrorSchema,
        create(WebBundleErrorSchema, { code: 'invalid_request', message: 'all_projects and project_ids exclude each other' }),
      ),
    };
  }
  const text = req.titleQuery.toLowerCase();
  const matches = games.filter(
    (g) =>
      (req.allProjects || req.projectIds.includes(g.promotion!.projectId)) &&
      (!req.channel || g.promotion!.channel === req.channel) &&
      (req.teamIds.length === 0 || req.teamIds.includes(g.teamId)) &&
      (!text || g.launch!.title.toLowerCase().includes(text) || g.teamDisplayName.toLowerCase().includes(text)),
  );
  const start = req.pageToken ? Number(req.pageToken.slice(1)) : 0;
  const end = start + (req.pageSize || 50);
  return {
    status: 200,
    body: toWireJson(
      ListPromotedWebBundlesResponseSchema,
      create(ListPromotedWebBundlesResponseSchema, {
        bundles: matches.slice(start, end),
        nextPageToken: end < matches.length ? `p${end}` : '',
      }),
    ),
  };
}
