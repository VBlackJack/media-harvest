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

import { LIMITS, MSE_CONSTANTS, STORAGE_KEYS } from '../config/constants.js';
import { isHttpUrl, isMseUrl, isRasterImageDataUrl, isSvgDataUrl } from '../shared/media_classifier.js';

let packWriteChain = Promise.resolve();

/**
 * Serializes read-modify-write operations on the persisted sticker pack storage key.
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueuePackWrite(task) {
  const next = packWriteChain.then(task, task);
  packWriteChain = next.catch(() => {});
  return next;
}

/**
 * Returns the MSE-specific fields of a pack item, or null when the item is not a well-formed MSE
 * capture: its URL must be exactly the MSE prefix followed by its own mseId, and it must name the
 * tab that holds the capture.
 * @param {object} raw
 * @param {string} url trimmed item URL
 * @returns {{ isMse: true, mseId: string, tabId: number, frameId: number, videoMime: string } | null}
 */
function normalizeMseFields(raw, url) {
  if (!isMseUrl(url) || raw.isMse !== true) {
    return null;
  }
  const mseId = typeof raw.mseId === 'string' ? raw.mseId : '';
  if (!mseId || url !== `${MSE_CONSTANTS.URL_PREFIX}${mseId}`) {
    return null;
  }
  if (!Number.isInteger(raw.tabId) || raw.tabId < 0) {
    return null;
  }
  return {
    isMse: true,
    mseId,
    tabId: raw.tabId,
    frameId: Number.isInteger(raw.frameId) && raw.frameId >= 0 ? raw.frameId : 0,
    videoMime: typeof raw.videoMime === 'string' ? raw.videoMime : ''
  };
}

/**
 * Normalizes a single sticker pack item before persisting to chrome.storage.local.
 * HTTP and image data URLs are accepted as is; an mse:// item only with valid MSE fields, which it keeps.
 * @param {object} raw
 * @returns {object | null}
 */
export function normalizeStickerPackItem(raw) {
  if (!raw || typeof raw.url !== 'string' || !raw.url.trim()) {
    return null;
  }
  const url = raw.url.trim();
  const mseFields = normalizeMseFields(raw, url);
  if (!mseFields && !isHttpUrl(url) && !isRasterImageDataUrl(url) && !isSvgDataUrl(url)) {
    return null;
  }
  const normalized = {
    url,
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
  return mseFields ? { ...normalized, ...mseFields } : normalized;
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
export function addToStickerPack(rawItem) {
  const normalized = normalizeStickerPackItem(rawItem);
  if (!normalized) {
    return Promise.reject(new Error('INVALID_URL'));
  }
  return enqueuePackWrite(async () => {
    const existing = await loadStickerPack();
    if (existing.some((entry) => entry.url === normalized.url)) {
      return { items: existing, added: false };
    }
    const updated = [...existing, normalized].slice(-LIMITS.MAX_STICKER_PACK_ITEMS);
    await chrome.storage.local.set({ [STORAGE_KEYS.STICKER_PACK]: updated });
    return { items: updated, added: true };
  });
}

/**
 * Updates trim fields (startSec, durationSec) on a persisted sticker pack item by URL.
 * @param {string} url
 * @param {{ startSec?: number, durationSec?: number }} patch
 * @returns {Promise<Array<object>>}
 */
export function updateStickerPackItem(url, patch) {
  const target = typeof url === 'string' ? url.trim() : '';
  return enqueuePackWrite(async () => {
    const existing = await loadStickerPack();
    if (!target || !patch || typeof patch !== 'object') {
      return existing;
    }
    let changed = false;
    const updated = existing.map((entry) => {
      if (entry.url !== target) {
        return entry;
      }
      changed = true;
      const nextStart = Object.hasOwn(patch, 'startSec')
        ? (Number.isFinite(Number(patch.startSec)) && Number(patch.startSec) > 0 ? Number(patch.startSec) : 0)
        : entry.startSec;
      const nextDur = Object.hasOwn(patch, 'durationSec')
        ? (Number.isFinite(Number(patch.durationSec)) && Number(patch.durationSec) > 0 ? Number(patch.durationSec) : 0)
        : entry.durationSec;
      return { ...entry, startSec: nextStart, durationSec: nextDur };
    });
    if (changed) {
      await chrome.storage.local.set({ [STORAGE_KEYS.STICKER_PACK]: updated });
    }
    return updated;
  });
}

/**
 * Removes a media item by URL from the persistent sticker pack.
 * @param {string} url
 * @returns {Promise<Array<object>>}
 */
export function removeFromStickerPack(url) {
  const target = typeof url === 'string' ? url.trim() : '';
  return enqueuePackWrite(async () => {
    const existing = await loadStickerPack();
    const updated = existing.filter((entry) => entry.url !== target);
    await chrome.storage.local.set({ [STORAGE_KEYS.STICKER_PACK]: updated });
    return updated;
  });
}

/**
 * Clears all items from the persistent sticker pack.
 * @returns {Promise<Array<object>>}
 */
export function clearStickerPack() {
  return enqueuePackWrite(async () => {
    await chrome.storage.local.set({ [STORAGE_KEYS.STICKER_PACK]: [] });
    return [];
  });
}
