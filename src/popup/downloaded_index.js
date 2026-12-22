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

import { DOWNLOAD_STATES, LIMITS, MESSAGE_TYPES, STORAGE_KEYS } from '../config/constants.js';

/**
 * Lists when each address was last saved, from the browser's completed downloads and from the history,
 * which alone knows the address behind an assembled file. A converted or audio-only copy is not the file.
 * @param {object[]} downloads Items of chrome.downloads.search.
 * @param {object[]} history Entries of the download history.
 * @param {(item: object) => boolean} mayBePrivate Tells the browser downloads that must not be reported.
 * @returns {Map<string, number>} Address to the time of its latest download.
 */
function indexDownloads(downloads, history, mayBePrivate) {
  const index = new Map();
  const add = (url, time) => {
    if (url && time > (index.get(url) || 0)) {
      index.set(url, time);
    }
  };
  for (const item of downloads) {
    // The address asked for, not finalUrl: a card holds the address before any redirect.
    if (item.state === DOWNLOAD_STATES.COMPLETE && !item.incognito && !mayBePrivate(item)) {
      add(item.url, Date.parse(item.endTime || item.startTime));
    }
  }
  for (const entry of history) {
    if (entry.state === DOWNLOAD_STATES.COMPLETE && !entry.audioOnly && !entry.convertTo) {
      add(entry.url, entry.timestamp);
    }
  }
  return index;
}

/**
 * Tells which browser downloads may come from a private window without saying so: those of this
 * extension that it kept the id of, or made before it kept any. The others are marked by the browser.
 * @param {object | null} stored Values read from storage.
 * @param {string | undefined} ownId Id of the extension.
 * @returns {(item: object) => boolean}
 */
function privateDownloadTest(stored, ownId) {
  const ids = new Set(stored?.[STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS]);
  const since = stored?.[STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE];
  return (item) => ids.has(item.id) || (
    Boolean(item.byExtensionId)
    && (!ownId || item.byExtensionId === ownId)
    && !(Number.isFinite(since) && Date.parse(item.startTime) >= since)
  );
}

/**
 * Reads what has already been downloaded. Never rejects: a source that fails or is missing adds nothing.
 * @param {object} chromeApi
 * @returns {Promise<{ index: Map<string, number>, clearedAt: number }>}
 */
export async function readDownloaded(chromeApi) {
  const attempt = async (read, fallback) => {
    try {
      return (await read()) || fallback;
    } catch {
      return fallback;
    }
  };
  // The private ids are read after the search: the worker keeps one as soon as its download exists.
  const readBrowser = async () => {
    const downloads = await attempt(() => chromeApi.downloads.search({
      state: DOWNLOAD_STATES.COMPLETE,
      orderBy: ['-startTime'],
      limit: LIMITS.MAX_DOWNLOADED_SEARCH_RESULTS
    }), []);
    const stored = await attempt(() => chromeApi.storage.local.get(
      [STORAGE_KEYS.DOWNLOADED_CLEARED_AT, STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS, STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE]
    ), null);
    return { downloads, stored };
  };
  const [{ downloads, stored }, history] = await Promise.all([
    readBrowser(),
    attempt(async () => (await chromeApi.runtime.sendMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY })).history, [])
  ]);
  // Without the private ids any browser download may be one of them: none is reported.
  return {
    index: indexDownloads(
      stored ? downloads : [],
      history,
      privateDownloadTest(stored, chromeApi.runtime?.id)
    ),
    clearedAt: Number(stored?.[STORAGE_KEYS.DOWNLOADED_CLEARED_AT]) || 0
  };
}

/**
 * Keeps the time of a history clear, so the marks it removed do not come back.
 * @param {object} chromeApi
 * @param {number} time
 * @returns {Promise<void>}
 */
export async function saveClearedAt(chromeApi, time) {
  try {
    await chromeApi.storage.local.set({ [STORAGE_KEYS.DOWNLOADED_CLEARED_AT]: time });
  } catch {
    // Without storage the marks are only gone until the popup closes.
  }
}
