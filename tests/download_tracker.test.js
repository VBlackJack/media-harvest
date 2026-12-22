/*
 * Copyright 2026 Julien Bombled
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createDownloadTracker, findHistoryDownload, mapDownloadError } from '../src/background/download_tracker.js';
import {
  clearDownloadHistory,
  getDownloadHistory,
  recordDownloadHistory,
  removeDownloadHistoryEntry,
  updateDownloadHistoryEntry
} from '../src/background/download_history.js';
import { DOWNLOAD_ERROR_CODES, DOWNLOAD_STATES, LIMITS, STORAGE_KEYS } from '../src/config/constants.js';

const localStore = new Map();
globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => (localStore.has(key) ? { [key]: localStore.get(key) } : {}),
      set: async (entries) => Object.entries(entries).forEach(([k, v]) => localStore.set(k, v)),
      remove: async (key) => localStore.delete(key)
    }
  }
};

const trackKey = (id) => `${STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX}${id}`;

/** Fake session storage, browser list and history around one tracker. */
function createHarness(options = {}) {
  const store = options.store || new Map();
  const items = new Map();
  const patches = [];
  const removed = [];
  const messages = [];
  const deps = {
    session: {
      get: async (key) => {
        if (typeof key === 'string') {
          return store.has(key) ? { [key]: structuredClone(store.get(key)) } : {};
        }
        return Object.fromEntries(store);
      },
      set: async (entries) => Object.entries(entries).forEach(([k, v]) => store.set(k, structuredClone(v))),
      remove: async (key) => store.delete(key)
    },
    downloads: { search: async ({ id }) => (items.has(id) ? [{ id, ...items.get(id) }] : []) },
    updateHistory: async (id, patch) => patches.push({ id, ...patch }),
    removeHistory: async (id) => removed.push(id),
    notify: (message, tabId) => messages.push({ ...message, tabId }),
    ...options.deps
  };
  return { tracker: createDownloadTracker(deps), store, items, patches, removed, messages, deps };
}

const DETAILS = Object.freeze({ requestId: 'req-1', tabId: 3, historyId: 'h1' });
const changed = (id, current, reason) => ({
  id,
  state: { current },
  ...(reason ? { error: { current: reason } } : {})
});

test('mapDownloadError maps the browser interrupt reasons', () => {
  const cases = {
    SERVER_FORBIDDEN: DOWNLOAD_ERROR_CODES.FORBIDDEN,
    SERVER_UNAUTHORIZED: DOWNLOAD_ERROR_CODES.FORBIDDEN,
    NETWORK_TIMEOUT: DOWNLOAD_ERROR_CODES.NETWORK,
    SERVER_BAD_CONTENT: DOWNLOAD_ERROR_CODES.SERVER,
    FILE_NO_SPACE: DOWNLOAD_ERROR_CODES.DISK,
    CRASH: DOWNLOAD_ERROR_CODES.GENERIC
  };
  for (const [reason, code] of Object.entries(cases)) {
    assert.equal(mapDownloadError(reason), code, reason);
  }
  assert.equal(mapDownloadError(undefined), DOWNLOAD_ERROR_CODES.GENERIC);
});

test('a download that ended before its record was stored is still settled', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'complete' });
  await h.tracker.handleChanged(changed(7, 'complete'));
  assert.equal(h.messages.length, 0);

  await h.tracker.follow(7, DETAILS);

  const [{ downloadIdSetAt, ...patch }] = h.patches;
  assert.equal(h.patches.length, 1);
  assert.deepEqual(patch, { id: 'h1', state: DOWNLOAD_STATES.COMPLETE, ok: true, error: '' });
  assert.ok(downloadIdSetAt > 0);
  assert.equal(h.store.has(trackKey(7)), false);
  assert.deepEqual(h.messages.map((m) => m.state), [DOWNLOAD_STATES.COMPLETE]);
});

test('two terminal events settle a download once', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  await Promise.all([
    h.tracker.handleChanged(changed(7, 'complete')),
    h.tracker.handleChanged(changed(7, 'complete'))
  ]);
  assert.equal(h.patches.length, 1);
  assert.equal(h.messages.length, 1);
});

test('an interrupted download that is resumed ends complete, in order', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  await Promise.all([
    h.tracker.handleChanged(changed(7, 'interrupted', 'NETWORK_FAILED')),
    h.tracker.handleChanged(changed(7, 'interrupted', 'NETWORK_FAILED')),
    h.tracker.handleChanged(changed(7, 'in_progress')),
    h.tracker.handleChanged(changed(7, 'complete'))
  ]);
  assert.deepEqual(h.patches.map((p) => p.state), [
    DOWNLOAD_STATES.INTERRUPTED,
    DOWNLOAD_STATES.IN_PROGRESS,
    DOWNLOAD_STATES.COMPLETE
  ]);
  assert.equal(h.store.has(trackKey(7)), false);
});

test('a cancelled download removes its history entry', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  h.items.set(7, { state: 'interrupted', error: 'USER_CANCELED' });
  await h.tracker.handleChanged(changed(7, 'interrupted'));
  assert.deepEqual(h.removed, ['h1']);
  assert.equal(h.messages.at(-1).state, DOWNLOAD_STATES.CANCELLED);
  assert.equal(h.store.has(trackKey(7)), false);
});

test('a new tracker instance picks up the records a stopped worker left', async () => {
  const first = createHarness();
  first.items.set(7, { state: 'in_progress' });
  await first.tracker.follow(7, DETAILS);

  const second = createHarness({ store: first.store });
  await second.tracker.handleChanged(changed(7, 'complete'));

  assert.deepEqual(second.patches.map((p) => [p.id, p.state]), [['h1', DOWNLOAD_STATES.COMPLETE]]);
  assert.deepEqual(second.messages.map((m) => [m.requestId, m.tabId]), [['req-1', 3]]);
});

test('a failed session write does not lose the download', async () => {
  const h = createHarness();
  h.deps.session.set = async () => {
    throw new Error('QUOTA_BYTES quota exceeded');
  };
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  await h.tracker.handleChanged(changed(7, 'complete'));
  assert.equal(h.patches.at(-1).state, DOWNLOAD_STATES.COMPLETE);
});

test('the oldest records are dropped above the cap', async () => {
  const h = createHarness({ deps: { maxTracked: 2 } });
  for (const id of [1, 2, 3]) {
    h.items.set(id, { state: 'in_progress' });
    await h.tracker.follow(id, DETAILS);
  }
  assert.deepEqual([...h.store.keys()], [trackKey(2), trackKey(3)]);
  await h.tracker.handleChanged(changed(1, 'complete'));
  assert.equal(h.patches.length, 0);
});

test('an erased download is no longer followed', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  await h.tracker.handleErased(7);
  assert.equal(h.store.has(trackKey(7)), false);
});

test('reconcileEntry never invents a completion', async () => {
  const h = createHarness();
  const now = Date.now();
  h.items.set(2, {
    state: 'complete',
    startTime: new Date(now + LIMITS.DOWNLOAD_ID_START_TOLERANCE_MS * 2).toISOString()
  });
  h.items.set(3, { state: 'interrupted', error: 'FILE_FAILED' });
  h.items.set(4, { state: 'in_progress' });
  for (const [id, downloadId] of [['gone', 1], ['reused', 2], ['disk', 3], ['running', 4]]) {
    await h.tracker.reconcileEntry({ id, downloadId, timestamp: now });
  }
  assert.deepEqual(h.patches.map((p) => [p.id, p.state]), [
    ['gone', DOWNLOAD_STATES.UNKNOWN],
    ['reused', DOWNLOAD_STATES.UNKNOWN],
    ['disk', DOWNLOAD_STATES.INTERRUPTED]
  ]);
});

test('history entries get an id, can be patched and removed, and keep the retry fields', async () => {
  localStore.clear();
  const id = await recordDownloadHistory({
    url: 'https://cdn.example.com/a.svg',
    filename: 'a.png',
    ok: true,
    state: DOWNLOAD_STATES.IN_PROGRESS,
    downloadId: 4,
    convertTo: 'png',
    rasterSizePx: 512,
    svgSymbolId: 'icon'
  });
  const [entry] = await getDownloadHistory();
  assert.equal(entry.id, id);
  assert.deepEqual(
    [entry.state, entry.downloadId, entry.convertTo, entry.rasterSizePx, entry.svgSymbolId],
    [DOWNLOAD_STATES.IN_PROGRESS, 4, 'png', 512, 'icon']
  );

  await updateDownloadHistoryEntry(id, { state: DOWNLOAD_STATES.COMPLETE });
  assert.equal((await getDownloadHistory())[0].state, DOWNLOAD_STATES.COMPLETE);

  await removeDownloadHistoryEntry(id);
  assert.equal((await getDownloadHistory()).length, 0);
});

test('a history cleared during a download stays cleared', async () => {
  localStore.clear();
  const h = createHarness({
    deps: { updateHistory: updateDownloadHistoryEntry, removeHistory: removeDownloadHistoryEntry }
  });
  const historyId = await recordDownloadHistory({ url: 'https://cdn.example.com/a.mp4', ok: true });
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, { ...DETAILS, historyId });
  await clearDownloadHistory();
  await h.tracker.handleChanged(changed(7, 'complete'));
  assert.equal(localStore.has(STORAGE_KEYS.DOWNLOAD_HISTORY), false);
});

const RETRY = Object.freeze({ url: 'https://cdn.example.com/a.mp4', referer: 'https://example.com/' });
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/** Harness whose second attempt is settled by hand. */
function createRetryHarness(options = {}) {
  const attempts = [];
  const erased = [];
  const h = createHarness({
    store: options.store,
    deps: {
      retryForbidden: (record) => new Promise((resolve, reject) => attempts.push({ record, resolve, reject }))
    }
  });
  h.deps.downloads.erase = async ({ id }) => erased.push(id);
  return { ...h, attempts, erased };
}

async function refuse(h) {
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, { ...DETAILS, retry: RETRY });
  h.items.set(7, { state: 'interrupted', error: 'SERVER_FORBIDDEN' });
  await h.tracker.handleChanged(changed(7, 'interrupted', 'SERVER_FORBIDDEN'));
}

test('a refused download is retried once and announces nothing while the retry runs', async () => {
  const h = createRetryHarness();
  await refuse(h);
  await h.tracker.handleChanged(changed(7, 'interrupted', 'SERVER_FORBIDDEN'));
  await h.tracker.reconcile(7);
  await h.tracker.handleErased(7);
  assert.equal(h.attempts.length, 1);
  assert.deepEqual(h.attempts[0].record.retry, RETRY);
  assert.equal(h.messages.length, 0);
  assert.equal(h.patches.length, 0);
  assert.equal(h.store.has(trackKey(7)), true);

  h.items.set(8, { state: 'in_progress' });
  h.attempts[0].resolve(8);
  await settle();
  assert.deepEqual(h.erased, [7]);
  const { downloadIdSetAt, ...patch } = h.patches[0];
  assert.equal(h.patches.length, 1);
  assert.deepEqual(patch, { id: 'h1', state: DOWNLOAD_STATES.IN_PROGRESS, ok: true, error: '', downloadId: 8 });
  assert.ok(downloadIdSetAt > 0);
  assert.deepEqual(h.messages.map((m) => [m.downloadId, m.state, m.requestId]), [[8, DOWNLOAD_STATES.IN_PROGRESS, 'req-1']]);
  assert.equal(h.store.has(trackKey(7)), false);
  assert.equal(h.store.get(trackKey(8)).retry, null);
});

test('a failed retry announces the first refusal', async () => {
  const h = createRetryHarness();
  await refuse(h);
  h.attempts[0].reject(new Error('STREAM_TOO_LARGE'));
  await settle();
  assert.deepEqual(h.messages.map((m) => [m.state, m.error]), [[DOWNLOAD_STATES.INTERRUPTED, DOWNLOAD_ERROR_CODES.FORBIDDEN]]);
  assert.deepEqual(h.patches.map((p) => [p.state, p.error]), [[DOWNLOAD_STATES.INTERRUPTED, DOWNLOAD_ERROR_CODES.FORBIDDEN]]);
  assert.deepEqual(h.erased, []);
});

test('cancelling the retry removes the history entry', async () => {
  const h = createRetryHarness();
  await refuse(h);
  h.attempts[0].reject(new Error('DOWNLOAD_CANCELLED'));
  await settle();
  assert.deepEqual(h.removed, ['h1']);
  assert.deepEqual(h.messages.map((m) => m.state), [DOWNLOAD_STATES.CANCELLED]);
});

test('a retry lost with its worker is reported as the refusal', async () => {
  const first = createRetryHarness();
  await refuse(first);
  const second = createRetryHarness({ store: first.store });
  await second.tracker.reconcileEntry({ id: 'h1', downloadId: 7, timestamp: Date.now() });
  assert.deepEqual(second.messages.map((m) => [m.state, m.error]), [[DOWNLOAD_STATES.INTERRUPTED, DOWNLOAD_ERROR_CODES.FORBIDDEN]]);
  assert.equal(second.attempts.length, 0);
});

test('a private download is never retried', async () => {
  const h = createRetryHarness();
  h.items.set(7, { state: 'interrupted', error: 'SERVER_FORBIDDEN' });
  await h.tracker.follow(7, { ...DETAILS, incognito: true, retry: RETRY });
  assert.equal(h.attempts.length, 0);
  assert.equal(h.messages.at(-1).error, DOWNLOAD_ERROR_CODES.FORBIDDEN);
});

test('a retried entry is compared with the time it received its download id', async () => {
  const h = createHarness();
  const written = Date.now() - LIMITS.DOWNLOAD_ID_START_TOLERANCE_MS * 3;
  h.items.set(8, { state: 'complete', startTime: new Date().toISOString() });
  await h.tracker.reconcileEntry({ id: 'retried', downloadId: 8, timestamp: written, downloadIdSetAt: Date.now() });
  assert.deepEqual(h.patches.map((p) => p.state), [DOWNLOAD_STATES.COMPLETE]);
});

test('the history stores when the download id was set', async () => {
  localStore.clear();
  const before = Date.now();
  await recordDownloadHistory({ url: 'https://cdn.example.com/a.mp4', ok: true, downloadId: 4 });
  await recordDownloadHistory({ url: 'https://cdn.example.com/b.mp4', ok: false });
  const [without, withId] = await getDownloadHistory();
  assert.ok(withId.downloadIdSetAt >= before);
  assert.equal(without.downloadIdSetAt, 0);
});

/** The deltas and the item Firefox 162 reports around a pause and a resume. */
const PAUSE_DELTAS = Object.freeze([
  { id: 7, state: { current: 'interrupted' }, paused: { current: true }, canResume: { current: true } },
  { id: 7, error: { current: 'USER_CANCELED' } }
]);
const PAUSED_ITEM = Object.freeze({ state: 'interrupted', paused: true, error: 'USER_CANCELED' });

test('a paused download keeps its record and history entry until it completes', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  h.items.set(7, PAUSED_ITEM);
  for (const delta of PAUSE_DELTAS) {
    await h.tracker.handleChanged(delta);
  }
  await h.tracker.reconcile(7);
  await h.tracker.reconcileEntry({ id: 'h1', downloadId: 7, timestamp: Date.now() });
  await h.tracker.reconcileEntry({ id: 'other', downloadId: 7, timestamp: Date.now() });
  assert.deepEqual([h.removed, h.patches, h.messages], [[], [], []]);

  h.items.set(7, { state: 'in_progress' });
  await h.tracker.handleChanged({ id: 7, state: { current: 'in_progress' }, paused: { current: false } });
  await h.tracker.handleChanged(changed(7, 'complete'));
  assert.deepEqual(h.patches.map((p) => p.state), [DOWNLOAD_STATES.COMPLETE]);
  assert.deepEqual(h.messages.map((m) => m.state), [DOWNLOAD_STATES.COMPLETE]);
});

test('a pause announced by the delta alone or by the item alone changes nothing', async () => {
  for (const [delta, item] of [
    [PAUSE_DELTAS[0], { state: 'in_progress' }],
    [changed(7, 'interrupted', 'USER_CANCELED'), PAUSED_ITEM]
  ]) {
    const h = createHarness();
    h.items.set(7, { state: 'in_progress' });
    await h.tracker.follow(7, DETAILS);
    h.items.set(7, item);
    await h.tracker.handleChanged(delta);
    assert.deepEqual([h.removed, h.messages], [[], []]);
  }
});

test('cancelling a paused download removes the entry', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  h.items.set(7, { state: 'interrupted', paused: false, error: 'USER_CANCELED' });
  await h.tracker.handleChanged({ id: 7, paused: { current: false } });
  assert.deepEqual(h.removed, ['h1']);
});

/** The deltas and items Chromium reports: a pause changes no state, and the flag survives a cancel. */
const CHROMIUM_PAUSE = Object.freeze({
  delta: { id: 7, paused: { previous: false, current: true }, canResume: { previous: false, current: true } },
  item: { state: 'in_progress', paused: true, canResume: true }
});

test('cancelling a download paused in Chromium removes the entry and announces it once', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  h.items.set(7, CHROMIUM_PAUSE.item);
  await h.tracker.handleChanged(CHROMIUM_PAUSE.delta);
  assert.deepEqual([h.removed, h.messages], [[], []]);

  h.items.set(7, { state: 'interrupted', paused: true, error: 'USER_CANCELED', canResume: false });
  await h.tracker.handleChanged({
    id: 7,
    state: { previous: 'in_progress', current: 'interrupted' },
    error: { current: 'USER_CANCELED' },
    canResume: { previous: true, current: false }
  });
  await h.tracker.reconcile(7);
  assert.deepEqual(h.removed, ['h1']);
  assert.deepEqual(h.messages.map((m) => m.state), [DOWNLOAD_STATES.CANCELLED]);
  assert.equal(h.store.has(trackKey(7)), false);
});

test('a download paused and resumed in Chromium completes', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  h.items.set(7, CHROMIUM_PAUSE.item);
  await h.tracker.handleChanged(CHROMIUM_PAUSE.delta);
  h.items.set(7, { state: 'in_progress', paused: false, canResume: false });
  await h.tracker.handleChanged({ id: 7, paused: { previous: true, current: false }, canResume: { previous: true, current: false } });
  h.items.set(7, { state: 'complete', paused: false, canResume: false });
  await h.tracker.handleChanged(changed(7, 'complete'));
  assert.deepEqual(h.removed, []);
  assert.deepEqual(h.patches.map((p) => p.state), [DOWNLOAD_STATES.COMPLETE]);
  assert.deepEqual(h.messages.map((m) => m.state), [DOWNLOAD_STATES.COMPLETE]);
});

test('interrupted records are evicted before the ones still in progress', async () => {
  const h = createHarness({ deps: { maxTracked: 2 } });
  h.items.set(1, { state: 'in_progress' });
  await h.tracker.follow(1, DETAILS);
  h.items.set(2, { state: 'interrupted', error: 'NETWORK_FAILED' });
  await h.tracker.follow(2, DETAILS);
  h.items.set(3, { state: 'in_progress' });
  await h.tracker.follow(3, DETAILS);
  assert.deepEqual([...h.store.keys()], [trackKey(1), trackKey(3)]);
});

test('a full batch fits in the tracked downloads', () => {
  assert.ok(LIMITS.MAX_TRACKED_DOWNLOADS > LIMITS.MAX_BATCH_QUEUE_ITEMS);
});

test('a starting worker settles the retries a stopped one left, not its own', async () => {
  const first = createRetryHarness();
  await refuse(first);
  await first.tracker.settleOrphanedRetries();
  assert.equal(first.messages.length, 0);

  const second = createRetryHarness({ store: first.store });
  await second.tracker.settleOrphanedRetries();
  await second.tracker.settleOrphanedRetries();
  assert.deepEqual(second.messages.map((m) => [m.state, m.error]), [[DOWNLOAD_STATES.INTERRUPTED, DOWNLOAD_ERROR_CODES.FORBIDDEN]]);
  assert.deepEqual(second.patches.map((p) => [p.id, p.state]), [['h1', DOWNLOAD_STATES.INTERRUPTED]]);
  assert.equal(second.store.get(trackKey(7)).retrying, false);
  assert.equal(second.attempts.length, 0);
});

test('closing the browser interrupts a download and keeps its entry', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  await h.tracker.handleChanged(changed(7, 'interrupted', 'USER_SHUTDOWN'));
  assert.deepEqual(h.removed, []);
  assert.deepEqual(h.patches.map((p) => [p.state, p.error]), [[DOWNLOAD_STATES.INTERRUPTED, DOWNLOAD_ERROR_CODES.GENERIC]]);
});

test('a resumed download whose start time was rewritten is still found once complete', async () => {
  const h = createHarness();
  const idSetAt = Date.now() - 60 * 60 * 1000;
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  h.items.set(7, { state: 'complete', startTime: new Date().toISOString() });
  await h.tracker.handleChanged(changed(7, 'complete'));

  const entry = { downloadId: 7, downloadIdSetAt: idSetAt, timestamp: idSetAt, ...h.patches.at(-1) };
  assert.ok(await findHistoryDownload(h.deps.downloads, entry));
});

const SAME_FILE = Object.freeze({ url: 'https://cdn.example.com/again.mp4', filename: 'again.mp4', ok: true });
const historyStates = async () => (await getDownloadHistory()).map((e) => [e.id, e.state]);

test('a new attempt keeps the completed entry of the same file until it completes itself', async () => {
  localStore.clear();
  const { COMPLETE, IN_PROGRESS } = DOWNLOAD_STATES;
  const done = await recordDownloadHistory({ ...SAME_FILE, state: COMPLETE });
  const cancelled = await recordDownloadHistory({ ...SAME_FILE, state: IN_PROGRESS });
  assert.deepEqual(await historyStates(), [[cancelled, IN_PROGRESS], [done, COMPLETE]]);
  await removeDownloadHistoryEntry(cancelled);
  assert.deepEqual(await historyStates(), [[done, COMPLETE]]);

  const next = await recordDownloadHistory({ ...SAME_FILE, state: IN_PROGRESS });
  await updateDownloadHistoryEntry(next, { state: COMPLETE });
  assert.deepEqual(await historyStates(), [[next, COMPLETE]]);

  const direct = await recordDownloadHistory({ ...SAME_FILE, state: COMPLETE });
  assert.deepEqual(await historyStates(), [[direct, COMPLETE]]);
});

test('a new attempt replaces a failed entry and keeps a running one', async () => {
  localStore.clear();
  const { COMPLETE, IN_PROGRESS, INTERRUPTED } = DOWNLOAD_STATES;
  const running = await recordDownloadHistory({ ...SAME_FILE, state: IN_PROGRESS });
  await recordDownloadHistory({ ...SAME_FILE, ok: false, state: INTERRUPTED });
  const next = await recordDownloadHistory({ ...SAME_FILE, state: IN_PROGRESS });
  assert.deepEqual(await historyStates(), [[next, IN_PROGRESS], [running, IN_PROGRESS]]);

  await updateDownloadHistoryEntry(next, { state: COMPLETE });
  assert.deepEqual(await historyStates(), [[next, COMPLETE], [running, IN_PROGRESS]]);
});

test('running downloads never push a finished one out, and are capped on their own', async () => {
  localStore.clear();
  const { COMPLETE, IN_PROGRESS } = DOWNLOAD_STATES;
  const record = (name, state) => recordDownloadHistory({ url: `https://cdn.example.com/${name}`, ok: true, state });
  const done = await record('done', COMPLETE);
  const running = [];
  for (let i = 0; i <= LIMITS.MAX_RUNNING_DOWNLOAD_HISTORY; i += 1) {
    running.push(await record(`run${i}`, IN_PROGRESS));
  }
  let ids = (await getDownloadHistory()).map((e) => e.id);
  assert.equal(ids.length, LIMITS.MAX_RUNNING_DOWNLOAD_HISTORY + 1);
  assert.ok(ids.includes(done));
  assert.ok(!ids.includes(running[0]));

  for (let i = 0; i < LIMITS.MAX_DOWNLOAD_HISTORY; i += 1) {
    await record(`finished${i}`, COMPLETE);
  }
  // The oldest running one completes: it stays, and the cap drops the oldest finished entry.
  await updateDownloadHistoryEntry(running[1], { state: COMPLETE });
  ids = (await getDownloadHistory()).map((e) => e.id);
  assert.ok(ids.includes(running[1]));
  assert.ok(!ids.includes(done));
  assert.equal((await getDownloadHistory()).filter((e) => e.state === COMPLETE).length, LIMITS.MAX_DOWNLOAD_HISTORY);
});

test('settling an orphaned retry cancels its build, and never with an empty id', async () => {
  const cancelled = [];
  const orphan = (requestId) => ({
    requestId,
    tabId: -1,
    historyId: '',
    incognito: false,
    retry: null,
    retrying: true,
    state: DOWNLOAD_STATES.INTERRUPTED,
    error: DOWNLOAD_ERROR_CODES.FORBIDDEN
  });
  const store = new Map([[trackKey(7), orphan('req-lost')], [trackKey(8), orphan('')]]);
  const h = createHarness({ store, deps: { cancelBuild: async (id) => cancelled.push(id) } });

  await h.tracker.settleOrphanedRetries();

  assert.deepEqual(cancelled, ['req-lost']);
  assert.equal(h.messages.length, 2);
});

test('a refused download is reported as failed only once its second attempt has ended', async () => {
  const failed = [];
  const attempts = [];
  const h = createHarness({
    deps: {
      retryForbidden: () => new Promise((resolve, reject) => attempts.push(reject)),
      onFailed: async (record, error) => failed.push([record.requestId, record.url, error])
    }
  });
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, { ...DETAILS, url: RETRY.url, retry: RETRY });
  h.items.set(7, { state: 'interrupted', error: 'SERVER_FORBIDDEN' });
  await h.tracker.handleChanged(changed(7, 'interrupted', 'SERVER_FORBIDDEN'));
  assert.deepEqual(failed, []);

  attempts[0](new Error('HLS_ERROR'));
  await settle();
  assert.deepEqual(failed, [['req-1', RETRY.url, DOWNLOAD_ERROR_CODES.FORBIDDEN]]);
});

test('the record of a private download carries neither address nor name', async () => {
  const h = createHarness();
  h.items.set(7, { state: 'in_progress' });
  await h.tracker.follow(7, { ...DETAILS, incognito: true, url: RETRY.url, name: 'a.mp4' });
  assert.deepEqual([h.store.get(trackKey(7)).url, h.store.get(trackKey(7)).name], ['', '']);
});

test('removing a failed download from the browser list dismisses it, removing a running one does not', async () => {
  const dismissed = [];
  const h = createHarness({ deps: { onDismissed: async (record) => dismissed.push(record.requestId) } });
  h.items.set(7, { state: 'in_progress' });
  h.items.set(8, { state: 'in_progress' });
  await h.tracker.follow(7, DETAILS);
  await h.tracker.follow(8, { ...DETAILS, requestId: 'req-2' });
  h.items.set(7, { state: 'interrupted', error: 'NETWORK_FAILED' });
  await h.tracker.handleChanged(changed(7, 'interrupted', 'NETWORK_FAILED'));

  await h.tracker.handleErased(7);
  await h.tracker.handleErased(8);

  assert.deepEqual(dismissed, ['req-1']);
});
