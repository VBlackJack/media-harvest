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
  removeFromStickerPack,
  updateStickerPackItem
} from '../src/background/sticker_pack_store.js';

function installMockChromeLocalStorage() {
  const previousChrome = globalThis.chrome;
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
  return {
    backing,
    restore: () => {
      globalThis.chrome = previousChrome;
    }
  };
}

test('sticker_pack_store persists, deduplicates, updates trims, rejects unsafe URLs, and serializes writes', async () => {
  const { restore } = installMockChromeLocalStorage();
  try {
    assert.deepEqual(await loadStickerPack(), []);

    await assert.rejects(
      () => addToStickerPack({ url: 'javascript:alert(1)' }),
      /INVALID_URL/
    );

    const [first, second] = await Promise.all([
      addToStickerPack({
        url: 'https://video.twimg.com/tweet_video/abc123.mp4',
        filename: 'cat.mp4',
        ext: 'mp4',
        type: 'video'
      }),
      addToStickerPack({
        url: 'https://media.giphy.com/media/xyz/giphy.gif',
        filename: 'dance.gif',
        ext: 'gif',
        type: 'image',
        isStream: false,
        startSec: 1.5,
        durationSec: 2.5
      })
    ]);
    assert.equal(first.added, true);
    assert.equal(second.added, true);
    assert.equal((await loadStickerPack()).length, 2);

    const dup = await addToStickerPack({
      url: 'https://video.twimg.com/tweet_video/abc123.mp4',
      filename: 'cat.mp4'
    });
    assert.equal(dup.added, false);

    const afterTrim = await updateStickerPackItem('https://video.twimg.com/tweet_video/abc123.mp4', {
      startSec: 2,
      durationSec: 3
    });
    assert.equal(afterTrim[0].startSec, 2);
    assert.equal(afterTrim[0].durationSec, 3);

    const afterRemove = await removeFromStickerPack('https://video.twimg.com/tweet_video/abc123.mp4');
    assert.equal(afterRemove.length, 1);
    assert.equal(afterRemove[0].url, 'https://media.giphy.com/media/xyz/giphy.gif');

    const afterClear = await clearStickerPack();
    assert.deepEqual(afterClear, []);
  } finally {
    restore();
  }
});
