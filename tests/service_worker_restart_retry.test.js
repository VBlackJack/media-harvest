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

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DOWNLOAD_STATES, MESSAGE_TYPES, STORAGE_KEYS } from '../src/config/constants.js';

const prevChrome = globalThis.chrome;
const trackKey = `${STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX}7`;
const session = new Map([[trackKey, {
  requestId: 'req-lost',
  tabId: -1,
  historyId: '',
  incognito: false,
  retry: null,
  retrying: true,
  state: DOWNLOAD_STATES.INTERRUPTED,
  error: 'DOWNLOAD_FORBIDDEN',
  createdAt: 1
}]]);
const broadcasts = [];
const listener = { addListener: () => {} };

globalThis.chrome = {
  storage: {
    session: {
      get: async (key) => (key === null ? Object.fromEntries(session) : { [key]: session.get(key) }),
      set: async (entries) => Object.entries(entries).forEach(([k, v]) => session.set(k, v)),
      remove: async (key) => session.delete(key)
    }
  },
  webRequest: { onHeadersReceived: listener, onBeforeRequest: listener },
  tabs: { onUpdated: listener, onRemoved: listener },
  downloads: { onChanged: listener },
  runtime: {
    id: 'test-ext-id',
    getURL: (rel) => `chrome-extension://test-ext-id/${rel}`,
    getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
    sendMessage: async (message) => broadcasts.push(message),
    onMessage: listener
  },
  offscreen: { createDocument: async () => {} }
};

after(() => {
  globalThis.chrome = prevChrome;
});

test('the service worker settles an orphaned retry as soon as it starts', async () => {
  await import('../src/background/service_worker.js');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(
    broadcasts.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED).map((m) => [m.requestId, m.state]),
    [['req-lost', DOWNLOAD_STATES.INTERRUPTED]]
  );
  assert.equal(session.get(trackKey).retrying, false);
});

test('the service worker cancels the offscreen build an orphaned retry left behind', () => {
  assert.deepEqual(
    broadcasts.filter((m) => m.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD).map((m) => [m.target, m.requestId]),
    [['offscreen', 'req-lost']]
  );
});
