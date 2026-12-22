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

/**
 * Keeps the file names of our downloads in Chromium: once any extension listens to
 * onDeterminingFilename, the name given to downloads.download is dropped unless we give it again
 * from a listener of our own. That listener erases the names others gave to their downloads, so it
 * is registered only while a name of ours waits. Names stay in memory: private windows.
 * Among listening extensions the one updated last decides: one updated after us still erases the name.
 */

const IGNORED_HANDLE = Object.freeze({ started: () => {}, drop: () => {} });

/**
 * @param {string} url
 * @returns {string} The address as a download item reports it, or as given when it cannot be parsed.
 */
function normalizeAddress(url) {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

/**
 * @param {{
 *   downloads: { onDeterminingFilename?: { addListener: Function, removeListener: Function } },
 *   extensionId: string,
 *   timeoutMs: number
 * }} deps timeoutMs is how long a started download may wait for its naming event.
 * @returns {{
 *   expect: (url: string, filename: string) => { started: (downloadId?: number) => void, drop: () => void },
 *   releaseStaleListener: () => void
 * }}
 */
export function createDownloadNames({ downloads, extensionId, timeoutMs }) {
  /** Oldest first; the same address can wait twice. */
  const waiting = [];

  /** @returns {boolean} False without the event (Firefox) or when the listener is refused. */
  function listen() {
    try {
      const event = downloads.onDeterminingFilename;
      if (!event) {
        return false;
      }
      event.addListener(onDeterminingFilename);
      return true;
    } catch {
      return false;
    }
  }

  function unlisten() {
    downloads.onDeterminingFilename?.removeListener(onDeterminingFilename);
  }

  function remove(entry) {
    const index = waiting.indexOf(entry);
    if (index < 0) {
      return;
    }
    waiting.splice(index, 1);
    clearTimeout(entry.timer);
    if (waiting.length === 0) {
      unlisten();
    }
  }

  // Never returns true: the browser would then wait for an answer that does not come.
  function onDeterminingFilename(item, suggest) {
    if (item.byExtensionId !== extensionId) {
      return;
    }
    const address = normalizeAddress(item.url);
    // A name bound to another id belongs to that download, whatever its address.
    const unbound = waiting.filter((candidate) => candidate.downloadId === null);
    const entry = waiting.find((candidate) => candidate.downloadId === item.id)
      || unbound.find((candidate) => candidate.address === address)
      || (waiting.length === 1 ? unbound[0] : undefined);
    if (!entry) {
      return;
    }
    suggest({ filename: entry.filename, conflictAction: 'uniquify' });
    remove(entry);
  }

  return {
    expect(url, filename) {
      if (waiting.length === 0 && !listen()) {
        return IGNORED_HANDLE;
      }
      const entry = { address: normalizeAddress(url), filename, downloadId: null, timer: undefined };
      waiting.push(entry);
      return {
        started(downloadId) {
          if (typeof downloadId !== 'number') {
            remove(entry);
          } else if (waiting.includes(entry)) {
            entry.downloadId = downloadId;
            entry.timer = setTimeout(() => remove(entry), timeoutMs);
          }
        },
        drop: () => remove(entry)
      };
    },
    releaseStaleListener() {
      if (waiting.length === 0 && listen()) {
        unlisten();
      }
    }
  };
}
