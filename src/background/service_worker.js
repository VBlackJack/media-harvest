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
  ANIMATED_EXPORT_PRESETS,
  ANIMATED_FIT_MODES,
  ANIMATED_PRESET_SPECS,
  AUDIO_EXPORT_FORMATS,
  AUDIO_EXTENSIONS,
  BADGE_CONFIG,
  DEFAULT_FILENAMES,
  DOM_SCANNER_SCRIPT_PATH,
  DOWNLOAD_CATEGORIES,
  DOWNLOAD_FILE_MISSING_ERROR,
  DOWNLOAD_STATES,
  FILENAME_TEMPLATES,
  GENERATED_REQUEST_ID,
  IMAGE_CONVERT_FORMATS,
  FALLBACK_IMAGE_EXTENSION,
  IMAGE_EXTENSIONS,
  LAZY_IMAGE_SRC_ATTRIBUTES,
  LAZY_IMAGE_SRCSET_ATTRIBUTES,
  LAZY_SOURCE_SRCSET_ATTRIBUTES,
  LIMITS,
  LIVE_RECORD_END_REASONS,
  MEDIA_SOURCES,
  MEDIA_TYPES,
  MESSAGE_TYPES,
  MSE_CONSTANTS,
  NATIVE_HOST,
  PAGE_BUTTON_REQUEST_ID_PREFIXES,
  FIREFOX_BACKGROUND_PAGE_PATH,
  OFFSCREEN_DOCUMENT_PATH,
  OFFSCREEN_MESSAGE_TARGET,
  OFFSCREEN_TRANSPORT_MODES,
  STORAGE_KEYS,
  STREAM_SAVER_PATH,
  SUBTITLE_EXTENSIONS,
  USER_CANCELLED_DOWNLOAD_PATTERN,
  VIDEO_EXTENSIONS,
  X_INTEGRATION,
  ZIP_RENAME_MODES
} from '../config/constants.js';
import { parseDashManifest } from '../shared/dash_parser.js';
import {
  applyDownloadFolder,
  getDownloadFolder,
  getStreamSaverPickerOptions,
  resolveArchiveCategory,
  resolveDownloadCategory
} from '../shared/download_folders.js';
import {
  fetchWithManagedTimeout,
  isDashDescriptor,
  looksLikeDashXml
} from '../shared/fetch_utils.js';
import { estimateHlsBytes, parseHlsPlaylist } from '../shared/hls_parser.js';
import {
  classifyMedia,
  classifyMseMime,
  deduplicateMedia,
  cleanMediaTitle,
  deriveFilenameStem,
  isDownloadableMediaUrl,
  isHttpUrl,
  isMseUrl,
  pruneDomCoveredImages,
  readImageFormatExtension,
  resolveMediaSizeBytes,
  resolveNamingTitle,
  sanitizeFilename,
  buildPageFolderName
} from '../shared/media_classifier.js';
import { attachVideoPreviews, extractMediaId } from '../shared/preview_matcher.js';
import {
  findCompanionAudioUrl,
  findMatchingStreamForDirectUrl,
  findSiblingStreamAudioUrl,
  isLikelyAudioOnlyStreamUrl,
  isLikelyVideoOnlyDirectUrl,
  mergeCapturedMediaEntry,
  rankVideoCandidates
} from '../shared/stream_selector.js';
import {
  addTemporaryRefererRule,
  attachDownloadDnrRule,
  attachSaverTabDnrRule,
  detachDownloadDnrRule,
  detachSaverTabDnrRule,
  extendRefererRuleDomains,
  pruneOrphanedSessionDnrRules,
  removeTemporaryRefererRule,
  withTemporaryRefererRule
} from './dnr_manager.js';
import {
  cancelCompanionDownload,
  checkCompanionStatus,
  downloadWithCompanion,
  isFirefoxBrowser,
  stripKnownMediaExtension
} from './companion_client.js';
import {
  clearDownloadHistory,
  getDownloadHistory,
  recordDownloadHistory,
  rememberPrivateDownloadId,
  forgetPrivateDownloadId,
  startTrackingPrivateDownloads,
  removeDownloadHistoryEntry,
  updateDownloadHistoryEntry
} from './download_history.js';
import { createDownloadNames } from './download_names.js';
import { createDownloadTracker, findHistoryDownload, isPaused } from './download_tracker.js';
import { readTabFailures, tabFailuresKey, withFailure, withoutFailures, writeTabFailures } from './tab_failures.js';
import {
  addToStickerPack,
  clearStickerPack,
  loadStickerPack,
  normalizeStickerPackItem,
  removeFromStickerPack,
  updateStickerPackItem
} from './sticker_pack_store.js';
import { buildStickerPackMseSubId, resolveStickerPackItemCap } from '../shared/sticker_pack_rules.js';
import { createBackgroundBatchQueue } from './batch_queue.js';
import { createOffscreenTransport } from './offscreen_transport.js';
import {
  applyFilenameTemplate,
  getTemplateLeafName,
  isFolderFilenameTemplate,
  loadSettings
} from '../shared/settings.js';

const VALID_DOWNLOAD_CATEGORIES = new Set(Object.values(DOWNLOAD_CATEGORIES));
const FILENAME_ERROR_PATTERN = /invalid filename|filename/i;
const AUDIO_MIME_PREFIX = 'audio/';
const ANIMATED_REQUEST_ID_PREFIX = 'anim_';
const REQUEST_ID_PREFIXES = Object.freeze({
  SUBTITLE: 'sub_',
  CAPTURE: 'cap_',
  PACK: 'pack_',
  ZIP: 'zip_',
  SAVER_JOB: 'saver_',
  DOWNLOAD: 'dl_'
});

/**
 * Builds a generated id: prefix, timestamp, then a short base-36 random suffix.
 * @param {string} prefix
 * @returns {string}
 */
function generateRequestId(prefix) {
  const randomSuffix = Math.random()
    .toString(GENERATED_REQUEST_ID.RANDOM_RADIX)
    .slice(GENERATED_REQUEST_ID.RANDOM_START, GENERATED_REQUEST_ID.RANDOM_END);
  return `${prefix}${Date.now()}_${randomSuffix}`;
}

const tabWriteQueues = new Map();
/** Network entries queued but not yet written, by tab, oldest first. */
const pendingNetworkEntries = new Map();
const activeBuilds = new Map();
let offscreenLifecycleQueue = Promise.resolve();
let activeOffscreenBuilds = 0;
const downloadKeepAliveReleases = new Map();
/** Job requestId -> id of its per-download Referer rule, for the lifetime of that rule (lost on a worker restart). */
const refererRuleIdsByRequest = new Map();
/**
 * Blob URLs of in-flight downloads, by download id. Mirrors the session-storage mapping so cleanup
 * still works when that best-effort write failed (full quota); lost on a worker restart.
 */
const inFlightDownloadBlobs = new Map();
/** Inspected manifest URL -> related variant, audio, init and segment URLs, oldest first. */
const inspectedStreams = new Map();

/**
 * Single gateway to the offscreen handlers: a real offscreen document on Chrome, in-process
 * dispatch inside the background page on Firefox. The offscreen module is only loaded lazily
 * (dynamic import) so Chrome service workers never evaluate it.
 */
const offscreenTransport = createOffscreenTransport({
  documentPath: OFFSCREEN_DOCUMENT_PATH,
  loadInProcessModule: () => import('../offscreen/offscreen.js'),
  inProcessSenderPath: FIREFOX_BACKGROUND_PAGE_PATH,
  onLocalMessage: (message) => {
    if (message && message.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS) {
      handleDownloadProgressMessage(message);
    }
  },
  onExtendRefererScope: (message, sender) => handleExtendRefererScope(message, sender),
  keepAliveIntervalMs: LIMITS.EVENT_PAGE_KEEPALIVE_INTERVAL_MS
});
offscreenTransport.registerBridgeListener();

const downloadNames = createDownloadNames({
  downloads: chrome.downloads,
  extensionId: chrome.runtime.id,
  timeoutMs: LIMITS.DOWNLOAD_NAME_WAIT_MS
});
// A worker stopped while listening leaves a registration behind that delays every later download.
downloadNames.releaseStaleListener();

const backgroundBatchQueue = createBackgroundBatchQueue({
  executeItem: (item) => handleDownloadMedia(
    item,
    typeof item.privateOrigin === 'boolean' ? { incognito: item.privateOrigin } : undefined
  ),
  cancelRequest: (reqId) => cancelDownloadBuild(reqId),
  holdKeepAlive: () => offscreenTransport.holdKeepAlive()
});

/**
 * Sends a download state message to the extension pages and to the originating tab: content scripts
 * never receive runtime.sendMessage.
 * @param {object} message
 * @param {number} tabId
 * @returns {void}
 */
function notifyDownloadState(message, tabId) {
  chrome.runtime.sendMessage(message).catch(() => {
    // Popup is not open
  });
  if (tabId >= 0 && chrome.tabs && typeof chrome.tabs.sendMessage === 'function') {
    Promise.resolve(chrome.tabs.sendMessage(tabId, message)).catch(() => {});
  }
}

const downloadTracker = createDownloadTracker({
  session: chrome.storage.session,
  downloads: chrome.downloads,
  updateHistory: updateDownloadHistoryEntry,
  removeHistory: removeDownloadHistoryEntry,
  notify: notifyDownloadState,
  retryForbidden: (record) => downloadThroughExtensionFetch(record),
  onFailed: ({ tabId, requestId, url, name, incognito }, error) => (
    recordTabFailure(tabId, { requestId, url, name, error }, incognito)
  ),
  onCompleted: ({ tabId, url }) => forgetTabFailures(tabId, (failure) => Boolean(url) && failure.url === url),
  onDismissed: ({ tabId, requestId, url }) => forgetTabFailures(tabId, (failure) => (
    requestId ? failure.requestId === requestId : Boolean(url) && failure.url === url
  )),
  cancelBuild: async (requestId) => {
    if (await offscreenTransport.isAlive()) {
      await offscreenTransport.sendIfAlive({
        target: OFFSCREEN_MESSAGE_TARGET,
        type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
        requestId
      });
    }
  }
});

/**
 * Requests whose caller follows the download itself, so the pipeline must not follow it too. Each
 * holds what the caller already knows: the private flag, and the address and name of a failure.
 */
const callerFollowedRequests = new Map();

pruneOrphanedSessionDnrRules().catch(() => {});
// Not awaited: the start of the worker must not depend on it.
downloadTracker.settleOrphanedRetries().catch(() => {});
startTrackingPrivateDownloads();

/**
 * Returns true when a runtime message sender belongs to an extension page or the SW itself.
 * Handles extension pages opened in tabs (e.g. stream_saver.html, options.html) and test mocks.
 * @param {chrome.runtime.MessageSender | undefined} sender
 * @returns {boolean}
 */
function isExtensionSender(sender) {
  if (!sender || typeof sender !== 'object') {
    return true;
  }
  const extOrigin = typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function'
    ? chrome.runtime.getURL('')
    : '';
  if (sender.id && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id && sender.id !== chrome.runtime.id) {
    return false;
  }
  if (sender.tab) {
    return Boolean(extOrigin && typeof sender.url === 'string' && sender.url.startsWith(extOrigin));
  }
  if (typeof sender.url === 'string' && sender.url && extOrigin) {
    return sender.url.startsWith(extOrigin);
  }
  return true;
}

/**
 * Returns true only for the extension's own offscreen document (Chrome) or background page running
 * the offscreen logic in-process (Firefox). Stricter than isExtensionSender: other extension pages,
 * content scripts and web pages are refused.
 * @param {chrome.runtime.MessageSender | undefined} sender
 * @returns {boolean}
 */
function isOwnOffscreenSender(sender) {
  if (!sender || typeof sender !== 'object' || sender.tab || typeof sender.url !== 'string') {
    return false;
  }
  if (!isExtensionSender(sender) || !chrome.runtime || typeof chrome.runtime.getURL !== 'function') {
    return false;
  }
  const allowedUrls = [OFFSCREEN_DOCUMENT_PATH, FIREFOX_BACKGROUND_PAGE_PATH].map((path) => chrome.runtime.getURL(path));
  return allowedUrls.some((allowed) => sender.url === allowed || sender.url.startsWith(`${allowed}?`) || sender.url.startsWith(`${allowed}#`));
}

/**
 * Handles an offscreen request to extend the Referer rule of a running job with hosts that only
 * appeared once its playlist was parsed. Never throws: any refusal or failure is { ok: false }.
 * @param {any} message
 * @param {chrome.runtime.MessageSender | undefined} sender
 * @returns {Promise<{ ok: boolean, added?: number }>}
 */
async function handleExtendRefererScope(message, sender) {
  try {
    if (!isOwnOffscreenSender(sender) || !message || typeof message.requestId !== 'string') {
      return { ok: false };
    }
    const ruleId = refererRuleIdsByRequest.get(message.requestId);
    if (typeof ruleId !== 'number' || !Array.isArray(message.urls)) {
      return { ok: false };
    }
    const urls = message.urls
      .slice(0, LIMITS.MAX_REFERER_SCOPE_EXTEND_URLS)
      .filter((url) => typeof url === 'string' && url.length > 0 && url.length <= LIMITS.MAX_CAPTURED_URL_CHARS);
    const added = await extendRefererRuleDomains(ruleId, urls);
    return { ok: true, added };
  } catch {
    return { ok: false };
  }
}

/**
 * Serializes async storage updates per tabId to prevent concurrent race conditions.
 * Never call enqueueTabWrite recursively from inside its own task callback.
 * @param {number} tabId
 * @param {() => Promise<void>} task
 * @returns {Promise<void>}
 */
function enqueueTabWrite(tabId, task) {
  const prev = tabWriteQueues.get(tabId) || Promise.resolve();
  const next = prev.then(task, task).finally(() => {
    if (tabWriteQueues.get(tabId) === next) {
      tabWriteQueues.delete(tabId);
    }
  });
  tabWriteQueues.set(tabId, next);
  return next;
}

/**
 * Serializes offscreen document creation and teardown to avoid lifecycle races.
 * @param {() => Promise<void>} task
 * @returns {Promise<void>}
 */
function enqueueOffscreenOp(task) {
  const next = offscreenLifecycleQueue.then(task, task);
  offscreenLifecycleQueue = next.catch(() => {});
  return next;
}

/**
 * Builds the session storage key for a given tab ID.
 * @param {number} tabId
 * @returns {string}
 */
function tabStorageKey(tabId) {
  return `${STORAGE_KEYS.TAB_MEDIA_PREFIX}${tabId}`;
}

/**
 * Builds the session storage key for a tab's last SPA route key.
 * @param {number} tabId
 * @returns {string}
 */
function tabRouteStorageKey(tabId) {
  return `${STORAGE_KEYS.TAB_ROUTE_PREFIX}${tabId}`;
}

/**
 * Builds the session storage key for MSE captured streams on a tab.
 * @param {number} tabId
 * @returns {string}
 */
function tabMseStorageKey(tabId) {
  return `${STORAGE_KEYS.TAB_MSE_PREFIX}${tabId}`;
}

/**
 * Builds the session storage key mapping a download ID to its offscreen Blob URL.
 * @param {number} downloadId
 * @returns {string}
 */
function downloadBlobKey(downloadId) {
  return `${STORAGE_KEYS.DOWNLOAD_BLOB_PREFIX}${downloadId}`;
}

/**
 * Reads captured network media items for a tab from session storage.
 * @param {number} tabId
 * @returns {Promise<Array<object>>}
 */
async function getTabNetworkMedia(tabId) {
  const key = tabStorageKey(tabId);
  const stored = await chrome.storage.session.get(key);
  return Array.isArray(stored[key]) ? stored[key] : [];
}

/**
 * Reads captured MSE stream items for a tab from session storage.
 * @param {number} tabId
 * @returns {Promise<Array<object>>}
 */
async function getTabMseMedia(tabId) {
  const key = tabMseStorageKey(tabId);
  const stored = await chrome.storage.session.get(key);
  return Array.isArray(stored[key]) ? stored[key] : [];
}

/**
 * @param {number} tabId
 * @param {object} entry
 */
function addPendingNetworkEntry(tabId, entry) {
  const pending = pendingNetworkEntries.get(tabId) || new Set();
  pendingNetworkEntries.set(tabId, pending.add(entry));
}

/**
 * @param {number} tabId
 * @param {object} entry
 */
function removePendingNetworkEntry(tabId, entry) {
  const pending = pendingNetworkEntries.get(tabId);
  pending?.delete(entry);
  if (pending?.size === 0) {
    pendingNetworkEntries.delete(tabId);
  }
}

/**
 * Lays pending entries over a stored list the way their writes will: newest first, one entry per URL.
 * @param {Array<object>} stored
 * @param {Array<object>} pending Oldest first.
 * @returns {Array<object>}
 */
function withPendingEntries(stored, pending) {
  return pending.reduce((list, entry) => mergeCapturedMediaEntry(list, entry, Number.MAX_SAFE_INTEGER), stored);
}

/**
 * Reads both captured lists of a tab as they are stored now.
 * @param {number} tabId
 * @returns {Promise<{ networkItems: Array<object>, mseItems: Array<object>, missingError: string }>}
 *   missingError is the code to report when the lists hold no usable video.
 */
async function readStoredTabMedia(tabId) {
  const [networkItems, mseItems] = await Promise.all([getTabNetworkMedia(tabId), getTabMseMedia(tabId)]);
  return { networkItems, mseItems, missingError: 'PLAY_FIRST' };
}

/**
 * Reads both captured lists from inside the tab's write chain, so that everything queued before the
 * call is in them. Past the bound, reads storage as it is: a video that is not there is then late rather
 * than absent. The pending entries are left out, as they may belong to the page before or after a
 * navigation that is still queued.
 * @param {number} tabId
 * @returns {Promise<{ networkItems: Array<object>, mseItems: Array<object>, missingError: string }>}
 */
async function readQueuedTabMedia(tabId) {
  let media = null;
  const queued = enqueueTabWrite(tabId, async () => {
    media = await readStoredTabMedia(tabId);
  }).then(() => media);
  let timer;
  const bound = new Promise((resolve) => {
    timer = setTimeout(resolve, LIMITS.QUEUED_CAPTURE_READ_TIMEOUT_MS, null);
  });
  try {
    const inTime = await Promise.race([queued, bound]);
    if (inTime) {
      return inTime;
    }
    return { ...(await readStoredTabMedia(tabId)), missingError: 'FETCH_TIMEOUT' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extracts a case-insensitive HTTP header value from webRequest responseHeaders.
 * @param {Array<{ name: string, value?: string }>} headers
 * @param {string} headerName
 * @returns {string}
 */
function getHeader(headers, headerName) {
  if (!Array.isArray(headers)) {
    return '';
  }
  const target = headerName.toLowerCase();
  const found = headers.find((h) => h.name && h.name.toLowerCase() === target);
  return found && found.value ? found.value : '';
}

/**
 * Checks whether any active offscreen build for tabId is currently live recording.
 * @param {number} tabId
 * @returns {boolean}
 */
function hasActiveLiveRecordersForTab(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) {
    return false;
  }
  for (const build of activeBuilds.values()) {
    if (build && build.isLiveRecord && build.tabId === tabId) {
      return true;
    }
  }
  return false;
}

/**
 * Updates the toolbar badge for a tab: the live REC indicator, else the mark of an unseen failed
 * download, else the video/stream count.
 * @param {number} tabId
 * @param {Array<object>} items
 */
async function updateTabBadge(tabId, items) {
  const isRecording = hasActiveLiveRecordersForTab(tabId);
  try {
    if (isRecording) {
      await chrome.action.setBadgeBackgroundColor({
        color: BADGE_CONFIG.REC_COLOR,
        tabId
      });
      await chrome.action.setBadgeText({
        text: BADGE_CONFIG.REC_TEXT,
        tabId
      });
      return;
    }
    if ((await readTabFailures(tabId)).length > 0) {
      await chrome.action.setBadgeBackgroundColor({
        color: BADGE_CONFIG.FAILURE_COLOR,
        tabId
      });
      await chrome.action.setBadgeText({
        text: BADGE_CONFIG.FAILURE_TEXT,
        tabId
      });
      return;
    }
    const videoCount = items.filter(
      (item) => item.type === MEDIA_TYPES.VIDEO || item.type === MEDIA_TYPES.STREAM
    ).length;
    await chrome.action.setBadgeBackgroundColor({
      color: BADGE_CONFIG.BACKGROUND_COLOR,
      tabId
    });
    await chrome.action.setBadgeText({
      text: videoCount > 0 ? String(videoCount) : '',
      tabId
    });
  } catch {
    // Tab may have been closed before badge update completed
  }
}

/**
 * Recomputes and applies the badge for a tab from current stored media and active recorders.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function refreshTabBadge(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) {
    return;
  }
  const [networkItems, mseItems] = await Promise.all([
    getTabNetworkMedia(tabId),
    getTabMseMedia(tabId)
  ]);
  await updateTabBadge(tabId, [...networkItems, ...mseItems]);
}

/**
 * Records a failed download for its tab, so a popup opened later can show it. Cancellations and the
 * requests of page buttons are left out; a closed tab gets nothing, and a private one nothing that
 * identifies the download. Never rejects.
 * @param {number} tabId
 * @param {{ requestId: string, url?: string, name?: string, error: string }} failure
 * @param {boolean} [privateOrigin=false]
 * @returns {Promise<void>}
 */
function recordTabFailure(tabId, { requestId, url, name, error }, privateOrigin = false) {
  if (
    typeof tabId !== 'number' || tabId < 0 || error === 'DOWNLOAD_CANCELLED'
    || PAGE_BUTTON_REQUEST_ID_PREFIXES.some((prefix) => requestId.startsWith(prefix))
  ) {
    return Promise.resolve();
  }
  return enqueueTabWrite(tabId, async () => {
    let tab;
    if (chrome.tabs && typeof chrome.tabs.get === 'function') {
      tab = await chrome.tabs.get(tabId);
    }
    const failure = privateOrigin || (tab && tab.incognito === true)
      // The id is a random one and says nothing about the page: it lets exactly this one be forgotten.
      ? { requestId, url: '', name: '', error }
      : { requestId, url: boundCapturedSecondaryUrl(url), name: boundCapturedText(name), error };
    await writeTabFailures(tabId, withFailure(await readTabFailures(tabId), failure));
    await refreshTabBadge(tabId);
  }).catch(() => {
    // The tab is closed, or the session storage refused the write
  });
}

/**
 * Forgets the failures of a tab that no longer need to be shown, and refreshes its badge.
 * @param {number} tabId
 * @param {(failure: { requestId: string, url: string }) => boolean} isSettled
 * @returns {Promise<void>}
 */
function forgetTabFailures(tabId, isSettled) {
  if (typeof tabId !== 'number' || tabId < 0) {
    return Promise.resolve();
  }
  return enqueueTabWrite(tabId, async () => {
    const failures = await readTabFailures(tabId);
    const remaining = failures.filter((failure) => !isSettled(failure));
    if (remaining.length !== failures.length) {
      await writeTabFailures(tabId, remaining);
      await refreshTabBadge(tabId);
    }
  }).catch(() => {});
}

/**
 * Forgets the failures a page says it has shown. A list that is empty, too long or not made of
 * strings removes nothing.
 * @param {number} tabId
 * @param {unknown} requestIds
 * @returns {Promise<void>}
 */
function forgetShownFailures(tabId, requestIds) {
  if (
    !Array.isArray(requestIds) || requestIds.length === 0 || requestIds.length > LIMITS.MAX_TAB_FAILURES
    || !requestIds.every((requestId) => typeof requestId === 'string')
  ) {
    return Promise.resolve();
  }
  return enqueueTabWrite(tabId, async () => {
    const failures = await readTabFailures(tabId);
    const remaining = withoutFailures(failures, requestIds);
    if (remaining.length !== failures.length) {
      await writeTabFailures(tabId, remaining);
      await refreshTabBadge(tabId);
    }
  }).catch(() => {});
}

/**
 * Returns the failures of a tab and keeps them: only a page that has shown one says it is seen.
 * @param {number} tabId
 * @returns {Promise<Array<object>>}
 */
async function listTabFailures(tabId) {
  let failures = [];
  await enqueueTabWrite(tabId, async () => {
    failures = await readTabFailures(tabId);
  }).catch(() => {});
  return failures;
}

/**
 * Clears captured media and badge without re-entering enqueueTabWrite.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function clearTabMediaUnlocked(tabId) {
  await chrome.storage.session.remove(tabStorageKey(tabId));
  await chrome.storage.session.remove(tabMseStorageKey(tabId));
  await updateTabBadge(tabId, []);
}

/**
 * Clears all captured network media and resets the badge for a tab.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
function clearTabMedia(tabId) {
  return enqueueTabWrite(tabId, () => clearTabMediaUnlocked(tabId));
}

/**
 * Extracts origin + pathname so query/hash changes do not purge active captures.
 * @param {string} rawUrl
 * @returns {string}
 */
function toRouteKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`.slice(0, LIMITS.MAX_CAPTURED_URL_CHARS);
  } catch {
    return typeof rawUrl === 'string' ? rawUrl.slice(0, LIMITS.MAX_CAPTURED_URL_CHARS) : '';
  }
}

/**
 * Bounds a page-controlled free-text field (title, MIME) before it is stored.
 * @param {unknown} value
 * @returns {string}
 */
function boundCapturedText(value) {
  return typeof value === 'string' ? value.slice(0, LIMITS.MAX_CAPTURED_TITLE_CHARS) : '';
}

/**
 * Bounds a secondary URL field (page URL, referer): an over-long URL is useless once truncated,
 * so it is stored as an empty string.
 * @param {unknown} value
 * @returns {string}
 */
function boundCapturedSecondaryUrl(value) {
  return typeof value === 'string' && value.length <= LIMITS.MAX_CAPTURED_URL_CHARS ? value : '';
}

/**
 * Approximates the stored size of one captured entry from its serialized length.
 * @param {object} entry
 * @returns {number}
 */
function estimateCapturedEntryBytes(entry) {
  try {
    return JSON.stringify(entry).length;
  } catch {
    return 0;
  }
}

/**
 * Evicts the oldest entries (the list is newest first) until the list fits the per-tab byte budget.
 * The newest entry is always kept.
 * @param {Array<object>} list
 * @returns {Array<object>}
 */
function enforceCapturedByteBudget(list) {
  let total = 0;
  let keep = 0;
  for (const item of list) {
    total += estimateCapturedEntryBytes(item);
    if (keep > 0 && total > LIMITS.MAX_CAPTURED_BYTES_PER_TAB) {
      break;
    }
    keep += 1;
  }
  return keep < list.length ? list.slice(0, keep) : list;
}

/**
 * Records a captured network media item into session storage for its tab.
 * A write failure (for example a full session quota) is swallowed: capture is best-effort.
 * @param {number} tabId
 * @param {object} rawEntry
 */
function recordNetworkMedia(tabId, rawEntry) {
  if (!rawEntry || typeof rawEntry.url !== 'string' || rawEntry.url.length > LIMITS.MAX_CAPTURED_URL_CHARS) {
    return;
  }
  const entry = { ...rawEntry, referer: boundCapturedSecondaryUrl(rawEntry.referer) };
  addPendingNetworkEntry(tabId, entry);
  enqueueTabWrite(tabId, async () => {
    try {
      const existing = await getTabNetworkMedia(tabId);
      const capped = enforceCapturedByteBudget(
        mergeCapturedMediaEntry(existing, entry, LIMITS.MAX_CAPTURED_PER_TAB)
      );
      await chrome.storage.session.set({ [tabStorageKey(tabId)]: capped });
      const mseItems = await getTabMseMedia(tabId);
      await updateTabBadge(tabId, [...capped, ...mseItems]);
      chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.MEDIA_UPDATED,
        tabId
      }).catch(() => {
        // Popup is not open
      });
    } finally {
      removePendingNetworkEntry(tabId, entry);
    }
  }).catch(() => {
    // Session storage write failed or tab was closed
  });
}

/**
 * Records or updates a captured MSE media stream entry for its tab.
 * @param {number} tabId
 * @param {number} frameId
 * @param {object} stream
 */
function recordMseMedia(tabId, frameId, stream) {
  if (
    typeof tabId !== 'number' || tabId < 0 || !stream
    || typeof stream.mseId !== 'string' || !stream.mseId
    || stream.mseId.length > MSE_CONSTANTS.MAX_MSE_ID_LENGTH
  ) {
    return;
  }
  enqueueTabWrite(tabId, async () => {
    const settings = await loadSettings();
    if (!settings.enableMseCapture) {
      return;
    }
    const mimeType = boundCapturedText(stream.mimeType);
    const videoMime = boundCapturedText(stream.videoMime);
    const audioMime = boundCapturedText(stream.audioMime);
    const classified = classifyMseMime(mimeType || videoMime || audioMime);
    const hasUsableUrl = typeof stream.url === 'string' && stream.url
      && stream.url.length <= LIMITS.MAX_CAPTURED_URL_CHARS;
    const entry = {
      url: hasUsableUrl ? stream.url : `${MSE_CONSTANTS.URL_PREFIX}${stream.mseId}`,
      type: classified.type,
      ext: classified.ext,
      isStream: false,
      isMse: true,
      mseId: stream.mseId,
      frameId: typeof frameId === 'number' ? frameId : 0,
      source: MEDIA_SOURCES.DOM,
      mimeType,
      videoMime,
      audioMime,
      sizeBytes: stream.totalBytes || 0,
      duration: stream.duration || 0,
      width: 0,
      height: 0,
      title: boundCapturedText(stream.title),
      referer: boundCapturedSecondaryUrl(stream.pageUrl),
      blobUrl: boundCapturedSecondaryUrl(stream.blobUrl),
      capped: Boolean(stream.capped),
      capturedAt: Date.now()
    };
    const existing = await getTabMseMedia(tabId);
    // The same mseId from two frames of one tab is two captures: key the de-duplication by frame as well.
    const filtered = existing.filter(
      (item) => !(item.mseId === entry.mseId && (item.frameId ?? 0) === entry.frameId)
    );
    filtered.unshift(entry);
    const cappedList = enforceCapturedByteBudget(filtered.slice(0, LIMITS.MAX_CAPTURED_PER_TAB));
    await chrome.storage.session.set({ [tabMseStorageKey(tabId)]: cappedList });
    const networkItems = await getTabNetworkMedia(tabId);
    await updateTabBadge(tabId, [...networkItems, ...cappedList]);
    chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.MEDIA_UPDATED,
      tabId
    }).catch(() => {
      // Popup is not open
    });
  }).catch(() => {
    // Ignore write failure on closed tab
  });
}

/**
 * Drops MSE captures the page reported as evicted. A frame can only remove its own captures, and
 * the removal works whatever the capture setting is (a disabled capture must still clear the list).
 * @param {number} tabId
 * @param {number} frameId
 * @param {unknown} mseIds
 */
function removeMseMedia(tabId, frameId, mseIds) {
  if (
    typeof tabId !== 'number' || tabId < 0
    || !Array.isArray(mseIds)
    || mseIds.length === 0
    || mseIds.length > MSE_CONSTANTS.MAX_REMOVAL_IDS
  ) {
    return;
  }
  const idsToRemove = new Set(
    mseIds.filter((id) => typeof id === 'string' && id && id.length <= MSE_CONSTANTS.MAX_MSE_ID_LENGTH)
  );
  if (idsToRemove.size === 0) {
    return;
  }
  enqueueTabWrite(tabId, async () => {
    const existing = await getTabMseMedia(tabId);
    const remaining = existing.filter(
      (item) => !(idsToRemove.has(item.mseId) && (item.frameId ?? 0) === frameId)
    );
    if (remaining.length === existing.length) {
      return;
    }
    await chrome.storage.session.set({ [tabMseStorageKey(tabId)]: remaining });
    const networkItems = await getTabNetworkMedia(tabId);
    await updateTabBadge(tabId, [...networkItems, ...remaining]);
    chrome.runtime.sendMessage({
      type: MESSAGE_TYPES.MEDIA_UPDATED,
      tabId
    }).catch(() => {
      // Popup is not open
    });
  }).catch(() => {
    // Ignore write failure on closed tab
  });
}

/** Outcome of one frame probe: the frame listed its streams, no longer exists, or gave no usable answer. */
const FRAME_PROBE_RESULT = Object.freeze({ LIVE: 'live', GONE: 'gone', UNKNOWN: 'unknown' });

/** In-flight reconcileTabMse calls, so concurrent listings of one tab share one set of probes. */
const mseReconcileInFlight = new Map();

/**
 * Asks one frame's MSE bridge which streams an export could still serve.
 * @param {number} tabId
 * @param {number} frameId
 * @returns {Promise<{ result: string, mseIds?: Set<string> }>}
 *   GONE when the message has no receiver (the promise rejects), UNKNOWN on timeout, no answer
 *   (Firefox resolves undefined) or a malformed answer, LIVE with the listed ids otherwise
 */
async function probeFrameMseStreams(tabId, frameId) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), MSE_CONSTANTS.FRAME_PROBE_TIMEOUT_MS);
  });
  try {
    const answer = await Promise.race([
      Promise.resolve(
        chrome.tabs.sendMessage(tabId, { type: MESSAGE_TYPES.MSE_LIST_STREAMS }, { frameId })
      ).then((value) => ({ value }), () => ({ rejected: true })),
      timeout
    ]);
    if (answer.timedOut) {
      return { result: FRAME_PROBE_RESULT.UNKNOWN };
    }
    if (answer.rejected) {
      return { result: FRAME_PROBE_RESULT.GONE };
    }
    const value = answer.value;
    if (
      !value || typeof value !== 'object' || value.ok !== true
      || !Array.isArray(value.mseIds)
      || value.mseIds.length > MSE_CONSTANTS.MAX_REMOVAL_IDS
      || !value.mseIds.every(
        (id) => typeof id === 'string' && id.length > 0 && id.length <= MSE_CONSTANTS.MAX_MSE_ID_LENGTH
      )
    ) {
      return { result: FRAME_PROBE_RESULT.UNKNOWN };
    }
    return { result: FRAME_PROBE_RESULT.LIVE, mseIds: new Set(value.mseIds) };
  } catch {
    return { result: FRAME_PROBE_RESULT.UNKNOWN };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lists a tab's MSE captures after dropping those a reloaded, navigated or removed frame can no
 * longer export. Every frame holding captures is probed once, in parallel and outside the write
 * queue. A capture is dropped only when its frame answered conclusively (listed streams, or is gone),
 * it is not listed, and it was not recorded after the probes started. Probes only go to frames that
 * already hold items, an answer can only remove items of its own frame, and nothing is ever added.
 * Concurrent calls for one tab share one run.
 * @param {number} tabId
 * @param {{ broadcast?: boolean }} [options] broadcast sends MEDIA_UPDATED when something was dropped
 * @returns {Promise<Array<object>>} the remaining MSE items
 */
function reconcileTabMse(tabId, { broadcast = false } = {}) {
  const entry = mseReconcileInFlight.get(tabId);
  if (!entry) {
    return startMseReconcileRun(tabId).run.then((outcome) => {
      if (broadcast && outcome.removedAny) {
        broadcastMediaUpdated(tabId);
      }
      return outcome.remaining;
    });
  }
  if (!broadcast) {
    return entry.run.then((outcome) => outcome.remaining);
  }
  // A broadcasting caller (a failed export) needs a probe that started after its failure:
  // one coalesced follow-up run is chained after the one in flight.
  if (!entry.followUp) {
    entry.followUp = entry.run.then(() => {}, () => {}).then(() => {
      const next = mseReconcileInFlight.get(tabId);
      return (next ? next.run : startMseReconcileRun(tabId).run);
    });
  }
  return Promise.all([entry.run, entry.followUp]).then(([joined, followUp]) => {
    if (joined.removedAny || followUp.removedAny) {
      broadcastMediaUpdated(tabId);
    }
    return followUp.remaining;
  });
}

/**
 * Tells the popup that a tab's list changed. Failures (no popup open) are ignored.
 * @param {number} tabId
 */
function broadcastMediaUpdated(tabId) {
  chrome.runtime.sendMessage({ type: MESSAGE_TYPES.MEDIA_UPDATED, tabId }).catch(() => {
    // Popup is not open
  });
}

/**
 * Starts one probe-and-prune run for a tab and registers it as the run in flight.
 * @param {number} tabId
 * @returns {{ run: Promise<{ remaining: Array<object>, removedAny: boolean }>, followUp: Promise<object>|null }}
 */
function startMseReconcileRun(tabId) {
  const entry = { run: null, followUp: null };
  entry.run = (async () => {
    const probeStartedAt = Date.now();
    const initial = await getTabMseMedia(tabId);
    const frameIds = [...new Set(initial.map((item) => item.frameId ?? 0))];
    if (frameIds.length === 0) {
      return { remaining: initial, removedAny: false };
    }
    const probes = await Promise.all(frameIds.map((frameId) => probeFrameMseStreams(tabId, frameId)));
    const outcomes = new Map(frameIds.map((frameId, index) => [frameId, probes[index]]));
    let remaining = initial;
    let removedAny = false;
    await enqueueTabWrite(tabId, async () => {
      const current = await getTabMseMedia(tabId);
      remaining = current.filter((item) => {
        const outcome = outcomes.get(item.frameId ?? 0);
        if (!outcome || outcome.result === FRAME_PROBE_RESULT.UNKNOWN) {
          return true;
        }
        if (!(item.capturedAt < probeStartedAt)) {
          return true;
        }
        return outcome.result === FRAME_PROBE_RESULT.LIVE && outcome.mseIds.has(item.mseId);
      });
      if (remaining.length === current.length) {
        return;
      }
      removedAny = true;
      await chrome.storage.session.set({ [tabMseStorageKey(tabId)]: remaining });
      const networkItems = await getTabNetworkMedia(tabId);
      await updateTabBadge(tabId, [...networkItems, ...remaining]);
    });
    return { remaining, removedAny };
  })().finally(() => {
    if (mseReconcileInFlight.get(tabId) === entry) {
      mseReconcileInFlight.delete(tabId);
    }
  });
  mseReconcileInFlight.set(tabId, entry);
  return entry;
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const isSuccessOrCached = (details.statusCode >= 200 && details.statusCode < 300)
      || details.statusCode === 304;
    if (details.tabId < 0 || !isSuccessOrCached) {
      return;
    }
    if (typeof details.url !== 'string' || details.url.length > LIMITS.MAX_CAPTURED_URL_CHARS) {
      // A truncated media URL is useless and a huge one would exhaust the session quota.
      return;
    }

    const contentType = getHeader(details.responseHeaders, 'content-type');
    const classified = classifyMedia(details.url, contentType);
    if (!classified) {
      return;
    }

    const sizeBytes = resolveMediaSizeBytes({
      statusCode: details.statusCode,
      contentLength: getHeader(details.responseHeaders, 'content-length'),
      contentRange: getHeader(details.responseHeaders, 'content-range')
    });
    if (
      classified.type === MEDIA_TYPES.VIDEO &&
      sizeBytes > 0 &&
      sizeBytes < LIMITS.MIN_VIDEO_BYTES
    ) {
      return;
    }
    if (
      classified.type === MEDIA_TYPES.IMAGE &&
      sizeBytes > 0 &&
      sizeBytes < LIMITS.MIN_IMAGE_BYTES
    ) {
      return;
    }

    // A hostile header must not bloat the stored entry: an oversized value is dropped, the entry is kept
    // (its type is already classified) and consumers fall back to the generic extension as for an unknown type.
    const headerMimeType = contentType.split(';')[0].trim();
    const mimeType = headerMimeType.length > LIMITS.MAX_CAPTURED_MIME_CHARS ? '' : headerMimeType;
    const ext = typeof classified.ext === 'string' && classified.ext.length > LIMITS.MAX_CAPTURED_EXT_CHARS
      ? ''
      : classified.ext;

    recordNetworkMedia(details.tabId, {
      url: details.url,
      type: classified.type,
      ext,
      isStream: classified.isStream,
      source: MEDIA_SOURCES.NETWORK,
      mimeType,
      // The size of a manifest says nothing about the size of the stream it describes.
      sizeBytes: classified.isStream ? 0 : sizeBytes,
      width: 0,
      height: 0,
      referer: details.documentUrl || details.initiator || '',
      capturedAt: Date.now()
    });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId >= 0 && details.type === 'main_frame') {
      const route = toRouteKey(details.url);
      enqueueTabWrite(details.tabId, async () => {
        await chrome.storage.session.set({ [tabRouteStorageKey(details.tabId)]: route });
        await writeTabFailures(details.tabId, []);
        await clearTabMediaUnlocked(details.tabId);
      }).catch(() => {});
    }
  },
  { urls: ['<all_urls>'], types: ['main_frame'] }
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) {
    return;
  }
  const nextRoute = toRouteKey(changeInfo.url);
  const routeKey = tabRouteStorageKey(tabId);
  enqueueTabWrite(tabId, async () => {
    const stored = await chrome.storage.session.get(routeKey);
    const prevRoute = typeof stored[routeKey] === 'string' ? stored[routeKey] : '';
    await chrome.storage.session.set({ [routeKey]: nextRoute });
    if (prevRoute && prevRoute !== nextRoute) {
      await clearTabMediaUnlocked(tabId);
    }
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  detachSaverTabDnrRule(tabId).catch(() => {});
  enqueueTabWrite(tabId, async () => {
    await chrome.storage.session.remove([
      tabStorageKey(tabId),
      tabRouteStorageKey(tabId),
      tabMseStorageKey(tabId),
      tabFailuresKey(tabId)
    ]);
  }).catch(() => {});
});

/**
 * Ensures the offscreen document exists for HLS Blob creation.
 * Must run inside enqueueOffscreenOp.
 * @returns {Promise<void>}
 */
async function ensureOffscreenDocument() {
  await offscreenTransport.ensureReady();
}

/**
 * Queries the offscreen document for active builds/recordings/blobs with a short timeout.
 * @returns {Promise<{ activeCount: number, activeBlobCount: number, builds: Array<object> } | null>}
 */
async function queryOffscreenActiveBuilds() {
  let timeoutId = null;
  try {
    const queryPromise = offscreenTransport.sendIfAlive({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS
    });
    const timeoutPromise = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(null), LIMITS.OFFSCREEN_QUERY_TIMEOUT_MS);
    });
    const resp = await Promise.race([queryPromise, timeoutPromise]);
    if (resp && typeof resp === 'object' && resp.ok) {
      return {
        activeCount: Number.isFinite(resp.activeCount) ? resp.activeCount : 0,
        activeBlobCount: Number.isFinite(resp.activeBlobCount) ? resp.activeBlobCount : 0,
        builds: Array.isArray(resp.builds) ? resp.builds : []
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Closes the offscreen document when no builds or active Blob downloads remain.
 * Must run inside enqueueOffscreenOp.
 * @returns {Promise<void>}
 */
async function maybeCloseOffscreenDocument() {
  if (activeOffscreenBuilds > 0 || inFlightDownloadBlobs.size > 0) {
    return;
  }
  const sessionKeys = typeof chrome.storage.session.getKeys === 'function'
    ? await chrome.storage.session.getKeys()
    : Object.keys(await chrome.storage.session.get(null));
  const hasPendingBlobs = sessionKeys.some((key) =>
    key.startsWith(STORAGE_KEYS.DOWNLOAD_BLOB_PREFIX)
  );
  if (hasPendingBlobs) {
    return;
  }

  if (await offscreenTransport.isAlive()) {
    const offscreenState = await queryOffscreenActiveBuilds();
    if (offscreenState && (offscreenState.activeCount > 0 || offscreenState.activeBlobCount > 0)) {
      return;
    }
    await offscreenTransport.close();
  }
}

/**
 * Revokes a Blob URL inside the offscreen document and closes it if idle.
 * @param {string} blobUrl
 * @returns {Promise<void>}
 */
async function revokeOffscreenBlob(blobUrl) {
  if (!blobUrl) {
    return;
  }
  await offscreenTransport.sendIfAlive({
    target: OFFSCREEN_MESSAGE_TARGET,
    type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB,
    blobUrl
  }).catch(() => {
    // Offscreen document may already be closed
  });
  await enqueueOffscreenOp(() => maybeCloseOffscreenDocument()).catch(() => {});
}

/**
 * Keeps the background page alive while a stored Blob URL may still be read by its download.
 * No-op on Chrome; replaces any previous hold for the same download.
 * @param {number} downloadId
 * @returns {void}
 */
function holdDownloadKeepAlive(downloadId) {
  releaseDownloadKeepAlive(downloadId);
  downloadKeepAliveReleases.set(downloadId, offscreenTransport.holdKeepAlive());
}

/**
 * Releases the per-download keep-alive hold; a missing entry is harmless.
 * @param {number} downloadId
 * @returns {void}
 */
function releaseDownloadKeepAlive(downloadId) {
  const release = downloadKeepAliveReleases.get(downloadId);
  if (release) {
    downloadKeepAliveReleases.delete(downloadId);
    release();
  }
}

/**
 * Removes persisted download Blob mapping and revokes its offscreen Blob URL.
 * @param {number} downloadId
 * @param {string} [knownBlobUrl='']
 * @returns {Promise<void>}
 */
async function cleanupDownloadBlob(downloadId, knownBlobUrl = '') {
  releaseDownloadKeepAlive(downloadId);
  const key = downloadBlobKey(downloadId);
  let blobUrl = knownBlobUrl || inFlightDownloadBlobs.get(downloadId) || '';
  inFlightDownloadBlobs.delete(downloadId);
  if (!blobUrl) {
    const stored = await chrome.storage.session.get(key);
    blobUrl = typeof stored[key] === 'string' ? stored[key] : '';
  }
  await chrome.storage.session.remove(key);
  if (blobUrl) {
    await revokeOffscreenBlob(blobUrl);
  }
}

/**
 * Tells whether a change event ends a download, so what it reads from can be released. A pause does
 * not: Firefox reports it as an interruption, and the download must still be able to resume.
 * @param {{ id: number, state?: { current?: string }, paused?: { current?: boolean } }} delta
 * @returns {Promise<boolean>}
 */
async function isDownloadOver(delta) {
  const state = delta.state && delta.state.current;
  const paused = delta.paused && delta.paused.current;
  if (state === DOWNLOAD_STATES.COMPLETE) {
    return true;
  }
  const interrupted = state === DOWNLOAD_STATES.INTERRUPTED;
  // Cancelling a paused download may only clear the flag, with no change of state.
  if (!interrupted && paused !== false) {
    return false;
  }
  if (interrupted && paused !== undefined) {
    return !paused;
  }
  const [item] = await chrome.downloads.search({ id: delta.id }).catch(() => []);
  if (!item) {
    return true;
  }
  // Without a state change, the flag also drops on a resume, which leaves the item in progress.
  return !isPaused(item) && (interrupted || item.state !== DOWNLOAD_STATES.IN_PROGRESS);
}

chrome.downloads.onChanged.addListener((delta) => {
  isDownloadOver(delta).then((over) => {
    if (over) {
      detachDownloadDnrRule(delta.id).catch(() => {});
      cleanupDownloadBlob(delta.id).catch(() => {});
    }
  }).catch(() => {});
});

chrome.downloads.onChanged.addListener((delta) => {
  downloadTracker.handleChanged(delta);
});

if (chrome.downloads.onErased) {
  chrome.downloads.onErased.addListener((downloadId) => {
    downloadTracker.handleErased(downloadId);
    forgetPrivateDownloadId(downloadId);
  });
}

/**
 * Injects or reuses the DOM media scanner across all frames in a tab and merges results.
 * @param {number} tabId
 * @param {string} tabUrl
 * @param {object} settings
 * @returns {Promise<object>}
 */
async function scanTabDom(tabId, tabUrl, settings) {
  const domResult = {
    pageTitle: '',
    topFrameTitle: '',
    pageUrl: tabUrl,
    hasBlobVideo: false,
    videoElements: [],
    items: [],
    rejectedImageUrls: []
  };

  try {
    const scanConfig = {
      minImageDimensionPx: settings.minImageDimensionPx,
      previewMaxWidthPx: LIMITS.PREVIEW_MAX_WIDTH_PX,
      previewFrameQuality: LIMITS.PREVIEW_FRAME_QUALITY,
      mediaTypes: {
        VIDEO: MEDIA_TYPES.VIDEO,
        IMAGE: MEDIA_TYPES.IMAGE,
        AUDIO: MEDIA_TYPES.AUDIO,
        SUBTITLE: MEDIA_TYPES.SUBTITLE
      },
      sourceTag: MEDIA_SOURCES.DOM,
      directExtensions: [...VIDEO_EXTENSIONS, ...IMAGE_EXTENSIONS, ...AUDIO_EXTENSIONS],
      subtitleExtensions: SUBTITLE_EXTENSIONS,
      maxJsonLdNodes: LIMITS.MAX_JSON_LD_NODES,
      maxScanCanvases: LIMITS.MAX_SCAN_CANVASES,
      maxScanCanvasPixels: LIMITS.MAX_SCAN_CANVAS_PIXELS,
      maxScanCanvasAttempts: LIMITS.MAX_SCAN_CANVAS_ATTEMPTS,
      maxAlternateUrls: LIMITS.MAX_ALTERNATE_URLS_PER_IMAGE,
      maxRejectedImageUrls: LIMITS.MAX_REJECTED_IMAGE_URLS,
      lazyImageSrcAttributes: LAZY_IMAGE_SRC_ATTRIBUTES,
      lazyImageSrcsetAttributes: LAZY_IMAGE_SRCSET_ATTRIBUTES,
      lazySourceSrcsetAttributes: LAZY_SOURCE_SRCSET_ATTRIBUTES,
      maxSvgItems: LIMITS.MAX_SVG_ITEMS,
      minSvgDimensionPx: LIMITS.MIN_SVG_DIMENSION_PX,
      minRasterDataUriLength: LIMITS.MIN_RASTER_DATA_URI_LENGTH,
      maxCssBgElements: LIMITS.MAX_CSS_BG_ELEMENTS,
      maxShadowScanRoots: LIMITS.MAX_SHADOW_SCAN_ROOTS
    };

    const runScan = (cfg) => (
      typeof window.__mediaHarvestScan === 'function' ? window.__mediaHarvestScan(cfg) : null
    );

    let execResults = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: runScan,
      args: [scanConfig]
    });

    const missingFrameIds = Array.isArray(execResults)
      ? execResults.filter((entry) => !entry || !entry.result).map((entry) => entry.frameId).filter((id) => typeof id === 'number')
      : [];

    if (!execResults || execResults.length === 0 || missingFrameIds.length > 0) {
      const injectTarget = missingFrameIds.length > 0
        ? { tabId, frameIds: missingFrameIds }
        : { tabId, allFrames: true };
      await chrome.scripting.executeScript({
        target: injectTarget,
        files: [DOM_SCANNER_SCRIPT_PATH]
      }).catch(() => {});
      execResults = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: runScan,
        args: [scanConfig]
      });
    }

    if (Array.isArray(execResults)) {
      for (const frameExec of execResults) {
        const res = frameExec && frameExec.result;
        if (!res) {
          continue;
        }
        if (!domResult.pageTitle && res.pageTitle) {
          domResult.pageTitle = res.pageTitle;
        }
        if (frameExec.frameId === 0) {
          domResult.topFrameTitle = res.pageTitle || '';
        }
        if (res.hasBlobVideo) {
          domResult.hasBlobVideo = true;
        }
        if (Array.isArray(res.videoElements)) {
          domResult.videoElements.push(...res.videoElements);
        }
        if (Array.isArray(res.rejectedImageUrls)) {
          const room = LIMITS.MAX_REJECTED_IMAGE_URLS - domResult.rejectedImageUrls.length;
          domResult.rejectedImageUrls.push(...res.rejectedImageUrls.slice(0, room));
        }
        if (Array.isArray(res.items)) {
          const frameReferer = res.pageUrl || tabUrl;
          for (const item of res.items) {
            domResult.items.push({
              ...item,
              referer: item.referer || frameReferer
            });
          }
        }
      }
    }
  } catch {
    // Some pages restrict scripting even on http/https; keep network items
  }

  return domResult;
}

/**
 * Scans the active tab DOM and combines results with captured network and MSE media.
 * @param {number} tabId
 * @param {string} tabUrl
 * @returns {Promise<object>}
 */
async function collectMediaForTab(tabId, tabUrl) {
  if (typeof tabId !== 'number' || tabId < 0) {
    throw new Error('NO_ACTIVE_TAB');
  }
  if (!isHttpUrl(tabUrl)) {
    throw new Error('RESTRICTED_PAGE');
  }

  const settings = await loadSettings();
  const [networkItems, mseItems, domResult] = await Promise.all([
    getTabNetworkMedia(tabId),
    settings.enableMseCapture
      ? reconcileTabMse(tabId, { broadcast: false }).catch(() => getTabMseMedia(tabId))
      : Promise.resolve([]),
    scanTabDom(tabId, tabUrl, settings)
  ]);

  const normalizedDomItems = domResult.items
    .map((item) => {
      const classified = classifyMedia(item.url);
      return {
        ...item,
        type: classified ? classified.type : item.type,
        ext: classified ? classified.ext : '',
        isStream: classified ? classified.isStream : false
      };
    });

  const listed = pruneDomCoveredImages(
    deduplicateMedia([...networkItems, ...mseItems, ...normalizedDomItems]),
    normalizedDomItems,
    domResult.rejectedImageUrls
  );
  // One folder for the whole list, and never the title of an embedded frame.
  const pageFolder = resolvePageFolder(settings, domResult.topFrameTitle, [tabUrl]);
  const merged = attachVideoPreviews(listed, domResult.videoElements || []).map(({ alternateUrls, ...entry }) => {
    const item = entry.type === MEDIA_TYPES.IMAGE && !entry.ext
      ? { ...entry, ext: readImageFormatExtension(entry.url) }
      : entry;
    const baseStem = item.svgSymbolId
      ? item.svgSymbolId
      : deriveFilenameStem(item.url, resolveNamingTitle(item.title, domResult.pageTitle), tabUrl, { mediaType: item.type });
    const templatedStem = applyFilenameTemplate(settings.filenameTemplate, {
      stem: baseStem,
      pageUrl: tabUrl,
      pageFolder
    });
    // A guessed extension only names the file: stored on the item, it would skip a requested conversion.
    const nameExt = item.ext || (item.type === MEDIA_TYPES.IMAGE ? FALLBACK_IMAGE_EXTENSION : '');
    return {
      ...item,
      suggestedFilename: sanitizeFilename(templatedStem, nameExt, {
        allowFolders: isFolderFilenameTemplate(settings.filenameTemplate)
      })
    };
  });

  const recentFailures = await listTabFailures(tabId);
  await updateTabBadge(tabId, merged);

  return {
    pageTitle: domResult.pageTitle,
    hasBlobVideo: domResult.hasBlobVideo,
    recentFailures,
    items: merged
  };
}

/**
 * Collects the URLs a stream job is going to fetch from an inspection result: variants, audio
 * renditions, init segments and one segment per distinct host (segments often live on another CDN).
 * @param {object[]} parsedResults Parsed playlist or manifest objects (master and sample variant).
 * @returns {string[]}
 */
function collectStreamRelatedUrls(parsedResults) {
  const urls = new Set();
  const segmentHosts = new Set();
  const add = (candidate) => {
    if (
      typeof candidate === 'string'
      && candidate.length <= LIMITS.MAX_CAPTURED_URL_CHARS
      && isHttpUrl(candidate)
      && urls.size < LIMITS.MAX_INSPECTED_STREAM_RELATED_URLS
    ) {
      urls.add(candidate);
    }
  };
  const addSegments = (segments) => {
    if (!Array.isArray(segments)) {
      return;
    }
    for (const segment of segments) {
      const segmentUrl = segment && segment.url;
      if (typeof segmentUrl !== 'string' || segmentUrl.length > LIMITS.MAX_CAPTURED_URL_CHARS || !isHttpUrl(segmentUrl)) {
        continue;
      }
      let host = '';
      try {
        host = new URL(segmentUrl).hostname;
      } catch {
        continue;
      }
      if (!segmentHosts.has(host)) {
        segmentHosts.add(host);
        add(segmentUrl);
      }
    }
  };
  const addTrack = (track) => {
    if (!track || typeof track !== 'object') {
      return;
    }
    add(track.url);
    add(track.initSegmentUrl);
    addSegments(track.segments);
  };
  for (const parsed of parsedResults) {
    if (!parsed || typeof parsed !== 'object') {
      continue;
    }
    for (const variant of Array.isArray(parsed.variants) ? parsed.variants : []) {
      addTrack(variant);
    }
    for (const audio of Array.isArray(parsed.audioTracks) ? parsed.audioTracks : []) {
      addTrack(audio);
    }
    add(parsed.initSegmentUrl);
    addSegments(parsed.segments);
  }
  return [...urls];
}

/**
 * Remembers the URLs an inspection saw for a stream, so a later download of the same stream can
 * scope its Referer rule to every host it will fetch from. Bounded and in memory only.
 * @param {string} url Inspected manifest URL.
 * @param {object[]} parsedResults
 * @returns {void}
 */
function rememberInspectedStream(url, parsedResults) {
  const relatedUrls = collectStreamRelatedUrls(parsedResults);
  inspectedStreams.delete(url);
  inspectedStreams.set(url, relatedUrls);
  while (inspectedStreams.size > LIMITS.MAX_INSPECTED_STREAMS) {
    inspectedStreams.delete(inspectedStreams.keys().next().value);
  }
}

/**
 * Returns the remembered related URLs of every inspected stream that one of the given URLs belongs
 * to (the inspected manifest itself or one of its variants and audio renditions).
 * @param {string[]} urls
 * @returns {string[]}
 */
function lookupInspectedStreamUrls(urls) {
  const wanted = new Set(urls.filter((u) => typeof u === 'string' && u));
  const found = new Set();
  for (const [inspectedUrl, relatedUrls] of inspectedStreams) {
    if (wanted.has(inspectedUrl) || relatedUrls.some((related) => wanted.has(related))) {
      found.add(inspectedUrl);
      relatedUrls.forEach((related) => found.add(related));
    }
  }
  return [...found];
}

/**
 * Replaces the `segments` array of a parsed track by its length so the message sent to the popup stays small.
 * @param {object} track Parsed playlist, variant or audio track.
 * @returns {object}
 */
function stripSegmentsForPopup(track) {
  if (!track || typeof track !== 'object' || !Array.isArray(track.segments)) {
    return track;
  }
  const { segments, ...rest } = track;
  return { ...rest, segmentCount: segments.length };
}

/**
 * Strips the segment lists from an inspected stream: the popup only needs per-track metadata and counts
 * (the preview player re-parses the manifest itself). `segmentsTruncated` flags are kept.
 * @param {object} result
 * @returns {object}
 */
function stripSegmentsFromInspection(result) {
  const stripped = stripSegmentsForPopup(result);
  if (Array.isArray(stripped.variants)) {
    stripped.variants = stripped.variants.map(stripSegmentsForPopup);
  }
  if (Array.isArray(stripped.audioTracks)) {
    stripped.audioTracks = stripped.audioTracks.map(stripSegmentsForPopup);
  }
  return stripped;
}

/**
 * Fetches and parses an HLS or DASH manifest so the UI can list variants, duration, and size.
 * @param {string} url
 * @param {string} [referer='']
 * @returns {Promise<object>}
 */
async function inspectHlsStream(url, referer = '') {
  if (!isHttpUrl(url)) {
    throw new Error('INVALID_URL');
  }
  return withTemporaryRefererRule(url, referer, async () => {
    const text = await fetchWithManagedTimeout(url, { responseMode: 'text' });
    const looksDash = isDashDescriptor(url) || looksLikeDashXml(text);

    if (looksDash) {
      const parsed = parseDashManifest(text, url, { nowMs: Date.now() });
      rememberInspectedStream(url, [parsed]);
      const durationSec = parsed.totalDurationSec;
      const variantsWithEstimate = parsed.variants.map((variant) => ({
        ...variant,
        durationSec,
        estimatedBytes: estimateHlsBytes(variant.bandwidth, durationSec)
      }));
      return stripSegmentsFromInspection({
        ...parsed,
        streamFormat: 'dash',
        totalDurationSec: durationSec,
        variants: variantsWithEstimate
      });
    }

    const parsed = parseHlsPlaylist(text, url);
    const rootBlockedEncrypted = Boolean(
      parsed.drmEncrypted || (parsed.encrypted && !parsed.decryptableAes128)
    );

    let durationSec = parsed.totalDurationSec;
    let sampleDynamic = false;
    let sampleBlockedEncrypted = false;
    let sampleDecryptableAes128 = false;
    let sampleOutputExtension = parsed.outputExtension;
    let sampleParsedForHosts = null;
    if (parsed.isMaster && parsed.variants.length > 0 && !rootBlockedEncrypted) {
      try {
        // The variant often lives on another host than the master: fetch it under its own scoped rule.
        const sampleText = await withTemporaryRefererRule(
          parsed.variants[0].url,
          referer,
          () => fetchWithManagedTimeout(parsed.variants[0].url, { responseMode: 'text' })
        );
        const sampleParsed = parseHlsPlaylist(sampleText, parsed.variants[0].url);
        sampleParsedForHosts = sampleParsed;
        durationSec = sampleParsed.totalDurationSec;
        sampleDynamic = Boolean(sampleParsed.isDynamic);
        sampleBlockedEncrypted = Boolean(
          sampleParsed.drmEncrypted || (sampleParsed.encrypted && !sampleParsed.decryptableAes128)
        );
        sampleDecryptableAes128 = Boolean(sampleParsed.decryptableAes128);
        sampleOutputExtension = sampleParsed.outputExtension;
      } catch {
        // Duration and sample metadata estimation is best-effort
      }
    }

    rememberInspectedStream(url, [parsed, sampleParsedForHosts]);
    const variantsWithEstimate = parsed.variants.map((variant) => ({
      ...variant,
      durationSec,
      estimatedBytes: estimateHlsBytes(variant.bandwidth, durationSec)
    }));

    return stripSegmentsFromInspection({
      ...parsed,
      encrypted: rootBlockedEncrypted || sampleBlockedEncrypted,
      decryptableAes128: Boolean(parsed.decryptableAes128 || sampleDecryptableAes128),
      isDynamic: parsed.isDynamic || sampleDynamic,
      outputExtension: sampleOutputExtension,
      streamFormat: 'hls',
      totalDurationSec: durationSec,
      variants: variantsWithEstimate
    });
  });
}

/**
 * Builds the EXPORT_ANIMATED_MEDIA payload for a captured MSE item chosen by an overlay click.
 * @param {object} item Stored MSE capture entry.
 * @param {string} filename Templated filename stem.
 * @param {string} presetId
 * @param {{ promptSaveAs?: boolean }} settings
 * @param {string} requestId
 * @param {number} tabId
 * @returns {object}
 */
function buildMseAnimatedPayload(item, filename, presetId, settings, requestId, tabId) {
  return {
    url: item.url,
    isMse: true,
    mseId: typeof item.mseId === 'string' ? item.mseId : '',
    frameId: typeof item.frameId === 'number' ? item.frameId : undefined,
    videoMime: typeof item.videoMime === 'string' ? item.videoMime : '',
    mimeType: typeof item.mimeType === 'string' ? item.mimeType : '',
    mediaType: typeof item.type === 'string' ? item.type : '',
    filename,
    presetId,
    saveAs: Boolean(settings.promptSaveAs),
    requestId,
    tabId
  };
}

/**
 * Every video of a post shares handle_id: the later ones need a suffix of their own to stay distinct.
 * The position in the post serves when the page gives it, else the identity of the media.
 * @param {{ videoIndex?: unknown, videoCount?: unknown, isPositionUnknown?: unknown, mediaId?: unknown }} payload
 * @param {{ url: string, mseId?: string }} chosen
 * @returns {string} "_<position or media id>", or an empty string for the first or only video
 */
function tweetVideoSuffix({ videoIndex, videoCount, isPositionUnknown, mediaId }, chosen) {
  if (isPositionUnknown === true) {
    const identity = (typeof mediaId === 'string' && mediaId)
      || extractMediaId(chosen.url) || chosen.mseId || deriveFilenameStem(chosen.url);
    return `_${identity}`;
  }
  const isPosition = (value) => Number.isInteger(value) && value >= 1 && value <= X_INTEGRATION.MAX_VIDEOS_PER_POST;
  const isLater = isPosition(videoIndex) && isPosition(videoCount) && videoIndex > 1 && videoIndex <= videoCount;
  return isLater ? `_${videoIndex}` : '';
}

/**
 * @param {{ type: string, url: string }} item
 * @returns {boolean} The entry can be the video of a post.
 */
function isPostVideoCandidate(item) {
  return (item.type === MEDIA_TYPES.STREAM || item.type === MEDIA_TYPES.VIDEO)
    && !isLikelyAudioOnlyStreamUrl(item.url);
}

/**
 * The video the click names by itself: its direct address, else the one its GIF poster points to.
 * @param {{ directSrc?: string, posterUrl?: string }} payload
 * @returns {object | null}
 */
function resolveTweetSourceVideo({ directSrc, posterUrl }) {
  if (directSrc && isHttpUrl(directSrc)) {
    return { url: directSrc, isStream: false, ext: DEFAULT_FILENAMES.HLS_FMP4_EXT };
  }
  const gifThumbMatch = typeof posterUrl === 'string' ? posterUrl.match(X_INTEGRATION.GIF_THUMB_PATTERN) : null;
  if (!gifThumbMatch?.[1]) {
    return null;
  }
  return {
    url: `${X_INTEGRATION.TWEET_VIDEO_BASE_URL}${gifThumbMatch[1]}.${DEFAULT_FILENAMES.HLS_FMP4_EXT}`,
    isStream: false,
    mimeType: 'video/mp4',
    ext: DEFAULT_FILENAMES.HLS_FMP4_EXT
  };
}

/**
 * Reads the captures for an X click, waiting for the queued ones only when nothing else can answer.
 * @param {number} tabId
 * @param {string | undefined} mediaId
 * @param {boolean} hasSourceVideo The click names a video by itself.
 * @param {string | undefined} blobUrl Player address a stored MSE capture can answer alone, if any.
 * @returns {Promise<{ networkItems: Array<object>, mseItems: Array<object>, missingError: string }>}
 */
async function readTweetMedia(tabId, mediaId, hasSourceVideo, blobUrl) {
  // Taken before the read: an entry written in between would be in neither.
  const pending = [...(pendingNetworkEntries.get(tabId) || [])];
  const stored = await readStoredTabMedia(tabId);
  if (mediaId) {
    const networkItems = withPendingEntries(stored.networkItems, pending);
    if (networkItems.some((item) => isPostVideoCandidate(item) && extractMediaId(item.url) === mediaId)) {
      return { ...stored, networkItems };
    }
  }
  const hasStoredMse = Boolean(blobUrl) && stored.mseItems.some((item) => item?.blobUrl === blobUrl);
  return hasSourceVideo || hasStoredMse ? stored : readQueuedTabMedia(tabId);
}

/**
 * Resolves and downloads the video matching an inline X post click.
 * @param {number} tabId
 * @param {{ mediaId?: string, directSrc?: string, authorHandle?: string, tweetId?: string }} payload
 * @param {string} [pageUrl='']
 * @param {chrome.tabs.Tab} [senderTab]
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function handleTweetVideoDownload(tabId, payload, pageUrl = '', senderTab = undefined) {
  const settings = await loadSettings();
  const sourceVideo = resolveTweetSourceVideo(payload);
  const animatedPreset = typeof payload.animatedPreset === 'string' && Object.hasOwn(ANIMATED_PRESET_SPECS, payload.animatedPreset)
    ? payload.animatedPreset
    : '';
  const { networkItems, mseItems, missingError } = await readTweetMedia(
    tabId, payload.mediaId, Boolean(sourceVideo), animatedPreset ? '' : payload.blobUrl
  );
  const videoCandidates = networkItems.filter(isPostVideoCandidate);
  const allCandidatesForMatch = networkItems.filter(
    (item) => item.type === MEDIA_TYPES.STREAM || item.type === MEDIA_TYPES.VIDEO
  );

  let chosen = null;
  if (payload.mediaId) {
    const mediaMatches = rankVideoCandidates(
      videoCandidates.filter((item) => extractMediaId(item.url) === payload.mediaId)
    );
    chosen = mediaMatches[0] || null;
  }
  chosen = chosen || sourceVideo;
  const hasBlobUrl = typeof payload.blobUrl === 'string' && Boolean(payload.blobUrl);
  if (!chosen && !animatedPreset && hasBlobUrl) {
    chosen = mseItems.find((item) => item && item.blobUrl === payload.blobUrl) || null;
  }
  // A captured stream is not tied to the clicked element: in a post with several videos it may be another one
  if (!chosen && videoCandidates.length > 0 && payload.hasSeveralVideos !== true) {
    const rankedAll = rankVideoCandidates(videoCandidates);
    const distinctIds = new Set(rankedAll.map((item) => extractMediaId(item.url)).filter(Boolean));
    if (rankedAll.length === 1 || (!payload.mediaId && distinctIds.size === 1)) {
      const candidateId = extractMediaId(rankedAll[0].url);
      const isOtherMedia = Boolean(payload.mediaId && candidateId && candidateId !== payload.mediaId);
      chosen = isOtherMedia ? null : rankedAll[0];
    }
  }
  // Animated exports prefer any HTTP source above; the page's MSE capture is the last resort.
  if (!chosen && animatedPreset && hasBlobUrl && settings.enableMseCapture !== false) {
    chosen = mseItems.find((item) => item && item.blobUrl === payload.blobUrl) || null;
  }
  if (!chosen) {
    throw new Error(missingError);
  }

  const audioUrl = chosen.isStream
    ? findSiblingStreamAudioUrl(chosen, allCandidatesForMatch)
    : findCompanionAudioUrl(chosen.url, networkItems);

  const baseStem = payload.authorHandle && payload.tweetId
    ? `${payload.authorHandle}_${payload.tweetId}${tweetVideoSuffix(payload, chosen)}`
    : deriveFilenameStem(chosen.url, '', pageUrl, { mediaType: chosen.type });
  const templatedStem = applyFilenameTemplate(settings.filenameTemplate, {
    stem: baseStem,
    pageUrl: pageUrl || chosen.url,
    pageFolder: resolvePageFolder(settings, senderTab?.title, [pageUrl, senderTab?.url])
  });
  const filename = sanitizeFilename(templatedStem, chosen.ext || DEFAULT_FILENAMES.HLS_FMP4_EXT, {
    allowFolders: isFolderFilenameTemplate(settings.filenameTemplate)
  });

  if (animatedPreset) {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    if (chosen.isMse || isMseUrl(chosen.url)) {
      return handleExportAnimatedMedia(
        buildMseAnimatedPayload(chosen, templatedStem, animatedPreset, settings, requestId, tabId)
      );
    }
    return handleExportAnimatedMedia({
      url: chosen.url,
      mimeType: chosen.mimeType || '',
      isStream: Boolean(chosen.isStream),
      filename: templatedStem,
      presetId: animatedPreset,
      referer: pageUrl || chosen.url,
      saveAs: Boolean(settings.promptSaveAs),
      requestId,
      tabId
    });
  }

  return handleDownloadMedia({
    url: chosen.url,
    playlistUrl: chosen.url,
    audioUrl,
    isStream: Boolean(chosen.isStream),
    audioOnly: Boolean(payload.audioOnly),
    qualityPreference: typeof payload.qualityPreference === 'string' ? payload.qualityPreference : '',
    filename,
    saveAs: Boolean(settings.promptSaveAs),
    requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
    tabId
  }, senderTab);
}

/**
 * Cancels an active offscreen stream build and its Chrome download if already started.
 * @param {string} [requestId]
 * @returns {Promise<void>}
 */
async function cancelDownloadBuild(requestId) {
  // Sub-builds (a pack MSE item being staged or converted) run in offscreen under their own id.
  const activeSubIds = [];
  const cancelBuildState = async (buildState) => {
    buildState.cancelled = true;
    if (buildState.activeSubId) {
      activeSubIds.push(buildState.activeSubId);
    }
    if (buildState.downloadId !== null) {
      await chrome.downloads.cancel(buildState.downloadId).catch(() => {});
    }
  };
  if (requestId) {
    const buildState = activeBuilds.get(requestId);
    if (buildState) {
      await cancelBuildState(buildState);
    }
  } else {
    for (const buildState of activeBuilds.values()) {
      await cancelBuildState(buildState);
    }
  }

  await offscreenTransport.sendIfAlive({
    target: OFFSCREEN_MESSAGE_TARGET,
    type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
    requestId
  }).catch(() => {
    // Offscreen document may not exist or already be closing
  });
  for (const subId of activeSubIds) {
    await offscreenTransport.sendIfAlive({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
      requestId: subId
    }).catch(() => {
      // Offscreen document may not exist or already be closing
    });
  }
}

/**
 * Signals active live DVR or tab capture recorders in the offscreen worker to stop and finalize.
 * @param {string} [requestId]
 * @returns {Promise<void>}
 */
async function stopLiveRecording(requestId) {
  await Promise.all([
    offscreenTransport.sendIfAlive({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
      requestId
    }).catch(() => {}),
    offscreenTransport.sendIfAlive({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_STOP_TAB_CAPTURE,
      requestId
    }).catch(() => {})
  ]);
}

/**
 * The page folder of a name, worked out only for the template that has one.
 * @param {{ filenameTemplate?: string }} settings
 * @param {string | undefined} title
 * @param {Array<string | undefined>} pageAddresses
 * @returns {string}
 */
function resolvePageFolder(settings, title, pageAddresses) {
  return settings.filenameTemplate === FILENAME_TEMPLATES.TITLE_FOLDER
    ? buildPageFolderName(title, pageAddresses)
    : '';
}

/**
 * Calls chrome.downloads.download with the category folder applied to the sanitized filename.
 * When a folder was applied and Chrome rejects the request (or returns no id), retries once
 * with the plain filename so a rejected folder never loses the download. A closed Save As dialog is
 * reported as DOWNLOAD_CANCELLED, like any other cancellation.
 * @param {{ url: string, saveAs: boolean }} options
 * @param {string} plainFilename Sanitized filename without any category folder.
 * @param {string} folder Category folder, or '' for none.
 * @returns {Promise<number | undefined>}
 */
async function downloadWithFolderFallback(options, plainFilename, folder) {
  try {
    return await requestDownload(options, plainFilename, folder);
  } catch (err) {
    if (USER_CANCELLED_DOWNLOAD_PATTERN.test((err && err.message) || '')) {
      throw new Error('DOWNLOAD_CANCELLED');
    }
    throw err;
  }
}

/**
 * The download call of downloadWithFolderFallback. A name the browser refuses is tried again without
 * the category folder, then as the bare file name, so that no folder ever loses a file.
 * @param {{ url: string, saveAs: boolean }} options
 * @param {string} plainFilename
 * @param {string} folder
 * @returns {Promise<number | undefined>}
 */
async function requestDownload(options, plainFilename, folder) {
  const leafName = plainFilename.slice(plainFilename.lastIndexOf('/') + 1);
  const names = [...new Set([applyDownloadFolder(plainFilename, folder), plainFilename, leafName])];
  const lastName = names.pop();
  for (const filename of names) {
    try {
      const downloadId = await startNamedDownload(options, filename);
      if (typeof downloadId === 'number') {
        return downloadId;
      }
    } catch (err) {
      // Only a filename rejection is retried; user cancels and other errors propagate
      const message = err && err.message ? String(err.message) : String(err || '');
      if (!FILENAME_ERROR_PATTERN.test(message)) {
        throw err;
      }
    }
  }
  return startNamedDownload(options, lastName);
}

/**
 * One download attempt, its name kept for the browser's naming event.
 * @param {{ url: string, saveAs: boolean }} options
 * @param {string} filename
 * @returns {Promise<number | undefined>}
 */
async function startNamedDownload(options, filename) {
  const name = downloadNames.expect(options.url, filename);
  let downloadId;
  try {
    downloadId = await chrome.downloads.download({ ...options, filename });
  } catch (err) {
    name.drop();
    throw err;
  }
  name.started(downloadId);
  return downloadId;
}

/**
 * Starts a direct browser download for a non-stream media URL.
 * @param {object} payload
 * @param {string} rawStem
 * @param {string} requestId
 * @param {boolean | null} privateOrigin The download comes from a private window; null when unknown.
 * @returns {Promise<{ downloadId: number, requestId: string, retry: object | null }>} retry describes
 *   the second attempt open to a refused download, or null.
 */
async function startDirectDownload(payload, rawStem, requestId, privateOrigin) {
  const settings = await loadSettings();
  const classified = classifyMedia(payload.url);
  const fallbackExt = classified ? classified.ext : DEFAULT_FILENAMES.FALLBACK_EXT;
  const rawName = typeof payload.filename === 'string' ? payload.filename : '';
  const leafStart = Math.max(rawName.lastIndexOf('/'), rawName.lastIndexOf('\\')) + 1;
  const leafName = rawName.slice(leafStart);
  const dotIdx = leafName.lastIndexOf('.');
  const providedExt = dotIdx > 0 && dotIdx < leafName.length - 1 ? leafName.slice(dotIdx + 1) : '';
  const allowFolders = Boolean(payload.allowFolders) || isFolderFilenameTemplate(settings.filenameTemplate);
  const directFilename = sanitizeFilename(rawStem, providedExt || fallbackExt, { allowFolders });
  const ruleId = isHttpUrl(payload.url)
    ? await addTemporaryRefererRule(payload.url, payload.referer || '')
    : null;
  try {
    const downloadCategory = resolveDownloadCategory({
      hint: VALID_DOWNLOAD_CATEGORIES.has(payload.downloadCategory) ? payload.downloadCategory : '',
      mediaType: typeof payload.mediaType === 'string' ? payload.mediaType : '',
      ext: providedExt || fallbackExt
    });
    // Firefox makes a normal download, with the normal cookies, unless told otherwise; Chrome rejects
    // the option. A refusal is reported: falling back would move the download out of the private window.
    const keepPrivate = privateOrigin && isFirefoxBrowser() && isHttpUrl(payload.url);
    const downloadId = await downloadWithFolderFallback(
      { url: payload.url, saveAs: Boolean(payload.saveAs), ...(keepPrivate ? { incognito: true } : {}) },
      directFilename,
      getDownloadFolder(settings, downloadCategory)
    );
    // Chromium reports a download the worker started as a normal one, whatever window asked for it.
    // Firefox is told, and numbers its downloads anew after a restart.
    if (privateOrigin !== false && !isFirefoxBrowser() && typeof downloadId === 'number') {
      await rememberPrivateDownloadId(downloadId);
    }
    if (ruleId !== null) {
      await attachDownloadDnrRule(downloadId, ruleId);
    }
    // Chromium only: its Referer rules reach a fetch of the extension, never chrome.downloads.
    // A Save As choice cannot be replayed without asking again, so it is not retried.
    const canRetry = offscreenTransport.mode === OFFSCREEN_TRANSPORT_MODES.DOCUMENT
      && isHttpUrl(payload.url)
      && isHttpUrl(payload.referer)
      && !payload.saveAs;
    const retry = canRetry
      ? {
          url: payload.url,
          referer: payload.referer,
          rawStem,
          fallbackExt: providedExt || fallbackExt,
          allowFolders,
          downloadCategory
        }
      : null;
    return { downloadId, requestId, retry };
  } catch (err) {
    if (ruleId !== null) {
      await removeTemporaryRefererRule(ruleId);
    }
    throw err;
  }
}

const KNOWN_LIVE_END_REASONS = new Set(Object.values(LIVE_RECORD_END_REASONS));

/**
 * Keeps a live recording end reason only when it is one of LIVE_RECORD_END_REASONS.
 * @param {unknown} value
 * @returns {string} The reason, or an empty string when absent or unknown.
 */
function sanitizeLiveEndReason(value) {
  return typeof value === 'string' && KNOWN_LIVE_END_REASONS.has(value) ? value : '';
}

/**
 * Keeps the optional completion notes of an offscreen result: the number of skipped live segments
 * (positive safe integer only), the segment-cap truncation flag (exactly true only) and the duration of
 * the DASH periods left out of the file (finite number above zero only) and the size cap a live
 * recording actually ran under (positive safe integer only).
 * @param {unknown} result
 * @returns {{ liveSkippedSegments?: number, segmentsTruncated?: boolean, excludedDurationSec?: number, liveCapBytes?: number }}
 */
function sanitizeCompletionExtras(result) {
  const extras = {};
  if (!result || typeof result !== 'object') {
    return extras;
  }
  if (Number.isSafeInteger(result.liveSkippedSegments) && result.liveSkippedSegments > 0) {
    extras.liveSkippedSegments = result.liveSkippedSegments;
  }
  if (result.segmentsTruncated === true) {
    extras.segmentsTruncated = true;
  }
  if (typeof result.excludedDurationSec === 'number' && Number.isFinite(result.excludedDurationSec) && result.excludedDurationSec > 0) {
    extras.excludedDurationSec = result.excludedDurationSec;
  }
  if (Number.isSafeInteger(result.liveCapBytes) && result.liveCapBytes > 0) {
    extras.liveCapBytes = result.liveCapBytes;
  }
  return extras;
}

/**
 * Broadcasts stream download completion or failure to open extension UI listeners.
 * @param {string} requestId
 * @param {string} url
 * @param {boolean} ok
 * @param {string} [error='']
 * @param {string} [liveEndReason=''] One of LIVE_RECORD_END_REASONS; omitted from the message when empty.
 * @param {{ liveSkippedSegments?: number, segmentsTruncated?: boolean, excludedDurationSec?: number, liveCapBytes?: number }} [completionExtras={}] Output of sanitizeCompletionExtras.
 */
function notifyStreamFinished(requestId, url, ok, error = '', liveEndReason = '', completionExtras = {}) {
  chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED,
    requestId,
    url,
    ok,
    error,
    ...(liveEndReason ? { liveEndReason } : {}),
    ...completionExtras
  }).catch(() => {
    // Popup may be closed
  });
}

/**
 * Shared offscreen blob assembly, Chrome download, cancellation, and cleanup pipeline.
 * @param {{
 *   requestId: string,
 *   targetUrl: string,
 *   rawStem: string,
 *   fallbackExt: string,
 *   saveAs: boolean,
 *   allowFolders: boolean,
 *   tabId: number,
 *   downloadCategory?: string,
 *   audioOnly?: boolean,
 *   mediaType?: string,
 *   relatedUrls?: string[],
 *   buildOffscreenMessage: (settings: object) => object
 * }} params
 * @returns {Promise<{ downloadId: number, requestId: string, liveEndReason?: string, liveSkippedSegments?: number, segmentsTruncated?: boolean, excludedDurationSec?: number, liveCapBytes?: number }>}
 */
async function executeOffscreenBlobDownload({
  requestId,
  targetUrl,
  rawStem,
  fallbackExt,
  saveAs,
  allowFolders,
  tabId,
  referer = '',
  isLiveRecord = false,
  isTabCapture = false,
  downloadCategory = '',
  audioOnly = false,
  mediaType = '',
  relatedUrls = [],
  buildOffscreenMessage,
  runOffscreenBuild,
  announceFailure = true,
  isArchive = false,
  privateOrigin = false
}) {
  const caller = callerFollowedRequests.get(requestId);
  // Asked before the build: a private tab closed meanwhile could no longer be told apart.
  const originLookup = caller ? Promise.resolve(caller.privateOrigin) : isIncognitoOrigin({ tabId, privateOrigin });
  // An archive is made of several files: nothing kept about it stands under one of their addresses.
  // Its build still names one, which is where a reopened popup offers to cancel it.
  const reportedUrl = isArchive ? '' : targetUrl;
  const releaseBuildKeepAlive = offscreenTransport.holdKeepAlive();
  const buildState = {
    cancelled: false,
    downloadId: null,
    url: targetUrl,
    done: 0,
    total: 0,
    tabId,
    isLiveRecord: Boolean(isLiveRecord),
    isTabCapture: Boolean(isTabCapture)
  };
  activeBuilds.set(requestId, buildState);
  activeOffscreenBuilds += 1;
  if (buildState.isLiveRecord && tabId >= 0) {
    refreshTabBadge(tabId).catch(() => {});
  }
  let blobUrl = '';
  try {
    const settings = await loadSettings();
    if (buildState.cancelled) {
      throw new Error('DOWNLOAD_CANCELLED');
    }

    await enqueueOffscreenOp(() => ensureOffscreenDocument());
    if (buildState.cancelled) {
      throw new Error('DOWNLOAD_CANCELLED');
    }

    const executeBuild = typeof runOffscreenBuild === 'function'
      ? () => runOffscreenBuild(settings)
      : () => offscreenTransport.send(buildOffscreenMessage(settings));
    const result = await withTemporaryRefererRule(targetUrl, referer, executeBuild, {
      extensionInitiatorOnly: true,
      relatedUrls,
      onRuleCreated: (ruleId) => {
        refererRuleIdsByRequest.set(requestId, ruleId);
      },
      onRuleRemoved: () => {
        refererRuleIdsByRequest.delete(requestId);
      }
    });

    if (buildState.cancelled) {
      if (result && result.blobUrl) {
        await revokeOffscreenBlob(result.blobUrl);
      }
      throw new Error('DOWNLOAD_CANCELLED');
    }

    if (!result || !result.ok || !result.blobUrl) {
      throw new Error((result && result.error) || 'HLS_ERROR');
    }

    blobUrl = result.blobUrl;
    const allowDownloadFolders = allowFolders || isFolderFilenameTemplate(settings.filenameTemplate);
    const finalFilename = sanitizeFilename(
      rawStem,
      result.outputExtension || fallbackExt,
      { allowFolders: allowDownloadFolders }
    );
    const resolvedCategory = resolveDownloadCategory({
      hint: downloadCategory,
      audioOnly: Boolean(audioOnly),
      mediaType,
      ext: result.outputExtension || fallbackExt
    });
    const downloadId = await downloadWithFolderFallback(
      { url: blobUrl, saveAs: Boolean(saveAs) },
      finalFilename,
      getDownloadFolder(settings, resolvedCategory)
    );
    buildState.downloadId = downloadId;

    if (buildState.cancelled) {
      if (typeof downloadId === 'number') {
        await chrome.downloads.cancel(downloadId).catch(() => {});
        await cleanupDownloadBlob(downloadId, blobUrl);
      } else {
        await revokeOffscreenBlob(blobUrl);
      }
      blobUrl = '';
      throw new Error('DOWNLOAD_CANCELLED');
    }

    if (typeof downloadId !== 'number') {
      throw new Error('DOWNLOAD_FAILED');
    }

    inFlightDownloadBlobs.set(downloadId, blobUrl);
    try {
      await chrome.storage.session.set({ [downloadBlobKey(downloadId)]: blobUrl });
    } catch {
      // Best-effort bookkeeping: the in-memory mapping still releases the blob when the download ends.
    }
    holdDownloadKeepAlive(downloadId);
    const [dlItem] = await chrome.downloads.search({ id: downloadId });
    if (!dlItem) {
      releaseDownloadKeepAlive(downloadId);
    } else if (dlItem.state !== 'in_progress' && !isPaused(dlItem)) {
      await cleanupDownloadBlob(downloadId, blobUrl);
    }
    const liveEndReason = sanitizeLiveEndReason(result.liveEndReason);
    const completionExtras = sanitizeCompletionExtras(result);
    notifyStreamFinished(requestId, targetUrl, true, '', liveEndReason, completionExtras);
    if (!callerFollowedRequests.has(requestId)) {
      await downloadTracker.follow(downloadId, {
        requestId,
        tabId,
        // A tab that could not be read may have been private: nothing is kept about it.
        incognito: (await originLookup) !== false,
        url: boundCapturedSecondaryUrl(reportedUrl),
        name: boundCapturedText(finalFilename)
      });
    }
    return {
      downloadId,
      requestId,
      ...(liveEndReason ? { liveEndReason } : {}),
      ...completionExtras
    };
  } catch (err) {
    if (typeof buildState.downloadId === 'number' && chrome.storage && chrome.storage.session) {
      await chrome.storage.session.remove(downloadBlobKey(buildState.downloadId)).catch(() => {});
    }
    if (typeof buildState.downloadId === 'number') {
      inFlightDownloadBlobs.delete(buildState.downloadId);
      releaseDownloadKeepAlive(buildState.downloadId);
    }
    if (blobUrl) {
      await revokeOffscreenBlob(blobUrl);
    }
    if (announceFailure) {
      const error = err && err.message ? err.message : 'HLS_ERROR';
      // Recorded before it is told: a page that shows it must find it there to mark it seen.
      await recordTabFailure(
        tabId,
        { requestId, url: reportedUrl, name: `${rawStem}.${fallbackExt}`, ...caller?.failure, error },
        (await originLookup) !== false
      );
      if (err && typeof err === 'object') {
        err.failureRecorded = true;
      }
      notifyStreamFinished(requestId, targetUrl, false, error);
    }
    throw err;
  } finally {
    const wasLiveRecord = Boolean(buildState.isLiveRecord);
    activeBuilds.delete(requestId);
    activeOffscreenBuilds -= 1;
    releaseBuildKeepAlive();
    if (wasLiveRecord && tabId >= 0) {
      refreshTabBadge(tabId).catch(() => {});
    }
    enqueueOffscreenOp(() => maybeCloseOffscreenDocument()).catch(() => {});
  }
}

/**
 * Second attempt of a direct download the server refused: the file is fetched through the offscreen
 * document, under the Referer rule, and saved from a Blob URL.
 * @param {{ requestId: string, tabId: number, retry: object }} record Tracked record of the refused download.
 * @returns {Promise<number>} Id of the new download.
 */
async function downloadThroughExtensionFetch({ requestId, tabId, retry }) {
  // Only a download of a normal window keeps what a second attempt needs.
  callerFollowedRequests.set(requestId, { privateOrigin: false });
  try {
    const result = await executeOffscreenBlobDownload({
      requestId,
      targetUrl: retry.url,
      rawStem: retry.rawStem,
      fallbackExt: retry.fallbackExt,
      saveAs: false,
      allowFolders: retry.allowFolders,
      tabId,
      referer: retry.referer,
      downloadCategory: retry.downloadCategory,
      // The tracker reports the first refusal instead of whatever this attempt ran into.
      announceFailure: false,
      buildOffscreenMessage: () => ({
        target: OFFSCREEN_MESSAGE_TARGET,
        type: MESSAGE_TYPES.OFFSCREEN_BUILD_FILE_BLOB,
        requestId,
        url: retry.url
      })
    });
    return result.downloadId;
  } finally {
    callerFollowedRequests.delete(requestId);
  }
}

/**
 * Assembles an HLS or DASH stream in the offscreen document and initiates download.
 * @param {object} payload
 * @param {string} rawStem
 * @param {string} requestId
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function startStreamDownload(payload, rawStem, requestId) {
  const targetPlaylist = payload.playlistUrl || payload.url;
  if (!isHttpUrl(targetPlaylist)) {
    throw new Error('INVALID_URL');
  }

  return executeOffscreenBlobDownload({
    requestId,
    targetUrl: payload.url,
    rawStem,
    fallbackExt: payload.audioOnly ? DEFAULT_FILENAMES.AUDIO_M4A_EXT : DEFAULT_FILENAMES.HLS_TS_EXT,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId: typeof payload.tabId === 'number' ? payload.tabId : -1,
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    isLiveRecord: Boolean(payload.recordLive),
    downloadCategory: VALID_DOWNLOAD_CATEGORIES.has(payload.downloadCategory) ? payload.downloadCategory : '',
    audioOnly: Boolean(payload.audioOnly),
    mediaType: typeof payload.mediaType === 'string' ? payload.mediaType : '',
    relatedUrls: [
      targetPlaylist,
      typeof payload.audioUrl === 'string' ? payload.audioUrl : '',
      ...lookupInspectedStreamUrls([payload.url, targetPlaylist, payload.audioUrl])
    ],
    buildOffscreenMessage: (settings) => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: payload.recordLive
        ? MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE
        : MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId,
      playlistUrl: targetPlaylist,
      originalUrl: payload.url,
      audioUrl: typeof payload.audioUrl === 'string' ? payload.audioUrl : '',
      audioOnly: Boolean(payload.audioOnly),
      progressiveMux: Boolean(payload.progressiveMux),
      audioFormat: settings.audioExportFormat || AUDIO_EXPORT_FORMATS.M4A,
      concurrency: settings.hlsFetchConcurrency,
      qualityPreference: typeof payload.qualityPreference === 'string' && payload.qualityPreference
        ? payload.qualityPreference
        : settings.defaultQuality,
      pollIntervalMs: typeof payload.pollIntervalMs === 'number' ? payload.pollIntervalMs : undefined
    })
  });
}

/**
 * Exports a captured MSE stream buffer from the tab's content bridge into offscreen and downloads it.
 * @param {object} payload
 * @param {string} rawStem
 * @param {string} requestId
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function startMseDownload(payload, rawStem, requestId) {
  const tabId = typeof payload.tabId === 'number' ? payload.tabId : -1;
  if (tabId < 0) {
    throw new Error('NO_ACTIVE_TAB');
  }
  const mseId = payload.mseId || payload.url.slice(MSE_CONSTANTS.URL_PREFIX.length);
  if (!mseId) {
    throw new Error('MSE_NOT_FOUND');
  }
  const frameId = typeof payload.frameId === 'number' ? payload.frameId : undefined;
  const fallbackExt = payload.audioOnly
    ? DEFAULT_FILENAMES.AUDIO_M4A_EXT
    : (payload.ext || DEFAULT_FILENAMES.HLS_FMP4_EXT);

  return executeOffscreenBlobDownload({
    requestId,
    targetUrl: payload.url,
    rawStem,
    fallbackExt,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId,
    downloadCategory: VALID_DOWNLOAD_CATEGORIES.has(payload.downloadCategory) ? payload.downloadCategory : '',
    audioOnly: Boolean(payload.audioOnly),
    mediaType: typeof payload.mediaType === 'string' ? payload.mediaType : '',
    runOffscreenBuild: (settings) => {
      const msg = {
        type: MESSAGE_TYPES.EXPORT_MSE_STREAM,
        requestId,
        mseId,
        audioOnly: Boolean(payload.audioOnly),
        audioFormat: (settings && settings.audioExportFormat) || AUDIO_EXPORT_FORMATS.M4A
      };
      if (typeof frameId === 'number') {
        return chrome.tabs.sendMessage(tabId, msg, { frameId });
      }
      return chrome.tabs.sendMessage(tabId, msg);
    }
  }).catch((err) => {
    // A failed export usually means the frame lost the capture: drop what can no longer be served.
    if (!err || err.message !== 'DOWNLOAD_CANCELLED') {
      pruneStaleMseCaptures(tabId);
    }
    throw err;
  });
}

/**
 * Resolves raw download filename stem without stripping folder dots like "example.com/clip".
 * Only a real media extension (or the known target extension of the call) is stripped, so stems such as
 * "Mr. Bean at the beach" or "Stickers v1.2" keep their last dot-suffix.
 * @param {string | undefined} rawFilename
 * @param {string} fallbackUrl
 * @param {string} [knownExt=''] Target extension of the call (without dot), when known.
 * @returns {string}
 */
function resolveDownloadStem(rawFilename, fallbackUrl, knownExt = '') {
  if (typeof rawFilename === 'string' && rawFilename) {
    return stripKnownMediaExtension(rawFilename, knownExt);
  }
  return deriveFilenameStem(fallbackUrl, '');
}

/**
 * Resolves the stem of a caller that passes a `suggestedFilename`: such a name always ends with an extension
 * derived from the MIME type (possibly not on the known media list, e.g. bmp or x-icon), so the last dot-suffix
 * is always stripped.
 * @param {string | undefined} rawFilename
 * @param {string} fallbackUrl
 * @returns {string}
 */
function resolveSuggestedFilenameStem(rawFilename, fallbackUrl) {
  if (typeof rawFilename === 'string' && rawFilename) {
    return rawFilename.replace(/\.[^./\\]+$/, '');
  }
  return deriveFilenameStem(fallbackUrl, '');
}

/**
 * Downloads an HLS subtitle track (merging segmented WebVTT manifests in offscreen) via Chrome downloads.
 * @param {{ subtitleUrl: string, filename?: string, saveAs?: boolean, allowFolders?: boolean, requestId?: string,
 *   referer?: string, tabId?: number }} payload
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function handleDownloadHlsSubtitle(payload) {
  if (!payload || typeof payload !== 'object' || !isHttpUrl(payload.subtitleUrl)) {
    throw new Error('INVALID_URL');
  }

  const rawStem = resolveDownloadStem(payload.filename, payload.subtitleUrl);
  const requestId = typeof payload.requestId === 'string' && payload.requestId
    ? payload.requestId
    : generateRequestId(REQUEST_ID_PREFIXES.SUBTITLE);

  return executeOffscreenBlobDownload({
    privateOrigin: payload.privateOrigin === true,
    requestId,
    targetUrl: payload.subtitleUrl,
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    rawStem,
    fallbackExt: payload.subtitleFormat === 'srt' ? 'srt' : DEFAULT_FILENAMES.SUBTITLE_EXT,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId: typeof payload.tabId === 'number' ? payload.tabId : -1,
    downloadCategory: DOWNLOAD_CATEGORIES.SUBTITLE,
    buildOffscreenMessage: (settings) => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB,
      requestId,
      subtitleUrl: payload.subtitleUrl,
      subtitleFormat: payload.subtitleFormat === 'srt' ? 'srt' : 'vtt',
      concurrency: settings.hlsFetchConcurrency
    })
  });
}

/**
 * A click on an animated image or on a plain video file does not wait: the address is enough in
 * practice, and the captured lists only refine it.
 * @param {{ directVideoUrl?: string, isAnimatedImage?: boolean }} payload
 * @returns {boolean}
 */
function isSiteClickAnswerableNow({ directVideoUrl, isAnimatedImage }) {
  if (!isHttpUrl(directVideoUrl)) {
    return false;
  }
  if (isAnimatedImage) {
    return true;
  }
  const classified = classifyMedia(directVideoUrl);
  return classified?.type === MEDIA_TYPES.VIDEO && !classified.isStream && !isLikelyVideoOnlyDirectUrl(directVideoUrl);
}

/**
 * Resolves and downloads the best available video stream or capture for a site overlay click.
 * @param {number} tabId
 * @param {{ requestId?: string, siteId?: string, pageUrl?: string, title?: string, directVideoUrl?: string, blobUrl?: string, isAnimatedImage?: boolean }} payload
 * @param {string} [fallbackPageUrl='']
 * @param {chrome.tabs.Tab} [senderTab]
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function handleSiteVideoDownload(tabId, payload, fallbackPageUrl = '', senderTab = undefined) {
  // The read comes first, so that it takes its place in the queue before anything else is awaited.
  const [media, settings] = await Promise.all([
    isSiteClickAnswerableNow(payload) ? readStoredTabMedia(tabId) : readQueuedTabMedia(tabId),
    loadSettings()
  ]);
  const { networkItems, missingError } = media;
  const mseItems = settings.enableMseCapture ? media.mseItems : [];

  const streams = rankVideoCandidates(
    networkItems.filter((item) => item.type === MEDIA_TYPES.STREAM && !isLikelyAudioOnlyStreamUrl(item.url))
  );
  const directNetworkVideos = networkItems
    .filter((item) => item.type === MEDIA_TYPES.VIDEO && !isLikelyAudioOnlyStreamUrl(item.url))
    .sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
  const sortedMseItems = [...mseItems].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));

  const pageUrl = payload.pageUrl || fallbackPageUrl;
  let exactDirect = null;
  if (payload.directVideoUrl && isHttpUrl(payload.directVideoUrl)) {
    const existingDirect = networkItems.find((item) => item.url === payload.directVideoUrl);
    if (existingDirect) {
      exactDirect = existingDirect;
    } else {
      const classified = classifyMedia(payload.directVideoUrl);
      exactDirect = {
        url: payload.directVideoUrl,
        isStream: classified ? classified.isStream : false,
        ext: classified ? classified.ext : DEFAULT_FILENAMES.HLS_FMP4_EXT,
        mimeType: classified && classified.mimeType ? classified.mimeType : '',
        referer: pageUrl
      };
    }
  }

  const matchedMse = payload.blobUrl
    ? mseItems.find((item) => item.blobUrl && item.blobUrl === payload.blobUrl) || null
    : null;

  const matchedDirectStream = exactDirect
    ? findMatchingStreamForDirectUrl(exactDirect.url, streams)
    : null;
  const preferMatchedMse = Boolean(matchedMse && (streams.length === 0 || mseItems.length > 1));
  const preferStreamOverDirect = Boolean(
    matchedDirectStream && (isLikelyVideoOnlyDirectUrl(exactDirect.url) || exactDirect.isStream)
  );
  const chosen = (payload.isAnimatedImage ? exactDirect : null)
    || (preferStreamOverDirect ? matchedDirectStream : null)
    || (exactDirect && !isLikelyVideoOnlyDirectUrl(exactDirect.url) ? exactDirect : null)
    || (preferMatchedMse ? matchedMse : null)
    || matchedDirectStream
    || exactDirect
    || streams[0]
    || matchedMse
    || directNetworkVideos[0]
    || sortedMseItems[0]
    || null;

  if (!chosen) {
    throw new Error(missingError);
  }
  if (payload.audioOnly && (payload.isAnimatedImage || chosen.type === MEDIA_TYPES.IMAGE)) {
    throw new Error('NO_AUDIO_TRACK');
  }

  const companionAudioUrl = chosen.isMse
    ? ''
    : (chosen.isStream
        ? findSiblingStreamAudioUrl(chosen, networkItems)
        : findCompanionAudioUrl(chosen.url, networkItems));

  const baseStem = cleanMediaTitle(payload.title)
    || deriveFilenameStem(chosen.url, cleanMediaTitle(chosen.title), pageUrl, { mediaType: chosen.type });
  const templatedStem = applyFilenameTemplate(settings.filenameTemplate, {
    stem: baseStem,
    pageUrl: pageUrl || chosen.url,
    pageFolder: resolvePageFolder(settings, senderTab?.title, [pageUrl, senderTab?.url])
  });
  const filename = sanitizeFilename(templatedStem, chosen.ext || DEFAULT_FILENAMES.HLS_FMP4_EXT, {
    allowFolders: isFolderFilenameTemplate(settings.filenameTemplate)
  });

  const animatedPreset = typeof payload.animatedPreset === 'string' && Object.hasOwn(ANIMATED_PRESET_SPECS, payload.animatedPreset)
    ? payload.animatedPreset
    : '';
  if (animatedPreset) {
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
    if (chosen.isMse || isMseUrl(chosen.url)) {
      return handleExportAnimatedMedia(
        buildMseAnimatedPayload(chosen, templatedStem, animatedPreset, settings, requestId, tabId)
      );
    }
    return handleExportAnimatedMedia({
      url: chosen.url,
      mimeType: chosen.mimeType || '',
      isStream: Boolean(chosen.isStream),
      filename: templatedStem,
      presetId: animatedPreset,
      referer: pageUrl || chosen.url,
      saveAs: Boolean(settings.promptSaveAs),
      requestId,
      tabId
    });
  }

  return handleDownloadMedia({
    url: chosen.url,
    playlistUrl: chosen.url,
    audioUrl: companionAudioUrl,
    isStream: Boolean(chosen.isStream),
    isMse: Boolean(chosen.isMse || isMseUrl(chosen.url)),
    mseId: chosen.mseId || '',
    frameId: typeof chosen.frameId === 'number' ? chosen.frameId : undefined,
    ext: chosen.ext || '',
    referer: chosen.referer || pageUrl,
    audioOnly: Boolean(payload.audioOnly),
    qualityPreference: typeof payload.qualityPreference === 'string' ? payload.qualityPreference : '',
    mediaType: typeof chosen.type === 'string' ? chosen.type : '',
    downloadCategory: payload.isAnimatedImage && exactDirect && chosen === exactDirect
      ? DOWNLOAD_CATEGORIES.ANIMATED
      : '',
    filename,
    saveAs: Boolean(settings.promptSaveAs),
    requestId: typeof payload.requestId === 'string' ? payload.requestId : '',
    tabId
  }, senderTab);
}

/**
 * Converts an image or SVG via offscreen canvas to PNG or JPG and initiates download.
 * @param {object} payload
 * @param {string} rawStem
 * @param {string} requestId
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function startImageConversionDownload(payload, rawStem, requestId) {
  const targetFormat = String(payload.convertTo || '').toLowerCase();
  return executeOffscreenBlobDownload({
    requestId,
    targetUrl: payload.url,
    rawStem,
    fallbackExt: targetFormat || IMAGE_CONVERT_FORMATS.PNG,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId: typeof payload.tabId === 'number' ? payload.tabId : -1,
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    downloadCategory: DOWNLOAD_CATEGORIES.IMAGE,
    buildOffscreenMessage: (settings) => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_IMAGE,
      requestId,
      targetUrl: payload.url,
      targetFormat,
      width: Number.isFinite(payload.width) ? payload.width : 0,
      height: Number.isFinite(payload.height) ? payload.height : 0,
      rasterSizePx: Number.isFinite(payload.rasterSizePx) ? payload.rasterSizePx : 0,
      jpgQualityPercent: settings.jpgQualityPercent,
      maxImageResizePx: settings.maxImageResizePx,
      symbolId: typeof payload.svgSymbolId === 'string' ? payload.svgSymbolId : ''
    })
  });
}

/**
 * Extracts and optimizes an external SVG sprite symbol via offscreen and initiates download.
 * @param {object} payload
 * @param {string} rawStem
 * @param {string} requestId
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function startSvgSymbolDownload(payload, rawStem, requestId) {
  return executeOffscreenBlobDownload({
    requestId,
    targetUrl: payload.url,
    rawStem,
    fallbackExt: DEFAULT_FILENAMES.SVG_EXT,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId: typeof payload.tabId === 'number' ? payload.tabId : -1,
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    downloadCategory: DOWNLOAD_CATEGORIES.IMAGE,
    buildOffscreenMessage: () => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_EXTRACT_SVG_SYMBOL,
      requestId,
      targetUrl: payload.url,
      symbolId: typeof payload.svgSymbolId === 'string' ? payload.svgSymbolId : ''
    })
  });
}

/**
 * Fetches a direct HTTP video/audio URL and decodes its audio track into PCM 16-bit WAV in offscreen.
 * @param {object} payload
 * @param {string} rawStem
 * @param {string} requestId
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function startDirectAudioWavDownload(payload, rawStem, requestId) {
  return executeOffscreenBlobDownload({
    requestId,
    targetUrl: payload.url,
    rawStem,
    fallbackExt: DEFAULT_FILENAMES.AUDIO_WAV_EXT,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId: typeof payload.tabId === 'number' ? payload.tabId : -1,
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    downloadCategory: DOWNLOAD_CATEGORIES.AUDIO,
    buildOffscreenMessage: (settings) => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_DECODE_WAV,
      requestId,
      targetUrl: payload.url,
      audioFormat: settings.audioExportFormat
    })
  });
}

/**
 * Starts a MediaRecorder capture of the active browser tab via chrome.tabCapture + offscreen.
 * @param {object} payload
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function handleStartTabCapture(payload) {
  const tabId = payload && typeof payload.tabId === 'number' ? payload.tabId : -1;
  const tabUrl = payload && typeof payload.tabUrl === 'string' ? payload.tabUrl : '';
  if (tabId < 0) {
    throw new Error('NO_ACTIVE_TAB');
  }
  if (!isHttpUrl(tabUrl)) {
    throw new Error('RESTRICTED_PAGE');
  }
  if (!chrome.tabCapture || typeof chrome.tabCapture.getMediaStreamId !== 'function') {
    throw new Error('TAB_CAPTURE_UNAVAILABLE');
  }

  let streamId = '';
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch {
    throw new Error('TAB_CAPTURE_UNAVAILABLE');
  }
  if (!streamId) {
    throw new Error('TAB_CAPTURE_UNAVAILABLE');
  }

  const requestId = payload && typeof payload.requestId === 'string' && payload.requestId
    ? payload.requestId
    : generateRequestId(REQUEST_ID_PREFIXES.CAPTURE);
  const rawTitle = (payload && typeof payload.title === 'string' && cleanMediaTitle(payload.title))
    || deriveFilenameStem(tabUrl, '');
  const settings = await loadSettings().catch(() => ({}));
  const templatedStem = applyFilenameTemplate(settings.filenameTemplate, {
    stem: rawTitle,
    pageUrl: tabUrl,
    pageFolder: resolvePageFolder(settings, payload.title, [tabUrl])
  });

  return executeOffscreenBlobDownload({
    privateOrigin: payload.privateOrigin === true,
    requestId,
    targetUrl: tabUrl,
    rawStem: templatedStem,
    fallbackExt: DEFAULT_FILENAMES.WEBM_EXT,
    saveAs: Boolean(payload && payload.saveAs),
    allowFolders: isFolderFilenameTemplate(settings.filenameTemplate),
    tabId,
    isLiveRecord: true,
    isTabCapture: true,
    downloadCategory: DOWNLOAD_CATEGORIES.VIDEO,
    buildOffscreenMessage: () => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_START_TAB_CAPTURE,
      requestId,
      streamId,
      originalUrl: tabUrl,
      tabCaptureBitrateMbps: settings.tabCaptureBitrateMbps
    })
  });
}

/**
 * Returns the caller-provided request id of an animated export, or a fresh one.
 * @param {{ requestId?: unknown }} payload
 * @returns {string}
 */
function resolveAnimatedRequestId(payload) {
  if (typeof payload.requestId === 'string' && payload.requestId) {
    return payload.requestId;
  }
  return generateRequestId(ANIMATED_REQUEST_ID_PREFIX);
}

/**
 * Returns true when a captured MSE item clearly carries no picture track.
 * @param {{ mediaType?: unknown, videoMime?: unknown, mimeType?: unknown, audioMime?: unknown }} payload
 * @returns {boolean}
 */
function isAudioOnlyMseItem(payload) {
  if (payload.mediaType === MEDIA_TYPES.AUDIO) {
    return true;
  }
  const videoMime = typeof payload.videoMime === 'string' ? payload.videoMime : '';
  if (videoMime) {
    return false;
  }
  const mimeType = typeof payload.mimeType === 'string' ? payload.mimeType.toLowerCase() : '';
  const audioMime = typeof payload.audioMime === 'string' ? payload.audioMime : '';
  return mimeType.startsWith(AUDIO_MIME_PREFIX) || Boolean(audioMime);
}

/**
 * After a failed MSE export, drops the tab's stale captures in the background and tells the popup.
 * @param {number} tabId
 */
function pruneStaleMseCaptures(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) {
    return;
  }
  reconcileTabMse(tabId, { broadcast: true }).catch(() => {
    // The next listing reconciles again
  });
}

/**
 * Asks the tab's MSE bridge to stage a video-only capture in offscreen under `stageId`.
 * @param {{ tabId: number, frameId?: number, mseId: string, stageId: string }} params
 *   frameId targets one frame; when it is not a number the message goes to the whole tab
 * @returns {Promise<object>} the bridge answer, or `{ ok: false, error: 'MSE_NOT_FOUND' }` when nothing answered
 */
async function stageMseCaptureInTab({ tabId, frameId, mseId, stageId }) {
  const exportMessage = {
    type: MESSAGE_TYPES.EXPORT_MSE_STREAM,
    requestId: stageId,
    mseId,
    audioOnly: false,
    videoOnly: true
  };
  try {
    const response = typeof frameId === 'number'
      ? await chrome.tabs.sendMessage(tabId, exportMessage, { frameId })
      : await chrome.tabs.sendMessage(tabId, exportMessage);
    // No listener answered: the bridge no longer knows this stream (page reloaded or frame gone).
    if (response && typeof response === 'object') {
      if (response.error === 'MSE_NOT_FOUND') {
        pruneStaleMseCaptures(tabId);
      }
      return response;
    }
    pruneStaleMseCaptures(tabId);
    return { ok: false, error: 'MSE_NOT_FOUND' };
  } catch {
    pruneStaleMseCaptures(tabId);
    return { ok: false, error: 'MSE_NOT_FOUND' };
  }
}

/**
 * Drops what offscreen holds under an id (a staged or partially staged MSE source, prepared pack
 * results) now instead of waiting for its offscreen TTL. Failures are ignored.
 * @param {string} id
 * @returns {Promise<void>}
 */
async function dropStagedMseCapture(id) {
  await offscreenTransport.send({
    target: OFFSCREEN_MESSAGE_TARGET,
    type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
    requestId: id
  }).catch(() => {});
}

/**
 * Converts a captured MSE stream into an animated export in two steps driven from here:
 * the tab's bridge stages the video-only capture in offscreen (bounded by its own export timeout),
 * then offscreen converts the staged source, so the long encode never runs under that timeout.
 * The MSE id comes only from the payload: the mse:// URL is page-controlled.
 * @param {object} payload
 * @param {{ presetId: string, fitMode: string, spec: { ext: string } }} options
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function startMseAnimatedExport(payload, { presetId, fitMode, spec }) {
  const tabId = typeof payload.tabId === 'number' ? payload.tabId : -1;
  if (tabId < 0) {
    throw new Error('NO_ACTIVE_TAB');
  }
  const mseId = typeof payload.mseId === 'string' ? payload.mseId : '';
  if (!mseId) {
    throw new Error('MSE_NOT_FOUND');
  }
  if (isAudioOnlyMseItem(payload)) {
    throw new Error('ANIMATED_SOURCE_UNAVAILABLE');
  }
  const frameId = typeof payload.frameId === 'number' ? payload.frameId : undefined;
  const requestId = resolveAnimatedRequestId(payload);
  const rawStem = resolveDownloadStem(payload.filename || DEFAULT_FILENAMES.BASE, payload.url, spec.ext);
  const codecMime = typeof payload.videoMime === 'string' ? payload.videoMime : '';

  return executeOffscreenBlobDownload({
    privateOrigin: payload.privateOrigin === true,
    requestId,
    targetUrl: payload.url,
    rawStem,
    fallbackExt: spec.ext,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId,
    referer: '',
    downloadCategory: DOWNLOAD_CATEGORIES.ANIMATED,
    runOffscreenBuild: async () => {
      const staged = await stageMseCaptureInTab({ tabId, frameId, mseId, stageId: requestId });
      if (!staged.ok) {
        // A bridge timeout or failure can leave the capture staged in offscreen.
        await dropStagedMseCapture(requestId);
        return staged;
      }
      const buildState = activeBuilds.get(requestId);
      if (buildState && buildState.cancelled) {
        await dropStagedMseCapture(requestId);
        return { ok: false, error: 'DOWNLOAD_CANCELLED' };
      }
      return offscreenTransport.send({
        target: OFFSCREEN_MESSAGE_TARGET,
        type: MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED,
        requestId,
        targetUrl: payload.url,
        mseSourceRequestId: requestId,
        mseSourceTabId: tabId,
        codecMime,
        presetId,
        fitMode,
        startSec: Number.isFinite(Number(payload.startSec)) ? Number(payload.startSec) : undefined,
        durationSec: Number.isFinite(Number(payload.durationSec)) ? Number(payload.durationSec) : undefined
      });
    }
  });
}

/**
 * Converts a media URL into GIF, WhatsApp animated WebP sticker, or Signal APNG sticker and downloads it.
 * Delegates to the local ffmpeg companion when explicitly requested, otherwise runs in offscreen canvas/encoders.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function handleExportAnimatedMedia(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.url !== 'string' || !payload.url.trim()) {
    throw new Error('INVALID_URL');
  }
  const presetId = typeof payload.presetId === 'string' && Object.hasOwn(ANIMATED_PRESET_SPECS, payload.presetId)
    ? payload.presetId
    : ANIMATED_EXPORT_PRESETS.GIF;
  const fitMode = payload.fitMode === ANIMATED_FIT_MODES.COVER
    ? ANIMATED_FIT_MODES.COVER
    : ANIMATED_FIT_MODES.CONTAIN;
  const spec = ANIMATED_PRESET_SPECS[presetId];

  // MSE captures live in the page: they never go through the companion or an HTTP fetch.
  if (payload.isMse === true || isMseUrl(payload.url)) {
    return startMseAnimatedExport(payload, { presetId, fitMode, spec });
  }

  let shouldUseCompanion = Boolean(payload.useCompanion);
  if (!shouldUseCompanion && payload.autoCompanion && isHttpUrl(payload.url)) {
    const companionStatus = await checkCompanionStatus().catch(() => ({ available: false, ffmpegAvailable: false }));
    // An outdated host is skipped here so the export falls back to in-browser encoding instead of failing.
    shouldUseCompanion = Boolean(
      companionStatus && companionStatus.available && companionStatus.ffmpegAvailable && !companionStatus.outdated
    );
  }

  if (shouldUseCompanion && isHttpUrl(payload.url)) {
    return downloadWithCompanion({
      url: payload.url,
      referer: typeof payload.referer === 'string' ? payload.referer : '',
      filename: typeof payload.filename === 'string' ? payload.filename : '',
      animatedPreset: presetId,
      fitMode,
      startSec: Number.isFinite(Number(payload.startSec)) ? Number(payload.startSec) : undefined,
      durationSec: Number.isFinite(Number(payload.durationSec)) ? Number(payload.durationSec) : undefined
    });
  }

  const requestId = resolveAnimatedRequestId(payload);
  const rawStem = resolveDownloadStem(payload.filename || DEFAULT_FILENAMES.BASE, payload.url, spec.ext);
  return executeOffscreenBlobDownload({
    privateOrigin: payload.privateOrigin === true,
    requestId,
    targetUrl: payload.url,
    rawStem,
    fallbackExt: spec.ext,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId: typeof payload.tabId === 'number' ? payload.tabId : -1,
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    downloadCategory: DOWNLOAD_CATEGORIES.ANIMATED,
    buildOffscreenMessage: () => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED,
      requestId,
      targetUrl: payload.url,
      mimeType: typeof payload.mimeType === 'string' ? payload.mimeType : '',
      isStream: Boolean(payload.isStream),
      presetId,
      fitMode,
      startSec: Number.isFinite(Number(payload.startSec)) ? Number(payload.startSec) : undefined,
      durationSec: Number.isFinite(Number(payload.durationSec)) ? Number(payload.durationSec) : undefined
    })
  });
}

/**
 * Converts one MSE item of a pack in offscreen ahead of the pack build: stages the capture from its
 * tab under the item's sub id, then converts it with `packPrepare` so offscreen keeps the result for
 * the pack build. An item that cannot be prepared is skipped; the pack build counts it failed.
 * @param {object} item normalized MSE pack item
 * @param {{ packId: string, index: number, presetId: string, fitMode: string, buildState: object | undefined }} context
 *   index is the position of the item in the capped pack items
 * @returns {Promise<boolean>} false when the pack was cancelled, true otherwise
 */
async function prepareStickerPackMseItem(item, { packId, index, presetId, fitMode, buildState }) {
  const isCancelled = () => Boolean(buildState && buildState.cancelled);
  // The mseId must be one this tab really captured; the stored pack item alone is not trusted.
  const tabRecords = await getTabMseMedia(item.tabId).catch(() => []);
  // The same mseId can exist in two frames: prefer the record of the item's frame, and accept another
  // frame's record only when it is the only one with that id.
  const sameIdRecords = tabRecords.filter((entry) => entry && entry.mseId === item.mseId);
  const record = sameIdRecords.find((entry) => (entry.frameId ?? 0) === item.frameId)
    || (sameIdRecords.length === 1 ? sameIdRecords[0] : undefined);
  if (!record) {
    return true;
  }
  // The capture record is the authority; the stored item only fills what the record lacks.
  const pickString = (recordValue, itemValue) => {
    if (typeof recordValue === 'string') {
      return recordValue;
    }
    return typeof itemValue === 'string' ? itemValue : '';
  };
  const source = {
    mediaType: typeof record.type === 'string' && record.type ? record.type : item.type,
    videoMime: pickString(record.videoMime, item.videoMime),
    audioMime: pickString(record.audioMime, item.audioMime),
    mimeType: pickString(record.mimeType, item.mimeType),
    frameId: Number.isInteger(record.frameId) && record.frameId >= 0 ? record.frameId : item.frameId
  };
  if (isAudioOnlyMseItem(source)) {
    return true;
  }
  if (isCancelled()) {
    return false;
  }
  const subId = buildStickerPackMseSubId(packId, index);
  if (buildState) {
    buildState.activeSubId = subId;
  }
  try {
    const staged = await stageMseCaptureInTab({
      tabId: item.tabId,
      frameId: source.frameId,
      mseId: item.mseId,
      stageId: subId
    });
    if (isCancelled()) {
      await dropStagedMseCapture(subId);
      return false;
    }
    if (!staged.ok) {
      // A bridge timeout or failure can leave the capture staged in offscreen.
      await dropStagedMseCapture(subId);
      return true;
    }
    await offscreenTransport.send({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED,
      requestId: subId,
      targetUrl: item.url,
      mseSourceRequestId: subId,
      mseSourceTabId: item.tabId,
      codecMime: source.videoMime,
      presetId,
      fitMode,
      startSec: Number.isFinite(Number(item.startSec)) ? Number(item.startSec) : undefined,
      durationSec: Number.isFinite(Number(item.durationSec)) ? Number(item.durationSec) : undefined,
      packPrepare: { packRequestId: packId, index }
    }).catch(() => null);
    // A failed convert only skips this item; offscreen keeps nothing for it.
    return !isCancelled();
  } finally {
    if (buildState) {
      buildState.activeSubId = '';
    }
  }
}

/**
 * Prepares every MSE item of a pack one after the other (at most one raw capture in memory), then
 * builds the pack archive. On cancel or failure before the build, the prepared results are dropped.
 * @param {{ packId: string, items: Array<object>, presetId: string, fitMode: string, buildPackMessage: () => object }} params
 * @returns {Promise<object>} the pack build response
 */
async function runStickerPackWithMseItems({ packId, items, presetId, fitMode, buildPackMessage }) {
  const buildState = activeBuilds.get(packId);
  const isCancelled = () => Boolean(buildState && buildState.cancelled);
  let prepared = false;
  try {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (!item.isMse) {
        continue;
      }
      if (isCancelled()) {
        break;
      }
      const keepGoing = await prepareStickerPackMseItem(item, { packId, index, presetId, fitMode, buildState });
      if (!keepGoing) {
        break;
      }
    }
    prepared = !isCancelled();
  } finally {
    if (!prepared) {
      // Cancelled or failed before the build: offscreen must not keep this pack's prepared results.
      await dropStagedMseCapture(packId);
    }
  }
  if (!prepared) {
    return { ok: false, error: 'DOWNLOAD_CANCELLED' };
  }
  return offscreenTransport.send(buildPackMessage());
}

/**
 * Converts collected sticker pack items into a unified preset ZIP or .wastickers archive.
 * Items are normalized again (payload or storage) and capped like the offscreen build does, so an
 * MSE item index means the same on both sides.
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function handleExportStickerPack(payload) {
  const providedItems = payload && Array.isArray(payload.items) ? payload.items : null;
  const rawItems = providedItems && providedItems.length > 0 ? providedItems : await loadStickerPack();
  const presetId = payload && typeof payload.presetId === 'string' && Object.hasOwn(ANIMATED_PRESET_SPECS, payload.presetId)
    ? payload.presetId
    : ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER;
  const items = rawItems
    .map((raw) => normalizeStickerPackItem(raw))
    .filter(Boolean)
    .slice(0, resolveStickerPackItemCap(presetId));
  if (items.length === 0) {
    throw new Error('EMPTY_PLAYLIST');
  }
  const fitMode = payload && payload.fitMode === ANIMATED_FIT_MODES.COVER
    ? ANIMATED_FIT_MODES.COVER
    : ANIMATED_FIT_MODES.CONTAIN;
  const exportWastickers = presetId === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER
    && Boolean(payload && payload.exportWastickers);
  const packName = (payload && typeof payload.packName === 'string' && payload.packName.trim())
    ? payload.packName.trim()
    : `${DEFAULT_FILENAMES.STICKER_PACK_BASE}_${presetId}`;
  const packAuthor = (payload && typeof payload.packAuthor === 'string' && payload.packAuthor.trim())
    ? payload.packAuthor.trim()
    : DEFAULT_FILENAMES.WASTICKERS_DEFAULT_AUTHOR;
  const requestId = payload && typeof payload.requestId === 'string' && payload.requestId
    ? payload.requestId
    : generateRequestId(REQUEST_ID_PREFIXES.PACK);
  const firstHttpItem = items.find((item) => item && isHttpUrl(item.url));
  const targetUrl = (firstHttpItem && firstHttpItem.url) || 'pack://stickers';
  const rawStem = resolveDownloadStem(packName, targetUrl);
  const buildPackMessage = () => ({
    target: OFFSCREEN_MESSAGE_TARGET,
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK,
    requestId,
    items,
    presetId,
    fitMode,
    exportWastickers,
    packName,
    packAuthor
  });
  const hasMseItems = items.some((item) => item.isMse === true);
  return executeOffscreenBlobDownload({
    privateOrigin: payload.privateOrigin === true,
    requestId,
    targetUrl,
    isArchive: true,
    rawStem,
    fallbackExt: exportWastickers ? DEFAULT_FILENAMES.WASTICKERS_EXT : DEFAULT_FILENAMES.ZIP_EXT,
    saveAs: Boolean(payload && payload.saveAs),
    allowFolders: Boolean(payload && payload.allowFolders),
    tabId: payload && typeof payload.tabId === 'number' ? payload.tabId : -1,
    referer: (payload && typeof payload.referer === 'string' && payload.referer)
      || (firstHttpItem && firstHttpItem.referer)
      || '',
    downloadCategory: DOWNLOAD_CATEGORIES.ANIMATED,
    buildOffscreenMessage: buildPackMessage,
    runOffscreenBuild: hasMseItems
      ? () => runStickerPackWithMseItems({ packId: requestId, items, presetId, fitMode, buildPackMessage })
      : undefined
  });
}

function broadcastStickerPackUpdated(items) {
  chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.STICKER_PACK_UPDATED,
    items
  }).catch(() => {
    // Popup may be closed
  });
}

/**
 * Resolves the download category of one ZIP batch item (converted images count as images).
 * @param {object} item
 * @returns {string}
 */
function resolveZipItemCategory(item) {
  if (!item || typeof item !== 'object') {
    return '';
  }
  if (item.convertTo) {
    return DOWNLOAD_CATEGORIES.IMAGE;
  }
  return resolveDownloadCategory({
    ext: typeof item.ext === 'string' ? item.ext : '',
    mediaType: typeof item.type === 'string' ? item.type : ''
  });
}

/**
 * Packages multiple selected items into a single offscreen ZIP archive and downloads it.
 * @param {object} payload
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function handleExportBatchZip(payload) {
  const items = payload && Array.isArray(payload.items) ? payload.items : [];
  if (items.length === 0) {
    throw new Error('EMPTY_PLAYLIST');
  }
  const requestId = typeof payload.requestId === 'string' && payload.requestId
    ? payload.requestId
    : generateRequestId(REQUEST_ID_PREFIXES.ZIP);
  const firstHttpItem = items.find((item) => item && isHttpUrl(item.url));
  const targetUrl = (firstHttpItem && firstHttpItem.url) || (typeof payload.referer === 'string' ? payload.referer : '') || 'zip://archive';
  const rawStem = resolveDownloadStem(payload.filename || DEFAULT_FILENAMES.BASE, targetUrl, DEFAULT_FILENAMES.ZIP_EXT);
  const archiveCategory = resolveArchiveCategory(items.map(resolveZipItemCategory));
  return executeOffscreenBlobDownload({
    privateOrigin: payload.privateOrigin === true,
    requestId,
    targetUrl,
    isArchive: true,
    rawStem,
    fallbackExt: DEFAULT_FILENAMES.ZIP_EXT,
    downloadCategory: archiveCategory,
    saveAs: Boolean(payload.saveAs),
    allowFolders: Boolean(payload.allowFolders),
    tabId: typeof payload.tabId === 'number' ? payload.tabId : -1,
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    buildOffscreenMessage: (settings) => ({
      target: OFFSCREEN_MESSAGE_TARGET,
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_ZIP_BLOB,
      requestId,
      items,
      concurrency: settings.hlsFetchConcurrency,
      jpgQualityPercent: settings.jpgQualityPercent,
      maxImageResizePx: settings.maxImageResizePx,
      renameMode: payload.renameMode === ZIP_RENAME_MODES.SEQUENTIAL
        ? ZIP_RENAME_MODES.SEQUENTIAL
        : ZIP_RENAME_MODES.ORIGINAL
    })
  });
}

/**
 * Persists a large-stream descriptor in session storage and opens the direct disk saver tab.
 * @param {object} payload
 * @returns {Promise<{ jobId: string, tabId: number }>}
 */
async function handleOpenStreamSaver(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('INVALID_URL');
  }
  const targetUrl = typeof payload.playlistUrl === 'string' && payload.playlistUrl
    ? payload.playlistUrl
    : (typeof payload.url === 'string' ? payload.url : '');
  if (!isHttpUrl(targetUrl)) {
    throw new Error('INVALID_URL');
  }
  const settings = await loadSettings();
  const jobId = generateRequestId(REQUEST_ID_PREFIXES.SAVER_JOB);
  const rawStem = resolveSuggestedFilenameStem(payload.filename, targetUrl);
  const jobRecord = {
    jobId,
    url: typeof payload.url === 'string' ? payload.url : targetUrl,
    playlistUrl: targetUrl,
    audioUrl: typeof payload.audioUrl === 'string' ? payload.audioUrl : '',
    isStream: Boolean(payload.isStream),
    referer: typeof payload.referer === 'string' ? payload.referer : '',
    suggestedFilename: sanitizeFilename(
      getTemplateLeafName(rawStem, settings.filenameTemplate),
      DEFAULT_FILENAMES.HLS_FMP4_EXT
    ),
    qualityPreference: settings.defaultQuality,
    concurrency: settings.hlsFetchConcurrency,
    pickerOptions: getStreamSaverPickerOptions(settings)
  };
  await chrome.storage.session.set({
    [`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}${jobId}`]: jobRecord
  });
  const saverUrl = chrome.runtime.getURL(`${STREAM_SAVER_PATH}?jobId=${encodeURIComponent(jobId)}`);
  const createdTab = await chrome.tabs.create({ url: saverUrl });
  const saverTabId = createdTab && typeof createdTab.id === 'number' ? createdTab.id : -1;
  const refererRuleId = jobRecord.referer && saverTabId >= 0
    ? await addTemporaryRefererRule(targetUrl, jobRecord.referer, {
        extensionInitiatorOnly: true,
        tabIds: [saverTabId]
      }).catch(() => null)
    : null;
  if (saverTabId >= 0) {
    let tabStillOpen = true;
    if (chrome.tabs && typeof chrome.tabs.get === 'function') {
      tabStillOpen = await chrome.tabs.get(saverTabId).then(() => true, () => false);
    }
    if (tabStillOpen) {
      await attachSaverTabDnrRule(saverTabId, refererRuleId, jobId);
    } else {
      await removeTemporaryRefererRule(refererRuleId);
      await chrome.storage.session.remove(`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}${jobId}`).catch(() => {});
    }
  }
  return { jobId, tabId: saverTabId };
}

/**
 * Dispatches a validated download payload to the appropriate pipeline.
 * @param {object} payload
 * @param {string} rawStem
 * @param {string} requestId
 * @param {boolean} mseTarget
 * @param {boolean | null} privateOrigin null when the tab can no longer be read.
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function dispatchDownloadMedia(payload, rawStem, requestId, mseTarget, privateOrigin) {
  if (mseTarget) {
    return startMseDownload(payload, rawStem, requestId);
  }
  const convertFormat = typeof payload.convertTo === 'string' ? payload.convertTo.toLowerCase() : '';
  if (convertFormat === IMAGE_CONVERT_FORMATS.PNG || convertFormat === IMAGE_CONVERT_FORMATS.JPG) {
    return startImageConversionDownload(payload, rawStem, requestId);
  }
  if (!payload.isStream) {
    if (payload.audioOnly) {
      return startDirectAudioWavDownload(payload, rawStem, requestId);
    }
    if (payload.audioUrl && isHttpUrl(payload.audioUrl)) {
      return startStreamDownload({ ...payload, isStream: true, progressiveMux: true }, rawStem, requestId);
    }
    if (payload.svgSymbolId) {
      return startSvgSymbolDownload(payload, rawStem, requestId);
    }
    return startDirectDownload(payload, rawStem, requestId, privateOrigin);
  }
  return startStreamDownload(payload, rawStem, requestId);
}

/**
 * Tells whether the download originates from an incognito tab. Uses the sender tab when known, else
 * looks the payload tab id up; a download tied to no tab is not private.
 * @param {{ tabId?: unknown }} payload
 * @param {{ incognito?: unknown } | undefined} senderTab
 * @returns {Promise<boolean | null>} null when the tab can no longer be read: whoever stores
 *   something must then treat it as private.
 */
async function isIncognitoOrigin(payload, senderTab) {
  // A page listed from a private window says so: its tab may be closed by now. A payload can only
  // ask for more privacy, never for less.
  if (payload && payload.privateOrigin === true) {
    return true;
  }
  if (senderTab && typeof senderTab.incognito === 'boolean') {
    return senderTab.incognito;
  }
  const tabId = payload && payload.tabId;
  if (typeof tabId !== 'number' || tabId < 0 || !chrome.tabs || typeof chrome.tabs.get !== 'function') {
    return false;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    return Boolean(tab && tab.incognito === true);
  } catch {
    return null;
  }
}

/**
 * Starts the background batch queue and answers as soon as it runs. The private-window flag of every
 * item is resolved now: its tab may be closed by the time the queue reaches it.
 * @param {unknown} items DOWNLOAD_MEDIA payloads.
 * @returns {Promise<object>}
 */
async function startBatchQueue(items) {
  if (!Array.isArray(items)) {
    return { ok: false, error: 'INVALID_URL' };
  }
  const resolved = await Promise.all(
    items.filter(Boolean).slice(0, LIMITS.MAX_BATCH_QUEUE_ITEMS).map(async (item) => ({
      ...item,
      privateOrigin: await isIncognitoOrigin(item)
    }))
  );
  // Checked with no await before start(), so a second request cannot slip in between.
  if (backgroundBatchQueue.getSnapshot().running) {
    return { ok: false, error: 'BATCH_ALREADY_RUNNING' };
  }
  backgroundBatchQueue.start(resolved).catch(() => {});
  return { ok: true, ...backgroundBatchQueue.getSnapshot() };
}

/**
 * Tells whether an address names a video file, as opposed to a playlist or a manifest.
 * @param {string} url
 * @returns {boolean}
 */
function isDirectVideoFile(url) {
  const classified = classifyMedia(url);
  return Boolean(classified && classified.type === MEDIA_TYPES.VIDEO && !classified.isStream);
}

/**
 * History entries written by earlier versions mark a video file with a separate audio track as a stream,
 * and a retry replays that flag: the file would then be parsed as a playlist.
 * @param {object} payload
 * @returns {object} The payload, marked as not being a stream when its addresses are video files.
 */
function normalizeStreamFlag(payload) {
  const mislabelled = payload.isStream && payload.audioUrl
    && isDirectVideoFile(payload.url)
    && isDirectVideoFile(payload.playlistUrl || payload.url);
  return mislabelled ? { ...payload, isStream: false } : payload;
}

/**
 * Starts a download either directly, via image conversion, via MSE export, or via HLS/DASH offscreen assembly.
 * @param {{ url: string, playlistUrl?: string, isStream?: boolean, isMse?: boolean, convertTo?: string, filename?: string, saveAs?: boolean, requestId?: string }} payload
 * @returns {Promise<{ downloadId: number, requestId: string }>}
 */
async function handleDownloadMedia(rawPayload, senderTab) {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error('INVALID_URL');
  }
  const payload = normalizeStreamFlag(rawPayload);
  const mseTarget = Boolean(payload.isMse || isMseUrl(payload.url));
  if (!mseTarget && !isDownloadableMediaUrl(payload.url)) {
    throw new Error('INVALID_URL');
  }

  const rawStem = resolveSuggestedFilenameStem(payload.filename, payload.url);
  const requestId = typeof payload.requestId === 'string' && payload.requestId
    ? payload.requestId
    : generateRequestId(REQUEST_ID_PREFIXES.DOWNLOAD);
  const historyBase = {
    url: payload.url,
    playlistUrl: payload.playlistUrl || payload.url,
    audioUrl: payload.audioUrl || '',
    referer: payload.referer || '',
    filename: payload.filename || `${rawStem}.${payload.ext || DEFAULT_FILENAMES.FALLBACK_EXT}`,
    isStream: Boolean(payload.isStream),
    isMse: mseTarget,
    audioOnly: Boolean(payload.audioOnly),
    qualityPreference: typeof payload.qualityPreference === 'string' ? payload.qualityPreference : '',
    mediaType: typeof payload.mediaType === 'string' ? payload.mediaType : '',
    downloadCategory: VALID_DOWNLOAD_CATEGORIES.has(payload.downloadCategory) ? payload.downloadCategory : '',
    convertTo: typeof payload.convertTo === 'string' ? payload.convertTo : '',
    rasterSizePx: Number.isFinite(payload.rasterSizePx) ? payload.rasterSizePx : 0,
    svgSymbolId: typeof payload.svgSymbolId === 'string' ? payload.svgSymbolId : ''
  };

  const originFlag = await isIncognitoOrigin(payload, senderTab);
  // Only a known private origin downloads privately and stays out of the history.
  const incognito = originFlag === true;
  // An unreadable tab may have been private: no address or name of it goes to session storage.
  const unreadable = originFlag === null;
  const originTabId = typeof payload.tabId === 'number' ? payload.tabId : (senderTab?.id ?? -1);

  let result;
  callerFollowedRequests.set(requestId, {
    privateOrigin: incognito || unreadable,
    failure: { url: payload.url, name: historyBase.filename }
  });
  try {
    result = await dispatchDownloadMedia(payload, rawStem, requestId, mseTarget, originFlag);
  } catch (err) {
    const error = err && err.message ? err.message : 'DOWNLOAD_FAILED';
    if (!incognito && error !== 'DOWNLOAD_CANCELLED') {
      await recordDownloadHistory({
        ...historyBase,
        ok: false,
        state: DOWNLOAD_STATES.INTERRUPTED,
        error
      });
    }
    // A failed build has already recorded it, before telling anyone.
    if (!(err && err.failureRecorded)) {
      await recordTabFailure(
        originTabId,
        { requestId, url: payload.url, name: historyBase.filename, error },
        incognito || unreadable
      );
    }
    throw err;
  } finally {
    callerFollowedRequests.delete(requestId);
  }

  const { retry = null, ...response } = result;
  const downloadId = typeof response.downloadId === 'number' ? response.downloadId : null;
  const historyId = incognito ? '' : await recordDownloadHistory({
    ...historyBase,
    ok: true,
    state: downloadId === null ? DOWNLOAD_STATES.UNKNOWN : DOWNLOAD_STATES.IN_PROGRESS,
    downloadId
  });
  if (downloadId !== null) {
    await downloadTracker.follow(downloadId, {
      requestId: response.requestId,
      tabId: originTabId,
      historyId,
      incognito,
      retry: unreadable ? null : retry,
      // An inline data: address can weigh megabytes, in a session quota the whole extension shares.
      url: unreadable ? '' : boundCapturedSecondaryUrl(payload.url),
      name: unreadable ? '' : boundCapturedText(historyBase.filename)
    });
  }
  return response;
}

/**
 * Brings the history entries still marked in progress up to date before they are listed.
 * @returns {Promise<Array<object>>}
 */
async function listDownloadHistory() {
  const pending = (await getDownloadHistory()).filter((entry) => entry.state === DOWNLOAD_STATES.IN_PROGRESS);
  for (const entry of pending) {
    // One unreadable item must not hide the whole history.
    await downloadTracker.reconcileEntry(entry).catch(() => {});
  }
  return getDownloadHistory();
}

/**
 * Reveals the file of a history entry in the system file manager. The entry, not a bare download id,
 * names it: an id alone may belong to another download by now.
 * @param {unknown} historyId
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function showDownloadedFile(historyId) {
  const entry = (await getDownloadHistory()).find((candidate) => candidate.id === historyId);
  const item = entry ? await findHistoryDownload(chrome.downloads, entry) : null;
  if (item && item.exists !== false) {
    await chrome.downloads.show(entry.downloadId);
    return { ok: true };
  }
  return { ok: false, error: DOWNLOAD_FILE_MISSING_ERROR };
}

/**
 * Applies an offscreen DOWNLOAD_PROGRESS message to its active build and forwards it to the tab overlay.
 * Shared by the runtime onMessage listener and the in-process (Firefox) local sink.
 * @param {{ requestId?: string, done?: number, total?: number, isLiveRecord?: boolean, isTabCapture?: boolean, bytes?: number }} message
 * @returns {void}
 */
function handleDownloadProgressMessage(message) {
  if (!message || !message.requestId) {
    return;
  }
  const buildState = activeBuilds.get(message.requestId);
  if (buildState) {
    const wasLive = Boolean(buildState.isLiveRecord);
    buildState.done = message.done || 0;
    buildState.total = message.total || 0;
    buildState.isLiveRecord = Boolean(message.isLiveRecord);
    buildState.isTabCapture = Boolean(buildState.isTabCapture || message.isTabCapture);
    buildState.bytes = Number.isFinite(message.bytes) ? message.bytes : 0;
    if (buildState.tabId >= 0 && buildState.isLiveRecord && !wasLive) {
      refreshTabBadge(buildState.tabId).catch(() => {});
    }
    if (buildState.tabId >= 0 && chrome.tabs && typeof chrome.tabs.sendMessage === 'function') {
      chrome.tabs.sendMessage(buildState.tabId, {
        type: MESSAGE_TYPES.DOWNLOAD_PROGRESS,
        requestId: message.requestId,
        done: buildState.done,
        total: buildState.total,
        isLiveRecord: buildState.isLiveRecord,
        isTabCapture: Boolean(buildState.isTabCapture),
        bytes: buildState.bytes
      }).catch(() => {});
    }
  }
}

const CONTENT_SCRIPT_ALLOWED_MESSAGES = new Set([
  MESSAGE_TYPES.MSE_STREAM_UPDATED,
  MESSAGE_TYPES.MSE_STREAMS_REMOVED,
  MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
  MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
  MESSAGE_TYPES.CANCEL_DOWNLOAD
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === OFFSCREEN_MESSAGE_TARGET) {
    return false;
  }

  const fromExtension = isExtensionSender(sender);
  if (!fromExtension && !CONTENT_SCRIPT_ALLOWED_MESSAGES.has(message.type)) {
    sendResponse({ ok: false, error: 'FORBIDDEN_SENDER' });
    return false;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE) {
    handleExtendRefererScope(message, sender).then(sendResponse);
    return true;
  }

  if (message.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && message.requestId) {
    handleDownloadProgressMessage(message);
    return false;
  }

  if (message.type === MESSAGE_TYPES.GET_ACTIVE_BUILDS) {
    const builds = Array.from(activeBuilds.entries()).map(([requestId, build]) => ({
      requestId,
      url: build.url,
      tabId: build.tabId,
      done: build.done,
      total: build.total,
      isLiveRecord: Boolean(build.isLiveRecord),
      isTabCapture: Boolean(build.isTabCapture),
      bytes: Number.isFinite(build.bytes) ? build.bytes : 0
    }));
    if (builds.length > 0) {
      sendResponse({ ok: true, builds });
      return false;
    }
    offscreenTransport.isAlive()
      .then(async (isAlive) => {
        if (!isAlive) {
          sendResponse({ ok: true, builds: [] });
          return;
        }
        const offscreenState = await queryOffscreenActiveBuilds();
        sendResponse({
          ok: true,
          builds: offscreenState && Array.isArray(offscreenState.builds) ? offscreenState.builds : []
        });
      })
      .catch(() => sendResponse({ ok: true, builds: [] }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
    collectMediaForTab(message.tabId, message.tabUrl)
      .then(async (data) => sendResponse({
        ok: true,
        // Sent back with every download started from this list: the tab may be closed by then.
        privateOrigin: (await isIncognitoOrigin({ tabId: message.tabId })) === true,
        ...data
      }))
      .catch(async (err) => {
        // A tab now on a page that cannot be scanned still has what failed on it.
        const recentFailures = err.message === 'RESTRICTED_PAGE' ? await listTabFailures(message.tabId) : [];
        sendResponse({ ok: false, error: err.message, ...(recentFailures.length > 0 ? { recentFailures } : {}) });
      });
    return true;
  }

  if (message.type === MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB) {
    if (typeof message.tabId !== 'number' || message.tabId < 0) {
      sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
      return false;
    }
    clearTabMedia(message.tabId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // Extension pages only: the sender gate above refuses content scripts.
  if (message.type === MESSAGE_TYPES.FAILURES_SEEN) {
    if (typeof message.tabId !== 'number' || message.tabId < 0) {
      sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
      return false;
    }
    forgetShownFailures(message.tabId, message.requestIds)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.INSPECT_HLS) {
    inspectHlsStream(message.url, typeof message.referer === 'string' ? message.referer : '')
      .then((parsed) => sendResponse({ ok: true, ...parsed }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.MSE_STREAM_UPDATED && message.stream) {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    const frameId = sender && typeof sender.frameId === 'number' ? sender.frameId : 0;
    recordMseMedia(tabId, frameId, message.stream);
    return false;
  }

  if (message.type === MESSAGE_TYPES.MSE_STREAMS_REMOVED) {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    const frameId = sender && typeof sender.frameId === 'number' ? sender.frameId : 0;
    removeMseMedia(tabId, frameId, message.mseIds);
    return false;
  }

  if (message.type === MESSAGE_TYPES.CHECK_COMPANION) {
    checkCompanionStatus()
      .then((status) => sendResponse({ ok: true, ...status }))
      .catch((err) => sendResponse({ ok: false, available: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION) {
    downloadWithCompanion(message.payload)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
    handleDownloadMedia(message.payload, sender && sender.tab)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.EXPORT_BATCH_ZIP) {
    handleExportBatchZip(message.payload)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA) {
    handleExportAnimatedMedia(message.payload)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.EXPORT_STICKER_PACK) {
    handleExportStickerPack(message.payload)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.GET_STICKER_PACK) {
    loadStickerPack()
      .then((items) => sendResponse({ ok: true, items }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.ADD_TO_STICKER_PACK) {
    addToStickerPack(message.item || message.payload)
      .then(({ items, added }) => {
        broadcastStickerPackUpdated(items);
        sendResponse({ ok: true, items, added });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.UPDATE_STICKER_PACK_ITEM) {
    updateStickerPackItem(message.url, message.patch || {})
      .then((items) => {
        broadcastStickerPackUpdated(items);
        sendResponse({ ok: true, items });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.REMOVE_FROM_STICKER_PACK) {
    removeFromStickerPack(message.url)
      .then((items) => {
        broadcastStickerPackUpdated(items);
        sendResponse({ ok: true, items });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.CLEAR_STICKER_PACK) {
    clearStickerPack()
      .then((items) => {
        broadcastStickerPackUpdated(items);
        sendResponse({ ok: true, items });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OPEN_STREAM_SAVER) {
    handleOpenStreamSaver(message.payload)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE) {
    handleDownloadHlsSubtitle(message.payload)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.CANCEL_COMPANION_DOWNLOAD) {
    cancelCompanionDownload(message.url);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MESSAGE_TYPES.CANCEL_DOWNLOAD) {
    if (!fromExtension) {
      const senderTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : -1;
      const ownedBuild = typeof message.requestId === 'string' ? activeBuilds.get(message.requestId) : null;
      if (!ownedBuild || ownedBuild.tabId !== senderTabId) {
        sendResponse({ ok: false, error: 'FORBIDDEN_SENDER' });
        return false;
      }
    }
    cancelDownloadBuild(message.requestId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.STOP_LIVE_RECORD) {
    stopLiveRecording(message.requestId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.START_TAB_CAPTURE) {
    handleStartTabCapture(message.payload || {})
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.STOP_TAB_CAPTURE) {
    stopLiveRecording(message.requestId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
    listDownloadHistory()
      .then((history) => sendResponse({ ok: true, history }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // Extension pages only: the sender gate above refuses content scripts.
  if (message.type === MESSAGE_TYPES.SHOW_DOWNLOAD) {
    showDownloadedFile(message.historyId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY) {
    clearDownloadHistory()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.START_BATCH_QUEUE) {
    startBatchQueue(message.items)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.CANCEL_BATCH_QUEUE) {
    backgroundBatchQueue.cancel()
      .then((snapshot) => sendResponse({ ok: true, ...snapshot }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.GET_BATCH_QUEUE_STATE) {
    sendResponse({ ok: true, ...backgroundBatchQueue.getSnapshot() });
    return false;
  }

  if (message.type === MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO) {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId < 0) {
      sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
      return false;
    }
    const pageUrl = sender && sender.tab && sender.tab.url ? sender.tab.url : '';
    handleTweetVideoDownload(tabId, message.payload || {}, pageUrl, sender.tab)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO) {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId < 0) {
      sendResponse({ ok: false, error: 'NO_ACTIVE_TAB' });
      return false;
    }
    const pageUrl = sender && sender.tab && sender.tab.url ? sender.tab.url : '';
    handleSiteVideoDownload(tabId, message.payload || {}, pageUrl, sender.tab)
      .then((res) => sendResponse({ ok: true, ...res }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  return false;
});
