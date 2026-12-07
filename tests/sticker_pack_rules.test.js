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
import { ANIMATED_EXPORT_PRESETS, LIMITS, STICKER_PACK_MSE } from '../src/config/constants.js';
import { buildStickerPackMseSubId, resolveStickerPackItemCap } from '../src/shared/sticker_pack_rules.js';

test('resolveStickerPackItemCap caps WhatsApp packs lower than the other presets', () => {
  assert.equal(resolveStickerPackItemCap(ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER), LIMITS.WHATSAPP_PACK_MAX_ITEMS);
  assert.equal(resolveStickerPackItemCap(ANIMATED_EXPORT_PRESETS.GIF), LIMITS.MAX_STICKER_PACK_ITEMS);
  assert.equal(resolveStickerPackItemCap(ANIMATED_EXPORT_PRESETS.SIGNAL_STICKER), LIMITS.MAX_STICKER_PACK_ITEMS);
  assert.equal(resolveStickerPackItemCap('unknown'), LIMITS.MAX_STICKER_PACK_ITEMS);
  assert.equal(resolveStickerPackItemCap(undefined), LIMITS.MAX_STICKER_PACK_ITEMS);
});

test('buildStickerPackMseSubId joins the pack id and the item index with the separator', () => {
  assert.equal(STICKER_PACK_MSE.SUB_ID_SEPARATOR, '_mse_');
  assert.equal(buildStickerPackMseSubId('pack-1', 0), 'pack-1_mse_0');
  assert.equal(buildStickerPackMseSubId('pack-1', 12), `pack-1${STICKER_PACK_MSE.SUB_ID_SEPARATOR}12`);
  assert.notEqual(buildStickerPackMseSubId('pack-1', 1), buildStickerPackMseSubId('pack-1', 2));
});
