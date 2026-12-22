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

import {
  BROWSER_DOWNLOAD_CANCEL_REASONS,
  BROWSER_DOWNLOAD_FORBIDDEN_REASON,
  DOWNLOAD_ERROR_CODES,
  DOWNLOAD_STATES,
  LIMITS,
  MESSAGE_TYPES,
  STORAGE_KEYS
} from '../config/constants.js';

const CANCEL_REASONS = new Set(BROWSER_DOWNLOAD_CANCEL_REASONS);
const BROWSER_STATES = new Set([
  DOWNLOAD_STATES.IN_PROGRESS,
  DOWNLOAD_STATES.COMPLETE,
  DOWNLOAD_STATES.INTERRUPTED
]);

/**
 * Maps the interrupt reason of a browser download to an internal error code.
 * @param {unknown} reason chrome.downloads InterruptReason value.
 * @returns {string} A DOWNLOAD_ERROR_CODES value.
 */
export function mapDownloadError(reason) {
  const value = typeof reason === 'string' ? reason : '';
  if (value === 'SERVER_FORBIDDEN' || value === 'SERVER_UNAUTHORIZED') {
    return DOWNLOAD_ERROR_CODES.FORBIDDEN;
  }
  if (value.startsWith('NETWORK_')) {
    return DOWNLOAD_ERROR_CODES.NETWORK;
  }
  if (value.startsWith('SERVER_')) {
    return DOWNLOAD_ERROR_CODES.SERVER;
  }
  if (value.startsWith('FILE_')) {
    return DOWNLOAD_ERROR_CODES.DISK;
  }
  return DOWNLOAD_ERROR_CODES.GENERIC;
}

/**
 * Firefox reports a paused download as interrupted, with USER_CANCELED as its error. It is not over.
 * Chromium keeps the paused flag on a download cancelled while paused: only one that can resume is paused.
 * @param {{ state?: string, paused?: boolean, canResume?: boolean }} item
 * @returns {boolean}
 */
export function isPaused(item) {
  return item.state === DOWNLOAD_STATES.INTERRUPTED && item.paused === true && item.canResume !== false;
}

/**
 * Finds the browser item of a history entry. Firefox reuses download ids after a restart, so an item
 * that started well after the entry received its id is another download. Entries written before that
 * moment was stored fall back to their own time.
 * @param {{ search: Function }} downloads
 * @param {{ downloadId?: number | null, downloadIdSetAt?: number, timestamp: number }} entry
 * @returns {Promise<object | null>}
 */
export async function findHistoryDownload(downloads, entry) {
  if (typeof entry.downloadId !== 'number') {
    return null;
  }
  const found = await downloads.search({ id: entry.downloadId });
  const item = (Array.isArray(found) && found[0]) || null;
  const startedAt = item && item.startTime ? Date.parse(item.startTime) : Number.NaN;
  const idSetAt = entry.downloadIdSetAt || entry.timestamp;
  return startedAt > idSetAt + LIMITS.DOWNLOAD_ID_START_TOLERANCE_MS ? null : item;
}

/**
 * Builds the history patch and message state of a browser download item seen outside the tracker.
 * @param {{ state?: string, error?: string }} item
 * @returns {{ cancelled: boolean, patch: { state: string, ok: boolean, error: string } | null }}
 */
function describeBrowserItem(item) {
  if (item.state === DOWNLOAD_STATES.COMPLETE) {
    return { cancelled: false, patch: { state: DOWNLOAD_STATES.COMPLETE, ok: true, error: '' } };
  }
  if (item.state !== DOWNLOAD_STATES.INTERRUPTED || isPaused(item)) {
    return { cancelled: false, patch: null };
  }
  if (CANCEL_REASONS.has(item.error)) {
    return { cancelled: true, patch: null };
  }
  return {
    cancelled: false,
    patch: { state: DOWNLOAD_STATES.INTERRUPTED, ok: false, error: mapDownloadError(item.error) }
  };
}

/**
 * Follows browser downloads to their real end: keeps one session record per download id (so a worker
 * restart loses nothing), mirrors the outcome into the history and notifies the UI.
 * Every operation on one id runs on its own chain, and none of them ever rejects the chain.
 * A record is { requestId, tabId, historyId, incognito, retry, url, name }; for a private origin
 * historyId, retry, url and name are dropped here, so nothing identifying can reach the session storage.
 * With retryForbidden, a record carrying a retry payload gets one other attempt when the server refuses
 * it; nothing is announced until that attempt has ended.
 * @param {{
 *   session: { get: Function, set: Function, remove: Function, getKeys?: Function },
 *   downloads: { search: Function, erase?: Function },
 *   updateHistory: (id: string, patch: object) => Promise<void>,
 *   removeHistory: (id: string) => Promise<void>,
 *   notify: (message: object, tabId: number) => void,
 *   retryForbidden?: (record: object) => Promise<number>,
 *   cancelBuild?: (requestId: string) => Promise<void>,
 *   onFailed?: (record: object, error: string) => Promise<void>,
 *   onCompleted?: (record: object) => Promise<void>,
 *   onDismissed?: (record: object) => Promise<void>,
 *   maxTracked?: number
 * }} deps retryForbidden resolves with the id of the download that replaces the refused one; cancelBuild
 *   cancels what a second attempt left running under its request id.
 */
export function createDownloadTracker(deps) {
  const { session, downloads, updateHistory, removeHistory, notify, retryForbidden } = deps;
  const maxTracked = typeof deps.maxTracked === 'number' ? deps.maxTracked : LIMITS.MAX_TRACKED_DOWNLOADS;
  /** Mirror of the session records: keeps tracking alive when a session write fails (full quota). */
  const memory = new Map();
  const chains = new Map();
  /** Ids whose second attempt runs in this worker; a record says so even after a restart. */
  const retrying = new Set();

  const storageKey = (downloadId) => `${STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX}${downloadId}`;

  function enqueue(downloadId, task) {
    const next = (chains.get(downloadId) || Promise.resolve())
      .then(task)
      .catch(() => {})
      .finally(() => {
        if (chains.get(downloadId) === next) {
          chains.delete(downloadId);
        }
      });
    chains.set(downloadId, next);
    return next;
  }

  async function read(downloadId) {
    if (memory.has(downloadId)) {
      return memory.get(downloadId);
    }
    const key = storageKey(downloadId);
    const stored = await session.get(key);
    return stored[key] || null;
  }

  async function write(downloadId, record) {
    memory.set(downloadId, record);
    await session.set({ [storageKey(downloadId)]: record }).catch(() => {});
  }

  async function drop(downloadId) {
    memory.delete(downloadId);
    await session.remove(storageKey(downloadId)).catch(() => {});
  }

  function announce(downloadId, record, state, error = '') {
    notify({
      type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED,
      downloadId,
      requestId: record.requestId,
      state,
      error
    }, record.tabId);
  }

  async function searchItem(downloadId) {
    const found = await downloads.search({ id: downloadId });
    return (Array.isArray(found) && found[0]) || null;
  }

  async function patchHistory(record, patch) {
    if (record.historyId) {
      await updateHistory(record.historyId, patch);
    }
  }

  async function forgetHistory(record) {
    if (record.historyId) {
      await removeHistory(record.historyId);
    }
  }

  async function settleInterrupted(downloadId, record, error) {
    // Not dropped: the user can resume an interrupted download from the browser.
    await write(downloadId, { ...record, retrying: false, state: DOWNLOAD_STATES.INTERRUPTED, error });
    await patchHistory(record, { state: DOWNLOAD_STATES.INTERRUPTED, ok: false, error });
    if (deps.onFailed) {
      await deps.onFailed(record, error);
    }
    announce(downloadId, record, DOWNLOAD_STATES.INTERRUPTED, error);
  }

  /** The user cancelled or removed the download: whatever it had to report has been seen. */
  async function dismiss(record) {
    if (deps.onDismissed) {
      await deps.onDismissed(record);
    }
  }

  async function settleCancelled(downloadId, record) {
    await drop(downloadId);
    await forgetHistory(record);
    await dismiss(record);
    announce(downloadId, record, DOWNLOAD_STATES.CANCELLED);
  }

  /** Runs the second attempt of a refused download, then settles the first one according to it. */
  async function retry(downloadId, record, firstError) {
    let nextId;
    try {
      nextId = await retryForbidden(record);
    } catch (err) {
      await enqueue(downloadId, async () => {
        retrying.delete(downloadId);
        if (err && err.message === 'DOWNLOAD_CANCELLED') {
          await settleCancelled(downloadId, record);
        } else {
          // The first refusal is what the user needs to know, not how the second attempt failed.
          await settleInterrupted(downloadId, { ...record, retry: null }, firstError);
        }
      });
      return;
    }
    await enqueue(downloadId, async () => {
      retrying.delete(downloadId);
      await drop(downloadId);
      if (typeof downloads.erase === 'function') {
        await Promise.resolve(downloads.erase({ id: downloadId })).catch(() => {});
      }
      await patchHistory(record, {
        state: DOWNLOAD_STATES.IN_PROGRESS,
        ok: true,
        error: '',
        downloadId: nextId,
        downloadIdSetAt: Date.now()
      });
      announce(nextId, record, DOWNLOAD_STATES.IN_PROGRESS);
    });
    await follow(nextId, {
      requestId: record.requestId,
      tabId: record.tabId,
      historyId: record.historyId,
      incognito: record.incognito,
      url: record.url,
      name: record.name
    });
  }

  /**
   * Settles a second attempt a stopped worker left behind: it will never end, so the refusal is reported.
   * Its file may still be fetched elsewhere, so the build is cancelled too. An empty id is never sent:
   * it cancels every build.
   */
  async function settleOrphan(downloadId, record) {
    if (deps.cancelBuild && record.requestId) {
      await Promise.resolve(deps.cancelBuild(record.requestId)).catch(() => {});
    }
    await settleInterrupted(downloadId, record, record.error);
  }

  /** Applies one observed browser state to a tracked record. Repeating a state changes nothing. */
  async function apply(downloadId, record, browserState, reason) {
    if (record.retrying) {
      return;
    }
    if (browserState === DOWNLOAD_STATES.COMPLETE) {
      await drop(downloadId);
      // Firefox rewrites the start time of a resumed download: without a fresh mark, findHistoryDownload
      // would later take the file for another download.
      await patchHistory(record, { state: DOWNLOAD_STATES.COMPLETE, ok: true, error: '', downloadIdSetAt: Date.now() });
      if (deps.onCompleted) {
        await deps.onCompleted(record);
      }
      announce(downloadId, record, DOWNLOAD_STATES.COMPLETE);
      return;
    }
    if (browserState === DOWNLOAD_STATES.IN_PROGRESS) {
      if (record.state === DOWNLOAD_STATES.INTERRUPTED) {
        await write(downloadId, { ...record, state: browserState, error: '' });
        await patchHistory(record, { state: browserState, ok: true, error: '' });
        announce(downloadId, record, browserState);
      }
      return;
    }
    if (CANCEL_REASONS.has(reason)) {
      await settleCancelled(downloadId, record);
      return;
    }
    const error = mapDownloadError(reason);
    if (record.state === DOWNLOAD_STATES.INTERRUPTED && record.error === error) {
      return;
    }
    if (reason === BROWSER_DOWNLOAD_FORBIDDEN_REASON && record.retry && retryForbidden) {
      const pending = { ...record, retry: null, retrying: true, state: DOWNLOAD_STATES.INTERRUPTED, error };
      retrying.add(downloadId);
      await write(downloadId, pending);
      // Not awaited: the attempt can take minutes and settles through this same chain.
      retry(downloadId, record, error).catch(() => {});
      return;
    }
    await settleInterrupted(downloadId, record, error);
  }

  async function evictOverflow() {
    const keys = typeof session.getKeys === 'function'
      ? await session.getKeys()
      : Object.keys(await session.get(null));
    const tracked = keys.filter((key) => key.startsWith(STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX));
    if (tracked.length <= maxTracked) {
      return;
    }
    const stored = await session.get(null);
    const evictionOrder = tracked
      .map((key) => {
        const record = stored[key] || {};
        return {
          id: Number(key.slice(STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX.length)),
          // A record awaiting its second attempt is still being transferred.
          stopped: record.state === DOWNLOAD_STATES.INTERRUPTED && !record.retrying,
          createdAt: record.createdAt || 0
        };
      })
      .sort((a, b) => b.stopped - a.stopped || a.createdAt - b.createdAt || a.id - b.id);
    for (const entry of evictionOrder.slice(0, tracked.length - maxTracked)) {
      await drop(entry.id);
    }
  }

  /** Re-reads the browser item of a tracked download; a vanished item ends as UNKNOWN. */
  function reconcile(downloadId) {
    return enqueue(downloadId, async () => {
      const record = await read(downloadId);
      if (!record) {
        return;
      }
      if (record.retrying) {
        if (!retrying.has(downloadId)) {
          await settleOrphan(downloadId, record);
        }
        return;
      }
      const item = await searchItem(downloadId);
      if (!item) {
        await drop(downloadId);
        await patchHistory(record, { state: DOWNLOAD_STATES.UNKNOWN });
        announce(downloadId, record, DOWNLOAD_STATES.UNKNOWN);
        return;
      }
      if (BROWSER_STATES.has(item.state) && !isPaused(item)) {
        await apply(downloadId, record, item.state, item.error);
      }
    });
  }

  /**
   * Starts following a download, then reads its current state once: it may have ended before the
   * record existed, and that change event is gone.
   * @param {number} downloadId
   * @param {{ requestId: string, tabId: number, historyId?: string, incognito?: boolean, retry?: object | null,
   *   url?: string, name?: string }} details
   * @returns {Promise<void>}
   */
  async function follow(downloadId, {
    requestId, tabId, historyId = '', incognito = false, retry = null, url = '', name = ''
  }) {
    await enqueue(downloadId, async () => {
      await write(downloadId, {
        requestId,
        tabId,
        historyId: incognito ? '' : historyId,
        incognito,
        retry: incognito ? null : retry,
        url: incognito ? '' : url,
        name: incognito ? '' : name,
        state: DOWNLOAD_STATES.IN_PROGRESS,
        error: '',
        createdAt: Date.now()
      });
      await evictOverflow();
    });
    await reconcile(downloadId);
  }

  /**
   * Handles a chrome.downloads.onChanged delta.
   * @param {{ id: number, state?: { current?: string }, error?: { current?: string },
   *   paused?: { current?: boolean } }} delta
   * @returns {Promise<void>}
   */
  function handleChanged(delta) {
    const state = delta && delta.state && delta.state.current;
    const paused = delta && delta.paused && delta.paused.current;
    if (!BROWSER_STATES.has(state)) {
      // Cancelling a paused download may change the paused flag only: read where it stands.
      return paused === false ? reconcile(delta.id) : Promise.resolve();
    }
    return enqueue(delta.id, async () => {
      const record = await read(delta.id);
      if (!record) {
        return;
      }
      let reason = delta.error && delta.error.current;
      if (state === DOWNLOAD_STATES.INTERRUPTED) {
        if (paused === true) {
          return;
        }
        // Without the flag or the reason in the delta, only the item tells a pause from a cancel.
        if (paused === undefined || !reason) {
          const item = await searchItem(delta.id);
          if (item && isPaused(item)) {
            return;
          }
          reason = reason || (item && item.error);
        }
      }
      await apply(delta.id, record, state, reason);
    });
  }

  /**
   * Stops following a download the user removed from the browser list.
   * @param {number} downloadId
   * @returns {Promise<void>}
   */
  function handleErased(downloadId) {
    return enqueue(downloadId, async () => {
      if (retrying.has(downloadId)) {
        return;
      }
      const record = await read(downloadId);
      await drop(downloadId);
      if (record && record.state === DOWNLOAD_STATES.INTERRUPTED) {
        await dismiss(record);
      }
    });
  }

  /**
   * Brings a history entry still marked in progress up to date. Never assumes completion: a download
   * the browser no longer knows ends as UNKNOWN.
   * @param {{ id: string, downloadId?: number | null, downloadIdSetAt?: number, timestamp: number }} entry
   * @returns {Promise<void>}
   */
  async function reconcileEntry(entry) {
    const record = typeof entry.downloadId === 'number' ? await read(entry.downloadId) : null;
    if (record && record.historyId === entry.id) {
      await reconcile(entry.downloadId);
      return;
    }
    const item = await findHistoryDownload(downloads, entry);
    if (!item) {
      await updateHistory(entry.id, { state: DOWNLOAD_STATES.UNKNOWN });
      return;
    }
    const { cancelled, patch } = describeBrowserItem(item);
    if (cancelled) {
      await removeHistory(entry.id);
    } else if (patch) {
      await updateHistory(entry.id, patch);
    }
  }

  /**
   * Settles the second attempts a stopped worker left behind, reporting their first refusal. Attempts
   * started by this instance are left alone. To be called once, when the worker starts.
   * @returns {Promise<void>}
   */
  async function settleOrphanedRetries() {
    const stored = await session.get(null);
    const orphans = Object.keys(stored)
      .filter((key) => key.startsWith(STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX) && stored[key].retrying)
      .map((key) => Number(key.slice(STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX.length)));
    await Promise.all(orphans.map((downloadId) => enqueue(downloadId, async () => {
      const record = await read(downloadId);
      if (record && record.retrying && !retrying.has(downloadId)) {
        await settleOrphan(downloadId, record);
      }
    })));
  }

  return { follow, handleChanged, handleErased, reconcile, reconcileEntry, settleOrphanedRetries };
}
