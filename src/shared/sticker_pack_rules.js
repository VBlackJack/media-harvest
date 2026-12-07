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

import { ANIMATED_EXPORT_PRESETS, LIMITS, STICKER_PACK_MSE } from '../config/constants.js';

/**
 * Returns how many items of a Sticker & GIF Pack are exported for a preset. The service worker and
 * the offscreen build apply the same cap so pack item indexes match on both sides.
 * @param {string} presetId
 * @returns {number}
 */
export function resolveStickerPackItemCap(presetId) {
  return presetId === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER
    ? LIMITS.WHATSAPP_PACK_MAX_ITEMS
    : LIMITS.MAX_STICKER_PACK_ITEMS;
}

/**
 * Builds the request id under which one MSE item of a pack is staged and converted.
 * @param {string} packRequestId
 * @param {number} index position of the item in the capped pack items
 * @returns {string}
 */
export function buildStickerPackMseSubId(packRequestId, index) {
  return `${packRequestId}${STICKER_PACK_MSE.SUB_ID_SEPARATOR}${index}`;
}
