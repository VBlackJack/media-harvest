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
import { createDownloadNames } from '../src/background/download_names.js';

const OWN_ID = 'own-ext-id';
const TIMEOUT_MS = 1000;
const BLOB_URL = 'blob:chrome-extension://own-ext-id/1';

/** Like the browser: one listener per extension. */
function fakeEvent() {
  const listeners = [];
  const event = {
    listeners,
    added: 0,
    removed: 0,
    addListener: (fn) => {
      if (listeners.length > 0) {
        throw new Error('Too many listeners');
      }
      event.added += 1;
      listeners.push(fn);
    },
    removeListener: (fn) => {
      const index = listeners.indexOf(fn);
      if (index >= 0) {
        event.removed += 1;
        listeners.splice(index, 1);
      }
    }
  };
  return event;
}

function setup() {
  const event = fakeEvent();
  const names = createDownloadNames({
    downloads: { onDeterminingFilename: event },
    extensionId: OWN_ID,
    timeoutMs: TIMEOUT_MS
  });
  return { event, names };
}

/** Fires the event like the browser; returns what was answered and what the listener returned. */
function determine(event, item) {
  const answers = [];
  const returned = event.listeners.map((fn) => fn(item, (answer) => answers.push(answer)));
  return { answers, returned };
}

function ownItem(id, url) {
  return { id, url, byExtensionId: OWN_ID };
}

function answer(filename) {
  return { filename, conflictAction: 'uniquify' };
}

test('a waiting name is answered with its folder, whatever the kind of address', () => {
  for (const url of [BLOB_URL, 'HTTPS://CDN.Example.com:443/a b.mp4', 'data:text/vtt;base64,V0VCVlRU']) {
    const { event, names } = setup();
    names.expect(url, 'Videos/clip.mp4');
    // A second entry so that only the address can tell them apart.
    names.expect('https://other.example.com/x.mp4', 'other.mp4');
    assert.deepEqual(determine(event, ownItem(7, new URL(url).href)).answers, [answer('Videos/clip.mp4')], url);
  }
  const { event, names } = setup();
  names.expect(BLOB_URL, 'Videos/clip.mp4');
  determine(event, ownItem(1, BLOB_URL));
  assert.equal(event.listeners.length, 0);
});

test('downloads of others get no answer and the own name keeps waiting', () => {
  const { event, names } = setup();
  names.expect(BLOB_URL, 'clip.mp4');
  for (const item of [{ id: 1, url: BLOB_URL, byExtensionId: 'another' }, { id: 2, url: BLOB_URL }]) {
    const seen = determine(event, item);
    assert.deepEqual(seen.answers, []);
    assert.deepEqual(seen.returned, [undefined]);
  }
  assert.deepEqual(determine(event, ownItem(3, BLOB_URL)).answers, [answer('clip.mp4')]);
});

test('two downloads share one listener, removed after the second', () => {
  const { event, names } = setup();
  names.expect('https://a.example.com/1.mp4', 'one.mp4');
  names.expect('https://a.example.com/2.mp4', 'two.mp4');
  assert.equal(event.added, 1);
  assert.deepEqual(determine(event, ownItem(2, 'https://a.example.com/2.mp4')).answers, [answer('two.mp4')]);
  assert.equal(event.listeners.length, 1);
  assert.deepEqual(determine(event, ownItem(1, 'https://a.example.com/1.mp4')).answers, [answer('one.mp4')]);
  assert.equal(event.listeners.length, 0);
});

test('the same address twice gives each name once', () => {
  const { event, names } = setup();
  names.expect(BLOB_URL, 'first.mp4');
  names.expect(BLOB_URL, 'second.mp4');
  assert.deepEqual(determine(event, ownItem(1, BLOB_URL)).answers, [answer('first.mp4')]);
  assert.deepEqual(determine(event, ownItem(2, BLOB_URL)).answers, [answer('second.mp4')]);
});

test('a known download id wins over the address', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { event, names } = setup();
  names.expect(BLOB_URL, 'first.mp4');
  names.expect(BLOB_URL, 'second.mp4').started(2);
  assert.deepEqual(determine(event, ownItem(2, BLOB_URL)).answers, [answer('second.mp4')]);
});

test('a name bound to another download is not given by its address', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { event, names } = setup();
  names.expect(BLOB_URL, 'first.mp4').started(1);
  names.expect(BLOB_URL, 'second.mp4');
  assert.deepEqual(determine(event, ownItem(2, BLOB_URL)).answers, [answer('second.mp4')]);
  assert.deepEqual(determine(event, ownItem(1, BLOB_URL)).answers, [answer('first.mp4')]);
});

test('the only waiting name is not given to another download', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { event, names } = setup();
  names.expect(BLOB_URL, 'first.mp4').started(1);
  assert.deepEqual(determine(event, ownItem(2, 'https://z.example.com/')).answers, []);
  assert.deepEqual(determine(event, ownItem(1, BLOB_URL)).answers, [answer('first.mp4')]);
});

test('an unknown address is answered only when one name waits', () => {
  const { event, names } = setup();
  names.expect('https://a.example.com/1.mp4', 'one.mp4');
  const second = names.expect('https://a.example.com/2.mp4', 'two.mp4');
  assert.deepEqual(determine(event, ownItem(9, 'https://z.example.com/')).answers, []);
  second.drop();
  assert.deepEqual(determine(event, ownItem(9, 'https://z.example.com/')).answers, [answer('one.mp4')]);
});

test('a dropped name removes the listener', () => {
  const { event, names } = setup();
  names.expect(BLOB_URL, 'clip.mp4').drop();
  assert.equal(event.listeners.length, 0);
});

test('a start without a download id drops the name', () => {
  const { event, names } = setup();
  names.expect(BLOB_URL, 'clip.mp4').started(undefined);
  assert.equal(event.listeners.length, 0);
});

test('a name whose event never comes is dropped at the time limit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { event, names } = setup();
  const waiting = names.expect(BLOB_URL, 'clip.mp4');
  // No limit runs before the browser has given an id.
  t.mock.timers.tick(TIMEOUT_MS * 2);
  assert.equal(event.listeners.length, 1);
  waiting.started(1);
  t.mock.timers.tick(TIMEOUT_MS - 1);
  assert.equal(event.listeners.length, 1);
  t.mock.timers.tick(1);
  assert.equal(event.listeners.length, 0);
});

test('the event clears the time limit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mockedClear = globalThis.clearTimeout;
  const cleared = [];
  globalThis.clearTimeout = (timer) => {
    cleared.push(timer);
    mockedClear(timer);
  };
  try {
    const { event, names } = setup();
    names.expect(BLOB_URL, 'clip.mp4').started(1);
    determine(event, ownItem(1, BLOB_URL));
    assert.equal(cleared.filter(Boolean).length, 1);
  } finally {
    globalThis.clearTimeout = mockedClear;
  }
});

test('an address that cannot be parsed does not throw', () => {
  const { event, names } = setup();
  names.expect('not a url', 'clip.mp4');
  assert.deepEqual(determine(event, ownItem(1, 'not a url')).answers, [answer('clip.mp4')]);
});

test('a registration left by a stopped worker is removed', () => {
  const { event, names } = setup();
  names.releaseStaleListener();
  assert.equal(event.added, 1);
  assert.equal(event.removed, 1);
  assert.equal(event.listeners.length, 0);
});

test('without the event, or with a refused listener, nothing throws', () => {
  const refused = {
    addListener: () => {
      throw new Error('Too many listeners');
    },
    removeListener: () => {}
  };
  for (const downloads of [{}, { onDeterminingFilename: refused }]) {
    const names = createDownloadNames({ downloads, extensionId: OWN_ID, timeoutMs: TIMEOUT_MS });
    names.releaseStaleListener();
    const waiting = names.expect(BLOB_URL, 'clip.mp4');
    waiting.started(1);
    waiting.drop();
  }
});
