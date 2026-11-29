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

import { LIMITS, STORAGE_KEYS } from '../config/constants.js';

/**
 * Normalizes a single sticker pack item before persisting to chrome.storage.local.
 * @param {object} raw
 * @returns {object | null}
 */
export function normalizeStickerPackItem(raw) {
  if (!raw || typeof raw.url !== 'string' || !raw.url.trim()) {
    return null;
  }
  return {
    url: raw.url.trim(),
    filename: typeof raw.filename === 'string' ? raw.filename : '',
    ext: typeof raw.ext === 'string' ? raw.ext.toLowerCase() : '',
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : '',
    type: typeof raw.type === 'string' ? raw.type : '',
    isStream: Boolean(raw.isStream),
    poster: typeof raw.poster === 'string' ? raw.poster : '',
    referer: typeof raw.referer === 'string' ? raw.referer : '',
    pageTitle: typeof raw.pageTitle === 'string' ? raw.pageTitle : '',
    startSec: Number.isFinite(Number(raw.startSec)) && Number(raw.startSec) > 0 ? Number(raw.startSec) : 0,
    durationSec: Number.isFinite(Number(raw.durationSec)) && Number(raw.durationSec) > 0 ? Number(raw.durationSec) : 0,
    addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now()
  };
}

/**
 * Loads the persisted cross-tab sticker pack items from chrome.storage.local.
 * @returns {Promise<Array<object>>}
 */
export async function loadStickerPack() {
  try {
    const stored = await chrome.storage.local.get(STORAGE_KEYS.STICKER_PACK);
    const list = stored && Array.isArray(stored[STORAGE_KEYS.STICKER_PACK])
      ? stored[STORAGE_KEYS.STICKER_PACK]
      : [];
    return list.map(normalizeStickerPackItem).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Adds a media item to the persistent cross-tab sticker pack (deduplicated by URL, capped).
 * @param {object} rawItem
 * @returns {Promise<{ items: Array<object>, added: boolean }>}
 */
export async function addToStickerPack(rawItem) {
  const normalized = normalizeStickerPackItem(rawItem);
  if (!normalized) {
    throw new Error('INVALID_URL');
  }
  const existing = await loadStickerPack();
  if (existing.some((entry) => entry.url === normalized.url)) {
    return { items: existing, added: false };
  }
  const updated = [...existing, normalized].slice(-LIMITS.MAX_STICKER_PACK_ITEMS);
  await chrome.storage.local.set({ [STORAGE_KEYS.STICKER_PACK]: updated });
  return { items: updated, added: true };
}

/**
 * Removes a media item by URL from the persistent sticker pack.
 * @param {string} url
 * @returns {Promise<Array<object>>}
 */
export async function removeFromStickerPack(url) {
  const target = typeof url === 'string' ? url.trim() : '';
  const existing = await loadStickerPack();
  const updated = existing.filter((entry) => entry.url !== target);
  await chrome.storage.local.set({ [STORAGE_KEYS.STICKER_PACK]: updated });
  return updated;
}

/**
 * Clears all items from the persistent sticker pack.
 * @returns {Promise<Array<object>>}
 */
export async function clearStickerPack() {
  await chrome.storage.local.set({ [STORAGE_KEYS.STICKER_PACK]: [] });
  return [];
}
