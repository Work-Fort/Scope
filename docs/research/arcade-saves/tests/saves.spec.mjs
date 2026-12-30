// SPDX-License-Identifier: Apache-2.0
import { test as base, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SAVE = 'saves/counter.json';
const b64 = (text) => Buffer.from(text).toString('base64');

/** Scope's side: what the player does outside the game. */
const test = base.extend({
  scope: async ({ request }, use) => {
    const call = async (method, path, player, data) => {
      const response = await request.fetch(`http://127.0.0.1:4180/slots${path}`, {
        method, data, headers: { host: 'scope.localhost:4180', 'x-player': player },
      });
      expect(response.status(), `${method} ${path}`).toBe(200);
      return response.json();
    };
    await use({
      create: (build, player = 'ann') => call('POST', '', player, { build }),
      fork: (slot, build) => call('POST', `/${slot.id}/fork`, 'ann', { build }),
      down: (slot, down) => call('POST', `/${slot.id}/down`, 'ann', { down }),
      plant: (slot, files) => call('POST', `/${slot.id}/plant`, 'ann', { files }),
      async saves(slot, player = 'ann') {
        const state = await call('GET', `/${slot.id}`, player);
        const read = (rev) => {
          const file = state.revs[rev]?.files.find(({ path }) => path === SAVE);
          return file && JSON.parse(Buffer.from(file.data, 'base64').toString());
        };
        return { ...state, count: read(state.head)?.count, by: read(state.head)?.by, kept: state.conflicts.map((rev) => read(rev).count) };
      },
    });
  },
  /** A new device: a browser profile with nothing in it. */
  device: async ({ browser }, use) => {
    const contexts = [];
    await use(async () => {
      const context = await browser.newContext();
      contexts.push(context);
      return context;
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

const events = (page, name) => page.evaluate((n) => window.probe.events.filter((e) => e.event === n), name);
const seen = (page, name, count = 1) =>
  expect.poll(async () => (await events(page, name)).length, { message: name, timeout: 20_000 }).toBeGreaterThanOrEqual(count);

/** Opens a slot's launch page and waits until the game has looked for its save. */
async function play(context, slot) {
  const page = await context.newPage();
  await page.goto(slot.url);
  await seen(page, 'engine-started');
  const loads = async () => (await Promise.all(['game-loaded', 'game-no-save', 'game-unreadable'].map((n) => events(page, n)))).flat();
  await expect.poll(async () => (await loads()).length).toBe(1);
  return { page, loaded: (await loads())[0] };
}

/** Presses the key a player would press, and waits until the game has closed its file. */
async function press(page, key = 'Space', event = 'game-saved') {
  const before = (await events(page, event)).length;
  await page.locator('#canvas').focus();
  await page.keyboard.press(key, { delay: 60 });
  await seen(page, event, before + 1);
}
const text = (page) => page.locator('#status');

test('1 a save is uploaded while the game runs, and another device loads it', async ({ scope, device }, info) => {
  const slot = await scope.create('A');
  const { page, loaded } = await play(await device(), slot);
  expect(loaded.event).toBe('game-no-save');
  const [found, answered] = [[], []]; // ms after the game closed its file
  for (let n = 1; n <= 5; n++) {
    await press(page);
    await seen(page, 'uploaded', n);
    const [saved, change, uploaded] = await Promise.all(['game-saved', 'change-seen', 'uploaded'].map((name) => events(page, name)));
    found.push(Math.round(change[n - 1].t - saved[n - 1].t));
    answered.push(Math.round(uploaded[n - 1].t - saved[n - 1].t));
  }
  expect(await scope.saves(slot)).toMatchObject({ count: 5, by: 'A', conflicts: [] });
  expect(await events(page, 'game-saved')).toHaveLength(5);
  console.log(`DELAY ${info.project.name} ms after the save: found ${found.join(' ')}, uploaded ${answered.join(' ')}`);

  const other = await play(await device(), slot);
  expect(other.loaded).toMatchObject({ event: 'game-loaded', count: 5, by: 'A' });
});

test('2 a fork loads in build B and changes, and the save in A stays the same', async ({ scope, device }) => {
  const a = await scope.create('A');
  const context = await device();
  const first = await play(context, a);
  await press(first.page);
  await seen(first.page, 'uploaded');
  await first.page.close();

  const b = await scope.fork(a, 'B');
  expect(new URL(b.url).host).not.toBe(new URL(a.url).host);
  const second = await play(context, b);
  expect(second.loaded).toMatchObject({ event: 'game-loaded', build: 'B', count: 1, by: 'A' });
  await press(second.page);
  await seen(second.page, 'uploaded');
  expect(await scope.saves(b)).toMatchObject({ count: 11, by: 'B' });
  expect(await scope.saves(a)).toMatchObject({ count: 1, by: 'A' });
  const again = await play(context, a);
  expect(again.loaded).toMatchObject({ event: 'game-loaded', build: 'A', count: 1, by: 'A' });
});

test('3 a save survives a browser restart, and one made while the API was down is uploaded next time', async ({ scope, playwright, browserName }, info) => {
  const slot = await scope.create('A');
  const profile = await mkdtemp(join(tmpdir(), 'arcade-saves-'));
  const start = () => playwright[browserName].launchPersistentContext(profile, info.project.use.launchOptions);
  let context = await start();
  try {
    const first = await play(context, slot);
    await press(first.page);
    await seen(first.page, 'uploaded');
    await scope.down(slot, true);
    await press(first.page);
    await expect(text(first.page)).toHaveText(/kept on this device/);
    await context.close();
    expect(await scope.saves(slot)).toMatchObject({ count: 1 });

    context = await start(); // still down: the game must open with the newer save
    const offline = await play(context, slot);
    expect(offline.loaded).toMatchObject({ event: 'game-loaded', count: 2 });
    await context.close();

    await scope.down(slot, false);
    context = await start();
    const online = await play(context, slot);
    expect(online.loaded).toMatchObject({ event: 'game-loaded', count: 2 });
    await expect.poll(async () => (await scope.saves(slot)).count).toBe(2);
    expect((await scope.saves(slot)).conflicts).toEqual([]);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test('4 two devices save from the same revision: both saves are kept and the second is told', async ({ scope, device }) => {
  const slot = await scope.create('A');
  const seed = await play(await device(), slot);
  await press(seed.page);
  await seen(seed.page, 'uploaded');
  await seed.page.close();

  const phoneContext = await device();
  const phone = await play(phoneContext, slot);
  const laptop = await play(await device(), slot);
  await press(phone.page);
  await seen(phone.page, 'uploaded');
  await press(laptop.page);
  await seen(laptop.page, 'uploaded');
  await press(laptop.page); // goes on in its own copy, without another conflict
  await seen(laptop.page, 'uploaded', 2);
  await expect(text(phone.page)).toHaveText('save uploaded');
  expect((await events(laptop.page, 'status')).filter((e) => e.text.startsWith('conflict'))).toHaveLength(1);
  expect(await scope.saves(slot)).toMatchObject({ count: 2, kept: [3] });

  await phone.page.close();
  const reopened = await play(phoneContext, slot);
  expect(reopened.loaded).toMatchObject({ count: 2 });
});

test('5a only declared save paths are uploaded, and other files stay on the device', async ({ scope, device }) => {
  const slot = await scope.create('A');
  const context = await device();
  const { page } = await play(context, slot);
  await press(page, 'KeyU', 'game-wrote-undeclared');
  await press(page);
  await seen(page, 'uploaded');
  const state = await scope.saves(slot);
  const paths = Object.values(state.revs).flatMap(({ files }) => files.map(({ path }) => path));
  expect(new Set(paths)).toEqual(new Set([SAVE]));
  const stored = await page.evaluate(() => new Promise((resolve) => {
    indexedDB.open('/userfs').onsuccess = ({ target }) => {
      target.result.transaction('FILE_DATA').objectStore('FILE_DATA').getAllKeys().onsuccess = (e) => resolve(e.target.result);
    };
  }));
  expect(stored.filter((key) => key.endsWith('/device-settings.cfg'))).toHaveLength(1);
});

test('5b the save API refuses bad snapshots', async ({ scope, request }) => {
  const slot = await scope.create('A');
  const host = new URL(slot.url).host;
  let n = 0;
  const post = async (data, headers = {}) => (await request.fetch('http://127.0.0.1:4180/_save/snapshot', {
    method: 'POST', headers: { host, ...headers }, data: typeof data === 'string' ? data : JSON.stringify({ id: (++n).toString(16).padStart(32, '0'), base: null, ...data }),
  })).status();
  const file = (path, data = 'AAAA') => ({ path, data });
  const bad = {
    'undeclared path': [file('device-settings.cfg')],
    'path that climbs out': [file('saves/../../x')],
    'absolute path': [file('/saves/x')],
    'same path twice': [file(SAVE), file(SAVE)],
    'file that is also a folder': [file('saves/a'), file('saves/a/b')],
    'not base64': [file(SAVE, '***')],
    'file too large': [file(SAVE, 'A'.repeat(400_000))],
    'too many files': Array.from({ length: 65 }, (_, i) => file(`saves/${i}`)),
    'snapshot too large': Array.from({ length: 5 }, (_, i) => file(`saves/${i}`, 'A'.repeat(340_000))),
    'no file list': 'saves',
  };
  for (const [name, files] of Object.entries(bad)) expect(await post({ files }), name).toBe(422);
  expect(await post('{"id":'), 'broken JSON').toBe(422);
  expect(await post(`"${'A'.repeat(3_000_000)}"`), 'request too large').toBe(422);
  expect(await post({ files: [file(SAVE)], base: 'r9-unknown' }), 'unknown base').toBe(422);
  expect(await post({ files: [file(SAVE)] }, { origin: 'http://other.localhost:4180' }), 'another slot’s page').toBe(403);
  expect((await scope.saves(slot)).revs).toEqual({});
  const good = { id: 'f'.repeat(32), files: [file(SAVE, b64('{"count":1}'))] };
  expect(await post(good)).toBe(200);
  expect(await post(good), 'a retry is not a conflict').toBe(200);
  expect(Object.keys((await scope.saves(slot)).revs)).toHaveLength(1);
});

test('5c the launch page refuses a bad snapshot and does not start the game', async ({ scope, device }) => {
  const context = await device();
  const bad = {
    'not a declared': [{ path: 'other.cfg', data: 'AAAA' }],
    'too large': [{ path: SAVE, data: 'A'.repeat(400_000) }],
    'not base64': [{ path: SAVE, data: '***' }],
  };
  for (const [reason, files] of Object.entries(bad)) {
    const slot = await scope.create('A');
    await scope.plant(slot, files);
    const page = await context.newPage();
    await page.goto(slot.url);
    await expect(text(page)).toHaveText(new RegExp(`save refused: .*${reason}`));
    expect(await events(page, 'engine-start')).toHaveLength(0);
    await page.close();
  }
});

test('6a a save that build B cannot read fails safely', async ({ scope, device }) => {
  const a = await scope.create('A');
  await scope.plant(a, [{ path: SAVE, data: b64('{"format":9,"count":7,"by":"A"}') }]);
  const b = await scope.fork(a, 'B');
  const { page, loaded } = await play(await device(), b);
  expect(loaded).toMatchObject({ event: 'game-unreadable', build: 'B', count: 0 });
  const before = await scope.saves(b);
  await press(page, 'Space', 'game-refused-to-overwrite'); // still running, still answering keys
  await page.waitForTimeout(1500); // six polls: time enough for a wrong upload
  expect(await scope.saves(b)).toEqual(before);
  expect(await scope.saves(a)).toMatchObject({ count: 7 });
});

test('6b two players have different addresses and saves for the same build', async ({ scope, device }) => {
  const [ann, bob] = [await scope.create('A', 'ann'), await scope.create('A', 'bob')];
  expect(new URL(ann.url).host).not.toBe(new URL(bob.url).host);
  const context = await device(); // one shared browser
  const first = await play(context, ann);
  await press(first.page);
  await seen(first.page, 'uploaded');
  await first.page.close();
  const second = await play(context, bob);
  expect(second.loaded.event).toBe('game-no-save');
  expect((await scope.saves(bob, 'bob')).head).toBeNull();
  const reach = await second.page.evaluate((url) => fetch(`${url}_save/files`).then(() => 'read', () => 'blocked'), ann.url);
  expect(reach).toBe('blocked');
});
