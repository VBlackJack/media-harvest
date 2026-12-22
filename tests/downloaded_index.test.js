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
import { DOWNLOAD_STATES, LIMITS, MESSAGE_TYPES, STORAGE_KEYS } from '../src/config/constants.js';
import { readDownloaded, saveClearedAt } from '../src/popup/downloaded_index.js';

const item = (url, extra = {}) => ({
  url, state: 'complete', incognito: false, endTime: '2026-10-01T10:00:00.000Z', ...extra
});
const entry = (url, extra = {}) => ({ url, state: DOWNLOAD_STATES.COMPLETE, timestamp: 1000, ...extra });

function fakeApi({ downloads = [], history = [], stored = {}, calls = [] } = {}) {
  return {
    downloads: { search: async (query) => { calls.push(['search', query]); return downloads; } },
    runtime: { sendMessage: async (message) => { calls.push(['send', message.type]); return { ok: true, history }; } },
    storage: { local: { get: async () => stored, set: async (values) => { calls.push(['set', values]); } } }
  };
}

test('downloaded index lists completed normal downloads by the address asked for', async () => {
  const calls = [];
  const { index } = await readDownloaded(fakeApi({
    calls,
    downloads: [
      item('https://a.test/x.jpg', { finalUrl: 'https://cdn.test/x.jpg' }),
      item('https://a.test/x.jpg', { endTime: '2026-09-01T10:00:00.000Z' }),
      item('https://a.test/private.jpg', { incognito: true }),
      item('https://a.test/failed.jpg', { state: 'interrupted' }),
      item('https://a.test/running.jpg', { state: 'in_progress' })
    ]
  }));
  assert.deepEqual([...index], [['https://a.test/x.jpg', Date.parse('2026-10-01T10:00:00.000Z')]]);
  assert.deepEqual(calls.filter(([kind]) => kind === 'search').map(([, query]) => query), [
    { state: 'complete', orderBy: ['-startTime'], limit: LIMITS.MAX_DOWNLOADED_SEARCH_RESULTS }
  ]);
  assert.deepEqual(calls.filter(([kind]) => kind === 'send'), [['send', MESSAGE_TYPES.GET_DOWNLOAD_HISTORY]]);
});

test('downloaded index takes complete history entries, never a converted or audio-only copy', async () => {
  const { index } = await readDownloaded(fakeApi({
    history: [
      entry('https://a.test/master.m3u8', { isStream: true }),
      entry('https://a.test/clip.mp4', { audioOnly: true }),
      entry('https://a.test/pic.webp', { convertTo: 'png' }),
      entry('https://a.test/a.mp4', { state: DOWNLOAD_STATES.UNKNOWN }),
      entry('https://a.test/b.mp4', { state: DOWNLOAD_STATES.IN_PROGRESS }),
      entry('https://a.test/c.mp4', { state: DOWNLOAD_STATES.CANCELLED }),
      entry('https://a.test/d.mp4', { state: DOWNLOAD_STATES.INTERRUPTED })
    ]
  }));
  assert.deepEqual([...index.keys()], ['https://a.test/master.m3u8']);
});

test('downloaded index skips the downloads a private window asked for', async () => {
  const own = (url, id) => item(url, { id, byExtensionId: 'own', startTime: '2026-10-01T10:00:00.000Z' });
  const api = fakeApi({
    downloads: [own('https://a.test/private.jpg', 7), own('https://a.test/normal.jpg', 8)],
    stored: { [STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS]: [7], [STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE]: 0 }
  });
  api.runtime.id = 'own';
  const { index } = await readDownloaded(api);
  assert.deepEqual([...index.keys()], ['https://a.test/normal.jpg']);
});

test('downloaded index reports no browser download when the private ids cannot be read', async () => {
  const api = fakeApi({ downloads: [item('https://a.test/x.jpg')], history: [entry('https://a.test/h.mp4')] });
  api.storage.local.get = async () => { throw new Error('boom'); };
  const { index } = await readDownloaded(api);
  assert.deepEqual([...index.keys()], ['https://a.test/h.mp4']);
});

test('downloaded index survives a failing or missing source and reads the clear time', async () => {
  const api = fakeApi({ history: [entry('https://a.test/h.mp4')], stored: { [STORAGE_KEYS.DOWNLOADED_CLEARED_AT]: 42 } });
  delete api.downloads;
  const partial = await readDownloaded(api);
  assert.deepEqual([...partial.index.keys()], ['https://a.test/h.mp4']);
  assert.equal(partial.clearedAt, 42);
  const broken = async () => { throw new Error('boom'); };
  const none = await readDownloaded({
    downloads: { search: broken }, runtime: { sendMessage: broken }, storage: { local: { get: broken, set: broken } }
  });
  assert.deepEqual([...none.index], []);
  assert.equal(none.clearedAt, 0);
  await saveClearedAt({ storage: { local: { set: broken } } }, 7);
});

const SINCE = Date.parse('2026-09-15T00:00:00.000Z');

async function markedSince(since, ownId = 'own') {
  const by = (url, byExtensionId, startTime) => item(url, { byExtensionId, startTime });
  const api = fakeApi({
    downloads: [
      by('https://a.test/own-old', 'own', '2026-09-01T00:00:00.000Z'),
      by('https://a.test/own-new', 'own', '2026-10-01T00:00:00.000Z'),
      by('https://a.test/browser-old', undefined, '2026-09-01T00:00:00.000Z'),
      by('https://a.test/other-old', 'other', '2026-09-01T00:00:00.000Z'),
      by('https://a.test/other-new', 'other', '2026-10-01T00:00:00.000Z')
    ],
    stored: since === undefined ? {} : { [STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE]: since }
  });
  api.runtime.id = ownId;
  const { index } = await readDownloaded(api);
  return [...index.keys()].map((url) => url.slice('https://a.test/'.length)).sort();
}

test('downloaded index skips the own downloads made before private ids were kept', async () => {
  assert.deepEqual(await markedSince(SINCE), ['browser-old', 'own-new']);
});

test('downloaded index skips every own download when it is unknown since when ids are kept', async () => {
  assert.deepEqual(await markedSince(undefined), ['browser-old']);
  assert.deepEqual(await markedSince('yesterday'), ['browser-old']);
});

test('downloaded index reports no extension download when it cannot know its own id', async () => {
  assert.deepEqual(await markedSince(SINCE, null), ['browser-old']);
});

test('downloaded index does not mark an address another extension id downloaded, even recently', async () => {
  const api = fakeApi({
    downloads: [item('https://a.test/x.jpg', { byExtensionId: 'previous-copy' })],
    stored: { [STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE]: SINCE }
  });
  api.runtime.id = 'own';
  assert.deepEqual([...(await readDownloaded(api)).index], []);
});
