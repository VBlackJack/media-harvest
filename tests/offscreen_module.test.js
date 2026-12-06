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

const prevChrome = globalThis.chrome;
const prevStorage = Object.getOwnPropertyDescriptor(globalThis.navigator || {}, 'storage');

const listeners = [];
let storageAccessCount = 0;

globalThis.chrome = {
  runtime: {
    sendMessage: async () => ({ ok: true }),
    onMessage: {
      addListener: (fn) => listeners.push(fn)
    }
  }
};

if (globalThis.navigator) {
  Object.defineProperty(globalThis.navigator, 'storage', {
    configurable: true,
    get() {
      storageAccessCount += 1;
      return undefined;
    }
  });
}

after(() => {
  globalThis.chrome = prevChrome;
  if (globalThis.navigator) {
    if (prevStorage) {
      Object.defineProperty(globalThis.navigator, 'storage', prevStorage);
    } else {
      delete globalThis.navigator.storage;
    }
  }
});

test('offscreen.js has no import-time side effects', async () => {
  const mod = await import('../src/offscreen/offscreen.js');
  assert.equal(listeners.length, 0);
  assert.equal(storageAccessCount, 0);
  assert.equal(typeof mod.dispatchOffscreenMessage, 'function');
  assert.equal(typeof mod.setLocalMessageSink, 'function');
  assert.equal(typeof mod.initOffscreenRuntime, 'function');
});

test('offscreen_entry.js registers the dispatcher as the runtime listener', async () => {
  const mod = await import('../src/offscreen/offscreen.js');
  await import('../src/offscreen/offscreen_entry.js');
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0], mod.dispatchOffscreenMessage);
});
