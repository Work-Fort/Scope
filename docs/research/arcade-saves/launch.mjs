// SPDX-License-Identifier: Apache-2.0
// The launch page: puts the slot's save where Redot 26.3 reads user:// from, starts
// the unchanged game, then watches that storage and uploads what the game saved.
import { checkSnapshot, isDeclared, Refused } from './snapshot.mjs';

// Redot 26.3 web storage layout (Emscripten IDBFS). Not a public API: pin the engine.
const USERFS = { name: '/userfs', version: 21, store: 'FILE_DATA', index: 'timestamp' };
const USER_DIRS = '/userfs/redot/app_userdata/Arcade Save Probe'; // from the project's name
const FILE_MODE = 0o100666;
const DIR_MODE = 0o40775;
const POLL_MS = 250;
const RETRY_MS = 2000;

const events = [];
window.probe = { events };
function report(event, extra = {}) {
  events.push({ event, t: performance.timeOrigin + performance.now(), ...extra });
}
function status(text) {
  document.getElementById('status').textContent = text;
  report('status', { text });
}

// --- IndexedDB -------------------------------------------------------------------
const wait = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const finished = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = tx.onerror = () => reject(tx.error);
});
function open(name, version, upgrade) {
  const request = indexedDB.open(name, version);
  request.onupgradeneeded = () => upgrade(request.result);
  return wait(request);
}
const userfs = await open(USERFS.name, USERFS.version, (db) => {
  db.createObjectStore(USERFS.store).createIndex(USERFS.index, USERFS.index, { unique: false });
});
const own = await open('arcade-sync', 1, (db) => db.createObjectStore('kv'));

// base: the revision this device's files come from. synced: those files.
// pending: an upload without an answer yet, kept with its id so a retry is the same upload.
const loadState = () => wait(own.transaction('kv').objectStore('kv').get('state'));
async function saveState() {
  const tx = own.transaction('kv', 'readwrite');
  tx.objectStore('kv').put(state, 'state');
  await finished(tx);
}

const toBase64 = (bytes) => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};
const fromBase64 = (data) => Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
const inUserDir = () => IDBKeyRange.bound(`${USER_DIRS}/`, `${USER_DIRS}/\uffff`);

/** The declared save files. One transaction, so never half of an engine copy. */
async function readSaves() {
  const store = userfs.transaction(USERFS.store).objectStore(USERFS.store);
  const [keys, entries] = await Promise.all([wait(store.getAllKeys(inUserDir())), wait(store.getAll(inUserDir()))]);
  return keys
    .map((key, i) => ({ path: key.slice(USER_DIRS.length + 1), bytes: entries[i].contents }))
    .filter(({ path, bytes }) => bytes && isDeclared(path, declared))
    .map(({ path, bytes }) => ({ path, data: toBase64(bytes) }));
}

/** Replaces the declared save files, and leaves the game's other files alone. */
async function writeSaves(files) {
  const tx = userfs.transaction(USERFS.store, 'readwrite');
  const store = tx.objectStore(USERFS.store);
  const done = finished(tx);
  const keys = new Set(await wait(store.getAllKeys()));
  for (const key of keys) {
    const path = key.slice(USER_DIRS.length + 1);
    if (!key.startsWith(`${USER_DIRS}/`) || !isDeclared(path, declared)) continue;
    const entry = await wait(store.get(key));
    if (entry.contents) store.delete(key);
  }
  const timestamp = new Date();
  for (const { path, data } of files) {
    const full = `${USER_DIRS}/${path}`;
    for (let i = full.indexOf('/', USERFS.name.length + 1); i > 0; i = full.indexOf('/', i + 1)) {
      const dir = full.slice(0, i);
      if (!keys.has(dir)) store.put({ timestamp, mode: DIR_MODE }, dir);
      keys.add(dir);
    }
    store.put({ timestamp, mode: FILE_MODE, contents: fromBase64(data) }, full);
  }
  await done;
}

const sameFiles = (a, b) => {
  const key = (files) => JSON.stringify(files.map(({ path, data }) => [path, data]).sort());
  return key(a) === key(b);
};

// --- Save API --------------------------------------------------------------------
async function api(path, init) {
  const response = await fetch(`/_save/${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
  if (response.status >= 500) throw new Error(`save API: ${response.status}`);
  return { code: response.status, ...(await response.json()) };
}

let declared = ['saves/'];
let state = (await loadState()) ?? { base: null, synced: [], pending: null, fresh: true };
let refused = null;
let busy = false;

/** Uploads until the server has what this device has. False: try again later. */
async function sync() {
  if (busy) return true;
  busy = true;
  try {
    for (;;) {
      if (!state.pending) {
        const files = await readSaves();
        if (sameFiles(files, state.synced) || (refused && sameFiles(files, refused))) return true;
        report('change-seen');
        try {
          checkSnapshot(files, declared);
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          refused = files;
          status(`not uploaded: ${error.message}`);
          return true;
        }
        const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
        state = { base: state.base, synced: state.synced, pending: { id, base: state.base, files } };
        await saveState();
      }
      const { pending } = state;
      let answer;
      try {
        answer = await api('snapshot', { method: 'POST', body: JSON.stringify(pending) });
      } catch {
        status('save kept on this device, will upload later');
        return false;
      }
      if (answer.code !== 200 && answer.code !== 409) {
        refused = pending.files;
        state = { ...state, pending: null };
        await saveState();
        status(`not uploaded: ${answer.error}`);
        return true;
      }
      state = { base: answer.rev, synced: pending.files, pending: null };
      await saveState();
      report('uploaded', { rev: answer.rev });
      status(answer.code === 409 ? 'conflict: another device saved too, both saves are kept' : 'save uploaded');
    }
  } finally {
    busy = false;
  }
}

/** True when the game may start with what is now on this device. */
async function prepare() {
  let remote;
  try {
    remote = await api('files');
  } catch {
    // Without a copy from the server the game would look new and invite a second save.
    if (state.fresh) return status('cannot reach the saves, try again'), false;
    status('offline: playing with the save on this device');
    return true;
  }
  declared = remote.declared;
  const onConflictCopy = remote.conflicts.includes(state.base);
  if (remote.head === state.base || onConflictCopy) {
    await sync();
    if (onConflictCopy) status('conflict: another device saved too, both saves are kept');
  } else {
    let files;
    try {
      files = checkSnapshot((await api(`snapshot?rev=${encodeURIComponent(remote.head)}`)).files, declared);
    } catch (error) {
      status(error instanceof Refused ? `save refused: ${error.message}` : 'cannot reach the saves, try again');
      return false;
    }
    if (!sameFiles(await readSaves(), files)) {
      const before = state.base;
      await sync(); // this device may hold a save it never uploaded
      if (state.base !== before || state.pending || !sameFiles(await readSaves(), state.synced)) return true;
      await writeSaves(files);
    }
    state = { base: remote.head, synced: files, pending: null };
  }
  delete state.fresh;
  await saveState();
  return true;
}

// Reads only keys and times, so an idle game costs almost nothing.
async function signature() {
  const index = userfs.transaction(USERFS.store).objectStore(USERFS.store).index(USERFS.index);
  return new Promise((resolve, reject) => {
    let text = '';
    const request = index.openKeyCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve(text);
      text += `${cursor.primaryKey}@${cursor.key.getTime()}\n`;
      cursor.continue();
    };
  });
}

async function watch() {
  let last = '';
  for (;;) {
    const now = await signature();
    let pause = POLL_MS;
    if (now !== last || state.pending) {
      if (await sync()) last = now;
      else pause = RETRY_MS;
    }
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

try {
  if (await prepare()) {
    report('engine-start');
    await new Engine({
      executable: 'index',
      args: [],
      canvasResizePolicy: 2,
      focusCanvas: true,
      onPrint: (...parts) => {
        const line = parts.join(' ');
        if (line.startsWith('PROBE ')) {
          const { event, ...extra } = JSON.parse(line.slice(6));
          report(`game-${event}`, extra);
        }
      },
    }).startGame();
    report('engine-started');
    watch().catch((error) => status(`save watcher stopped: ${error.message}`));
  }
} catch (error) {
  status(`failed: ${error.message}`);
}
