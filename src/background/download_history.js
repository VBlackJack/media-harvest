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

import { DOWNLOAD_STATES, LIMITS, STORAGE_KEYS } from '../config/constants.js';

let historyWriteChain = Promise.resolve();

const KNOWN_STATES = new Set(Object.values(DOWNLOAD_STATES));

/**
 * Reads recorded recent download history from chrome.storage.local.
 * @returns {Promise<Array<object>>}
 */
export async function getDownloadHistory() {
  if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.get !== 'function') {
    return [];
  }
  const stored = await chrome.storage.local.get(STORAGE_KEYS.DOWNLOAD_HISTORY);
  const list = stored && stored[STORAGE_KEYS.DOWNLOAD_HISTORY];
  return Array.isArray(list) ? list : [];
}

/**
 * Clears all entries in recent download history storage.
 * @returns {Promise<void>}
 */
export function clearDownloadHistory() {
  if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.remove !== 'function') {
    return Promise.resolve();
  }
  historyWriteChain = historyWriteChain.then(async () => {
    try {
      await chrome.storage.local.remove(STORAGE_KEYS.DOWNLOAD_HISTORY);
    } catch {
      // Ignore transient storage remove errors
    }
  });
  return historyWriteChain;
}

/**
 * Appends a download record to recent history capped to LIMITS.MAX_DOWNLOAD_HISTORY.
 * @param {object} entry
 * @returns {Promise<string>} Id of the new entry, or an empty string when nothing was written.
 */
export function recordDownloadHistory(entry) {
  if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.set !== 'function') {
    return Promise.resolve('');
  }
  const item = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    url: typeof entry.url === 'string' ? entry.url : '',
    playlistUrl: typeof entry.playlistUrl === 'string' ? entry.playlistUrl : '',
    audioUrl: typeof entry.audioUrl === 'string' ? entry.audioUrl : '',
    referer: typeof entry.referer === 'string' ? entry.referer : '',
    filename: typeof entry.filename === 'string' ? entry.filename : '',
    isStream: Boolean(entry.isStream),
    isMse: Boolean(entry.isMse),
    audioOnly: Boolean(entry.audioOnly),
    qualityPreference: typeof entry.qualityPreference === 'string' ? entry.qualityPreference : '',
    mediaType: typeof entry.mediaType === 'string' ? entry.mediaType : '',
    downloadCategory: typeof entry.downloadCategory === 'string' ? entry.downloadCategory : '',
    convertTo: typeof entry.convertTo === 'string' ? entry.convertTo : '',
    rasterSizePx: Number.isFinite(entry.rasterSizePx) ? entry.rasterSizePx : 0,
    svgSymbolId: typeof entry.svgSymbolId === 'string' ? entry.svgSymbolId : '',
    downloadId: typeof entry.downloadId === 'number' ? entry.downloadId : null,
    downloadIdSetAt: typeof entry.downloadId === 'number' ? Date.now() : 0,
    state: KNOWN_STATES.has(entry.state)
      ? entry.state
      : (entry.ok ? DOWNLOAD_STATES.UNKNOWN : DOWNLOAD_STATES.INTERRUPTED),
    ok: Boolean(entry.ok),
    error: typeof entry.error === 'string' ? entry.error : '',
    timestamp: Date.now()
  };
  const written = historyWriteChain
    .then(async () => {
      const prev = await getDownloadHistory();
      const deduped = prev.filter((p) => !(p.url === item.url && p.filename === item.filename && Boolean(p.audioOnly) === item.audioOnly));
      const next = [item, ...deduped].slice(0, LIMITS.MAX_DOWNLOAD_HISTORY);
      await chrome.storage.local.set({ [STORAGE_KEYS.DOWNLOAD_HISTORY]: next });
      return item.id;
    })
    .catch(() => '');
  historyWriteChain = written;
  return written;
}

/**
 * Rewrites the stored list on the history write chain. Failures are ignored, and nothing is written
 * when the transform returns null.
 * @param {(list: Array<object>) => Array<object> | null} transform
 * @returns {Promise<void>}
 */
function rewriteHistory(transform) {
  if (!chrome.storage || !chrome.storage.local || typeof chrome.storage.local.set !== 'function') {
    return Promise.resolve();
  }
  historyWriteChain = historyWriteChain
    .then(async () => {
      const next = transform(await getDownloadHistory());
      if (next) {
        await chrome.storage.local.set({ [STORAGE_KEYS.DOWNLOAD_HISTORY]: next });
      }
    })
    .catch(() => {});
  return historyWriteChain;
}

/**
 * Patches one history entry. A no-op when the entry is gone (cleared, deduplicated or over the cap).
 * @param {string} id
 * @param {{ state?: string, ok?: boolean, error?: string, downloadId?: number, downloadIdSetAt?: number }} patch
 * @returns {Promise<void>}
 */
export function updateDownloadHistoryEntry(id, patch) {
  return rewriteHistory((list) => (
    list.some((entry) => entry.id === id)
      ? list.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry))
      : null
  ));
}

/**
 * Removes one history entry, when it is still there.
 * @param {string} id
 * @returns {Promise<void>}
 */
export function removeDownloadHistoryEntry(id) {
  return rewriteHistory((list) => (
    list.some((entry) => entry.id === id) ? list.filter((entry) => entry.id !== id) : null
  ));
}
