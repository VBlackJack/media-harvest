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
  normalizeStickerPackItem,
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

const MSE_PACK_ITEM = Object.freeze({
  url: 'mse://mse_pack_1',
  filename: 'capture',
  ext: 'mp4',
  mimeType: 'video/mp4',
  type: 'video',
  isMse: true,
  mseId: 'mse_pack_1',
  frameId: 2,
  videoMime: 'video/mp4; codecs="avc1.64001f"',
  tabId: 7,
  addedAt: 1000
});

const NON_MSE_KEYS = [
  'url', 'filename', 'ext', 'mimeType', 'type', 'isStream', 'poster', 'referer', 'pageTitle',
  'startSec', 'durationSec', 'addedAt'
];

test('sticker_pack_store accepts a well-formed MSE item and keeps its MSE fields', () => {
  const normalized = normalizeStickerPackItem(MSE_PACK_ITEM);
  assert.ok(normalized);
  assert.equal(normalized.url, 'mse://mse_pack_1');
  assert.equal(normalized.isMse, true);
  assert.equal(normalized.mseId, 'mse_pack_1');
  assert.equal(normalized.tabId, 7);
  assert.equal(normalized.frameId, 2);
  assert.equal(normalized.videoMime, 'video/mp4; codecs="avc1.64001f"');
  assert.equal(normalized.type, 'video');
  assert.deepEqual(Object.keys(normalized).sort(), [...NON_MSE_KEYS, 'isMse', 'mseId', 'tabId', 'frameId', 'videoMime'].sort());

  const noFrame = normalizeStickerPackItem({ ...MSE_PACK_ITEM, frameId: undefined, videoMime: 42 });
  assert.equal(noFrame.frameId, 0);
  assert.equal(noFrame.videoMime, '');
  assert.equal(normalizeStickerPackItem({ ...MSE_PACK_ITEM, frameId: -1 }).frameId, 0);
  assert.equal(normalizeStickerPackItem({ ...MSE_PACK_ITEM, frameId: 1.5 }).frameId, 0);
  assert.equal(normalizeStickerPackItem({ ...MSE_PACK_ITEM, tabId: 0 }).tabId, 0);
});

test('sticker_pack_store rejects an mse:// item without valid MSE fields', async () => {
  const invalid = [
    { ...MSE_PACK_ITEM, url: 'mse://another_id' },
    { ...MSE_PACK_ITEM, mseId: undefined },
    { ...MSE_PACK_ITEM, mseId: '' },
    { ...MSE_PACK_ITEM, mseId: 42 },
    { ...MSE_PACK_ITEM, tabId: undefined },
    { ...MSE_PACK_ITEM, tabId: -1 },
    { ...MSE_PACK_ITEM, tabId: 1.5 },
    { ...MSE_PACK_ITEM, tabId: '7' },
    { ...MSE_PACK_ITEM, isMse: undefined },
    { ...MSE_PACK_ITEM, isMse: 'true' }
  ];
  for (const raw of invalid) {
    assert.equal(normalizeStickerPackItem(raw), null, JSON.stringify(raw));
  }
  const { restore } = installMockChromeLocalStorage();
  try {
    await assert.rejects(() => addToStickerPack({ ...MSE_PACK_ITEM, tabId: undefined }), /INVALID_URL/);
    const added = await addToStickerPack(MSE_PACK_ITEM);
    assert.equal(added.added, true);
    assert.equal(added.items[0].isMse, true);
    const dup = await addToStickerPack({ ...MSE_PACK_ITEM, tabId: 8 });
    assert.equal(dup.added, false);
    assert.equal((await loadStickerPack())[0].tabId, 7);
  } finally {
    restore();
  }
});

test('sticker_pack_store keeps the exact non-MSE output shape, even when MSE fields are sent', () => {
  const normalized = normalizeStickerPackItem({
    url: 'https://cdn.example.com/a.mp4',
    isMse: true,
    mseId: 'mse_x',
    tabId: 3,
    frameId: 1,
    videoMime: 'video/mp4',
    addedAt: 5
  });
  assert.deepEqual(Object.keys(normalized).sort(), [...NON_MSE_KEYS].sort());
  assert.equal(Object.hasOwn(normalized, 'isMse'), false);
});
