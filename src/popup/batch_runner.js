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
  DEFAULT_FILENAMES,
  IMAGE_CONVERT_FORMATS,
  LIMITS,
  MEDIA_TYPES,
  MESSAGE_TYPES
} from '../config/constants.js';
import { localizeError } from './popup_helpers.js';

/**
 * Resolves the target raster conversion format for a batch image item, or empty string if unchanged.
 * @param {object} item
 * @param {string} requestedFormat
 * @returns {string}
 */
function resolveBatchImageConvertFormat(item, requestedFormat) {
  if (!item || item.type !== MEDIA_TYPES.IMAGE) {
    return '';
  }
  const normalized = typeof requestedFormat === 'string' ? requestedFormat.toLowerCase() : '';
  if (normalized !== IMAGE_CONVERT_FORMATS.PNG && normalized !== IMAGE_CONVERT_FORMATS.JPG) {
    return '';
  }
  const ext = (item.ext || '').toLowerCase();
  if (ext === normalized || (normalized === IMAGE_CONVERT_FORMATS.JPG && ext === 'jpeg')) {
    return '';
  }
  return normalized;
}

/** Marks the download requests that belong to a batch, so their card updates stay silent. */
export const BATCH_REQUEST_PREFIX = 'batch_';

/**
 * Whether a download request was issued by a batch.
 * @param {unknown} requestId
 * @returns {boolean}
 */
export function isBatchRequestId(requestId) {
  return typeof requestId === 'string' && requestId.startsWith(BATCH_REQUEST_PREFIX);
}

/**
 * A count of files of a batch, in words, with the singular and plural forms of the locale.
 * @param {'started' | 'cancelled' | 'incomplete'} kind
 * @param {number} count
 * @param {Function} translateFn
 * @returns {string}
 */
function countPhrase(kind, count, translateFn) {
  return count === 1
    ? translateFn(`popup_status_batch_${kind}_one`)
    : translateFn(`popup_status_batch_${kind}_other`, [String(count)]);
}

/**
 * Picks the final banner of a batch from the counters of the background queue.
 * @param {{ startedCount: number, failedCount: number, cancelledCount?: number, partialCount?: number,
 *   lastError: string, aborted: boolean, capped: boolean }} summary startedCount includes the
 *   incomplete files; failedCount does not include the cancelled ones.
 * @param {Function} translateFn
 * @returns {[string, boolean, object?]} setStatusBanner arguments
 */
export function describeBatchOutcome(summary, translateFn) {
  const { startedCount, failedCount, lastError, cancelledCount = 0, partialCount = 0 } = summary;
  if (summary.aborted) {
    return [translateFn(startedCount > 0 ? 'popup_status_batch_stopped' : 'popup_status_download_cancelled'), false];
  }
  const capped = summary.capped
    ? translateFn('popup_status_batch_capped', [String(LIMITS.MAX_BATCH_QUEUE_ITEMS)])
    : '';
  const incomplete = partialCount > 0 ? countPhrase('incomplete', partialCount, translateFn) : '';
  const sentences = (...parts) => parts.filter(Boolean).join(' ');
  if (failedCount > 0) {
    const failure = startedCount > 0
      ? translateFn('popup_status_batch_partial', [
        String(startedCount),
        String(failedCount),
        localizeError(lastError, translateFn)
      ])
      : localizeError(lastError, translateFn);
    const cancelled = cancelledCount > 0 ? `${countPhrase('cancelled', cancelledCount, translateFn)}.` : '';
    return [sentences(failure, cancelled, incomplete, capped), true];
  }
  if (cancelledCount > 0 && startedCount === 0) {
    return [sentences(translateFn('popup_status_download_cancelled'), capped), false];
  }
  if (cancelledCount > 0 || incomplete) {
    const counts = [countPhrase('started', startedCount, translateFn)];
    if (cancelledCount > 0) {
      counts.push(countPhrase('cancelled', cancelledCount, translateFn));
    }
    return [sentences(`${counts.join(', ')}.`, incomplete, capped), false, { warning: true }];
  }
  if (capped) {
    return [capped, false, { warning: true }];
  }
  return [translateFn('popup_status_download_started'), false];
}

/**
 * Releases the batch controls. Only the files this popup queued leave the selection: whatever else
 * the user ticked meanwhile, or in a popup reopened during the batch, stays.
 * @param {{ state: object, renderList?: Function }} deps
 */
function releaseBatch({ state, renderList }) {
  state.batchRunning = false;
  state.batchAbortRequested = false;
  state.batchCapped = false;
  state.batchBannerKey = '';
  if (state.selectedUrls) {
    for (const url of state.batchQueuedUrls || []) {
      state.selectedUrls.delete(url);
    }
    // Files the queue had no room for stay selected, so the next press takes them.
    for (const url of state.batchUnqueuedUrls || []) {
      state.selectedUrls.add(url);
    }
  }
  state.batchQueuedUrls = [];
  state.batchUnqueuedUrls = [];
  if (typeof renderList === 'function') {
    renderList();
  }
}

/**
 * Mirrors one state of the background queue into the popup. A running queue this popup did not
 * start (it was closed and reopened) is adopted so it can still be followed and stopped.
 * @param {object} options
 * @param {object} options.snapshot
 * @param {object} options.state
 * @param {Function} options.translateFn
 * @param {Function} [options.setStatusBanner]
 * @param {Function} [options.renderList]
 * @param {Function} [options.onSummary] Publishes the final banner in place of the default.
 * @returns {object | null} The final summary once the batch has ended, else null.
 */
export function applyBatchSnapshot({ snapshot, state, translateFn, setStatusBanner, renderList, onSummary }) {
  if (!snapshot) {
    return null;
  }
  const banner = typeof setStatusBanner === 'function' ? setStatusBanner : () => {};
  if (snapshot.running) {
    const adopted = !state.batchRunning;
    if (adopted) {
      state.batchRunning = true;
      state.batchAbortRequested = false;
      state.batchBannerKey = 'popup_status_batch_background';
      state.batchQueuedUrls = [];
      state.batchUnqueuedUrls = [];
    }
    if (snapshot.aborted) {
      state.batchAbortRequested = true;
    } else if (!state.batchAbortRequested && snapshot.total > 0) {
      const current = Math.min(snapshot.completed + 1, snapshot.total);
      banner(translateFn(state.batchBannerKey || 'popup_status_batch_progress', [
        String(current),
        String(snapshot.total)
      ]));
    }
    if (adopted && typeof renderList === 'function') {
      renderList();
    }
    return null;
  }
  if (!state.batchRunning) {
    return null;
  }
  const summary = {
    startedCount: snapshot.startedCount || 0,
    failedCount: snapshot.failedCount || 0,
    cancelledCount: snapshot.cancelledCount || 0,
    partialCount: snapshot.partialCount || 0,
    lastError: snapshot.lastError || '',
    aborted: Boolean(state.batchAbortRequested || snapshot.aborted),
    capped: Boolean(state.batchCapped)
  };
  if (typeof onSummary === 'function') {
    onSummary(summary);
  } else {
    banner(...describeBatchOutcome(summary, translateFn));
  }
  releaseBatch({ state, renderList });
  return summary;
}

/**
 * Handles a BATCH_QUEUE_PROGRESS message.
 * @param {object} options Same as applyBatchSnapshot.
 * @returns {object | null}
 */
export function handleBatchProgress(options) {
  options.state.batchProgressSeen = true;
  return applyBatchSnapshot(options);
}

/**
 * Hands a batch of downloads to the background queue, which keeps running when the popup closes.
 * Resolves once the queue has accepted or refused the batch, not when the downloads are done.
 * @param {object} options
 * @param {Array<object>} options.batchItems
 * @param {object} options.state
 * @param {object} options.chromeApi
 * @param {Function} options.translateFn
 * @param {Function} [options.setStatusBanner]
 * @param {Function} [options.hideBatchConfirm]
 * @param {Function} [options.renderList]
 * @param {Function} [options.isFolderFilenameTemplate]
 * @param {Function} [options.registerItems] Receives the payloads before they are sent.
 * @param {Function} [options.onSummary]
 * @returns {Promise<{ accepted: boolean }>}
 */
export async function runBatchDownloads({
  batchItems,
  state,
  chromeApi,
  translateFn,
  setStatusBanner,
  hideBatchConfirm,
  renderList,
  isFolderFilenameTemplate,
  registerItems,
  onSummary
}) {
  if (state.batchRunning || !batchItems || batchItems.length === 0) {
    return { accepted: false };
  }

  state.batchRunning = true;
  state.batchAbortRequested = false;
  state.batchProgressSeen = false;
  state.batchBannerKey = 'popup_status_batch_progress';
  state.batchCapped = batchItems.length > LIMITS.MAX_BATCH_QUEUE_ITEMS;
  state.batchQueuedUrls = batchItems.slice(0, LIMITS.MAX_BATCH_QUEUE_ITEMS).map((item) => item.url);
  state.batchUnqueuedUrls = batchItems.slice(LIMITS.MAX_BATCH_QUEUE_ITEMS).map((item) => item.url);
  if (typeof hideBatchConfirm === 'function') {
    hideBatchConfirm();
  }
  if (typeof renderList === 'function') {
    renderList();
  }

  const allowFolders = typeof isFolderFilenameTemplate === 'function'
    ? isFolderFilenameTemplate(state.settings.filenameTemplate)
    : false;
  const stamp = Date.now();
  const payloads = batchItems.map((item, index) => buildBatchPayload(item, state, {
    allowFolders,
    requestId: `${BATCH_REQUEST_PREFIX}${stamp}_${index}_${Math.random().toString(36).slice(2, 8)}`
  }));

  if (typeof registerItems === 'function') {
    // Cards are known by the item address, which a recoloured payload no longer carries.
    registerItems(payloads.slice(0, LIMITS.MAX_BATCH_QUEUE_ITEMS)
      .map((payload, index) => ({ ...payload, url: batchItems[index].url })));
  }

  let response;
  // A cancel answered meanwhile says nothing: the queue may not have started yet.
  state.batchStartPending = true;
  try {
    response = await chromeApi.runtime.sendMessage({
      type: MESSAGE_TYPES.START_BATCH_QUEUE,
      items: payloads
    });
  } catch (err) {
    response = { ok: false, error: (err && err.message) || 'DOWNLOAD_FAILED' };
  }
  state.batchStartPending = false;
  if (!response || !response.ok) {
    // Nothing was queued: keep the selection so the user can try again.
    state.batchRunning = false;
    state.batchAbortRequested = false;
    state.batchCapped = false;
    state.batchQueuedUrls = [];
    state.batchUnqueuedUrls = [];
    if (typeof setStatusBanner === 'function') {
      setStatusBanner(localizeError((response && response.error) || 'DOWNLOAD_FAILED', translateFn), true);
    }
    if (typeof renderList === 'function') {
      renderList();
    }
    return { accepted: false };
  }
  if (state.batchRunning) {
    // Stop pressed before the queue existed: the first cancel found nothing to stop.
    if (state.batchAbortRequested) {
      chromeApi.runtime.sendMessage({ type: MESSAGE_TYPES.CANCEL_BATCH_QUEUE }).catch(() => {});
    }
    // Progress messages are newer than the answer to the start request.
    if (!state.batchProgressSeen) {
      applyBatchSnapshot({ snapshot: response, state, translateFn, setStatusBanner, renderList, onSummary });
    }
  }
  return { accepted: true };
}

/**
 * Builds the DOWNLOAD_MEDIA payload of one batch item.
 * @param {object} item
 * @param {object} state
 * @param {{ allowFolders: boolean, requestId: string }} options
 * @returns {object}
 */
function buildBatchPayload(item, state, { allowFolders, requestId }) {
  const cardEntry = state.cardsByUrl ? state.cardsByUrl.get(item.url) : null;
  const selectedPlaylistUrl = cardEntry && cardEntry.qualitySelect && !cardEntry.qualitySelect.classList.contains('hidden')
    ? cardEntry.qualitySelect.value
    : item.url;
  // A recoloured SVG is saved in its new colours, as by the single download.
  const recolored = (cardEntry && cardEntry.recoloredSvgUrl) || '';
  const selectedAudioUrl = cardEntry && cardEntry.audioSelect && !cardEntry.audioSelect.classList.contains('hidden')
    ? cardEntry.audioSelect.value
    : '';
  const convertTo = resolveBatchImageConvertFormat(item, state.imageConvertFormat);
  const rasterSizePx = convertTo
    ? (Number(state.imageScalePx) || LIMITS.DEFAULT_SVG_RASTER_SIZE_PX)
    : 0;
  const filename = convertTo
    ? `${(item.suggestedFilename || DEFAULT_FILENAMES.BASE).replace(/\.[^./\\]+$/, '')}.${convertTo}`
    : item.suggestedFilename;
  return {
    url: recolored || item.url,
    playlistUrl: recolored || selectedPlaylistUrl,
    audioUrl: selectedAudioUrl,
    convertTo,
    rasterSizePx,
    svgSymbolId: recolored ? '' : (item.svgSymbolId || ''),
    width: item.width || 0,
    height: item.height || 0,
    isStream: Boolean(item.isStream),
    isMse: Boolean(item.isMse),
    mseId: item.mseId || '',
    frameId: typeof item.frameId === 'number' ? item.frameId : undefined,
    ext: item.ext || '',
    mediaType: item.type || '',
    referer: item.referer || state.activeTabUrl || '',
    tabId: typeof state.activeTabId === 'number' ? state.activeTabId : -1,
    filename,
    allowFolders,
    saveAs: false,
    requestId
  };
}
