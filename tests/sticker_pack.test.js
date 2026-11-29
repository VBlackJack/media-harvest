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
import {
  addToStickerPack,
  clearStickerPack,
  loadStickerPack,
  removeFromStickerPack
} from '../src/background/sticker_pack_store.js';

function installMockChromeLocalStorage() {
  const backing = new Map();
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          return { [key]: backing.get(key) };
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            backing.set(k, v);
          }
        }
      }
    }
  };
  return backing;
}

test('sticker_pack_store persists, deduplicates, removes, and clears items cleanly', async () => {
  installMockChromeLocalStorage();

  assert.deepEqual(await loadStickerPack(), []);

  const first = await addToStickerPack({
    url: 'https://video.twimg.com/tweet_video/abc123.mp4',
    filename: 'cat.mp4',
    ext: 'mp4',
    type: 'video'
  });
  assert.equal(first.added, true);
  assert.equal(first.items.length, 1);

  const dup = await addToStickerPack({
    url: 'https://video.twimg.com/tweet_video/abc123.mp4',
    filename: 'cat.mp4'
  });
  assert.equal(dup.added, false);
  assert.equal(dup.items.length, 1);

  const second = await addToStickerPack({
    url: 'https://media.giphy.com/media/xyz/giphy.gif',
    filename: 'dance.gif',
    ext: 'gif',
    type: 'image',
    isStream: false,
    startSec: 1.5,
    durationSec: 2.5
  });
  assert.equal(second.added, true);
  assert.equal(second.items.length, 2);
  assert.equal(second.items[1].startSec, 1.5);
  assert.equal(second.items[1].durationSec, 2.5);

  const afterRemove = await removeFromStickerPack('https://video.twimg.com/tweet_video/abc123.mp4');
  assert.equal(afterRemove.length, 1);
  assert.equal(afterRemove[0].url, 'https://media.giphy.com/media/xyz/giphy.gif');

  const afterClear = await clearStickerPack();
  assert.deepEqual(afterClear, []);
});
