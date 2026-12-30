// SPDX-License-Identifier: Apache-2.0
// Mock save API and game host. Loopback only, state in memory, no real sign-in.
//   scope.localhost      stands in for Scope: creates and forks slots, needs a player name
//   <random>.localhost   one slot: its launch page, its build's files, its own saves only
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkSnapshot, LIMITS, Refused } from './snapshot.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const PORT = Number(process.env.PORT ?? 4180);
const DECLARED = ['saves/'];
const BODY_LIMIT = LIMITS.totalBytes * 2;
const slots = new Map();
const PAGE = { '/': 'launch.html', '/launch.mjs': 'launch.mjs', '/snapshot.mjs': 'snapshot.mjs' };
const BUILD_FILE = /^\/index\.(js|wasm|pck|audio\.worklet\.js|audio\.position\.worklet\.js)$/;
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', wasm: 'application/wasm' };

function newSlot(player, build, files) {
  const id = randomBytes(12).toString('hex');
  const slot = { id, player, build, revs: new Map(), head: null, conflicts: [], uploads: new Map(), down: false, refused: 0 };
  if (files) slot.head = addRev(slot, null, files);
  slots.set(id, slot);
  return slot;
}

function addRev(slot, parent, files) {
  const rev = `r${slot.revs.size + 1}-${randomBytes(4).toString('hex')}`;
  slot.revs.set(rev, { parent, files });
  return rev;
}

// Based on the head: the head moves. Based on a kept conflict copy: that copy moves.
// Anything else: kept as a new conflict copy, and the caller is told (409).
function upload(slot, { id, base, files }) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new Refused('bad upload id');
  if (base !== null && !slot.revs.has(base)) throw new Refused('unknown base revision');
  const seen = slot.uploads.get(id);
  if (seen) return seen; // a retry after a lost answer
  checkSnapshot(files, DECLARED);
  const rev = addRev(slot, base, files.map(({ path, data }) => ({ path, data })));
  let status = 200;
  if (base === slot.head) slot.head = rev;
  else if (slot.conflicts.includes(base)) slot.conflicts[slot.conflicts.indexOf(base)] = rev;
  else {
    slot.conflicts.push(rev);
    status = 409;
  }
  const answer = [status, { rev, head: slot.head }];
  slot.uploads.set(id, answer);
  return answer;
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= BODY_LIMIT) chunks.push(chunk);
  }
  if (size > BODY_LIMIT) throw new Refused('request too large');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {};
  } catch {
    throw new Refused('not JSON');
  }
}

async function slotApi(slot, req, res, url) {
  if (slot.down) return req.socket.destroy();
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return send(res, 403, {});
  if (req.method === 'GET' && url.pathname === '/_save/files') {
    return send(res, 200, { head: slot.head, conflicts: slot.conflicts, declared: DECLARED, build: slot.build });
  }
  if (req.method === 'GET' && url.pathname === '/_save/snapshot') {
    const rev = slot.revs.get(url.searchParams.get('rev'));
    return rev ? send(res, 200, { files: rev.files }) : send(res, 404, {});
  }
  if (req.method === 'POST' && url.pathname === '/_save/snapshot') return send(res, ...upload(slot, await body(req)));
  return send(res, 404, {});
}

async function scopeApi(req, res, url) {
  const player = req.headers['x-player'];
  if (!player) return send(res, 401, {});
  const show = (s) => ({ id: s.id, url: `http://${s.id}.localhost:${PORT}/` });
  const [, , id, action] = url.pathname.split('/');
  if (req.method === 'POST' && !id) return send(res, 200, show(newSlot(player, (await body(req)).build === 'B' ? 'B' : 'A')));
  const slot = slots.get(id);
  if (!slot || slot.player !== player) return send(res, 404, {});
  if (!action) {
    return send(res, 200, { head: slot.head, conflicts: slot.conflicts, refused: slot.refused, revs: Object.fromEntries(slot.revs) });
  }
  const input = await body(req);
  if (action === 'fork') {
    if (!slot.head) return send(res, 409, {});
    return send(res, 200, show(newSlot(player, input.build === 'B' ? 'B' : 'A', slot.revs.get(slot.head).files)));
  }
  if (action === 'down') slot.down = Boolean(input.down);
  // For the tests: a bad snapshot that got past the API's checks somehow.
  if (action === 'plant') slot.head = addRev(slot, slot.head, input.files);
  return send(res, 200, {});
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function sendFile(res, path) {
  const type = TYPES[path.split('.').pop()] ?? 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'content-length': statSync(path).size, 'cache-control': 'no-cache' });
  createReadStream(path).pipe(res);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const name = (req.headers.host ?? '').split('.localhost')[0];
  const slot = slots.get(name);
  try {
    if (url.pathname === '/healthz') return send(res, 200, {});
    if (name === 'scope') return await scopeApi(req, res, url);
    if (!slot) return send(res, 404, {});
    if (url.pathname.startsWith('/_save/')) return await slotApi(slot, req, res, url);
    if (PAGE[url.pathname]) return sendFile(res, here(PAGE[url.pathname]));
    if (BUILD_FILE.test(url.pathname)) return sendFile(res, here(`.build/${slot.build}${url.pathname}`));
    return send(res, 404, {});
  } catch (error) {
    if (!(error instanceof Refused)) console.error(error);
    else if (slot) slot.refused++;
    return send(res, error instanceof Refused ? 422 : 500, { error: error.message });
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`listening on ${PORT}`));
