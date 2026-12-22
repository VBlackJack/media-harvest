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
  AUDIO_EXTENSIONS,
  COMPANION_AUDIO_FORMATS,
  COMPANION_DEFAULT_AUDIO_FORMAT,
  COOKIE_BROWSERS,
  DEFAULT_FILENAMES,
  IMAGE_EXTENSIONS,
  MESSAGE_TYPES,
  NATIVE_HOST,
  QUALITY_PREFERENCES,
  STREAM_EXTENSIONS,
  SUBTITLE_EXTENSIONS,
  VIDEO_EXTENSIONS
} from '../config/constants.js';
import { isHttpUrl, sanitizeFilename } from '../shared/media_classifier.js';
import { getTemplateLeafName, loadSettings } from '../shared/settings.js';

const activeCompanionPorts = new Map();
const ALLOWED_QUALITIES = new Set(Object.values(QUALITY_PREFERENCES));
const ALLOWED_AUDIO_FORMATS = new Set(COMPANION_AUDIO_FORMATS);
const ALLOWED_ANIMATED_PRESETS = new Set(Object.values(ANIMATED_EXPORT_PRESETS));
const ALLOWED_FIT_MODES = new Set(Object.values(ANIMATED_FIT_MODES));
let companionSeq = 0;

const FIREFOX_USER_AGENT_PATTERN = /Firefox\//i;
const EDGE_USER_AGENT_PATTERN = /Edg\//i;

const HOST_VERSION_PATTERN = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/i;
const HOST_VERSION_PARTS = 3;

// Browser lastError texts meaning the native host is not registered, not reachable or not allowed:
// Chrome "Specified native messaging host not found." / "Access to the specified native messaging host is forbidden.",
// Firefox "No such native application <name>".
const NATIVE_HOST_MISSING_PATTERNS = [
  /native messaging host.*not found/i,
  /native messaging host.*forbidden/i,
  /no such native application/i,
  /native application.*not (?:found|installed)/i
];

const MEDIA_EXTENSION_SET = new Set([
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  ...IMAGE_EXTENSIONS,
  ...SUBTITLE_EXTENSIONS,
  ...STREAM_EXTENSIONS
]);

let cachedStatus = null;
let cachedStatusAt = 0;

/**
 * Maps a browser native-messaging connection failure to the COMPANION_UNAVAILABLE code; other messages pass through.
 * @param {unknown} message
 * @param {string} fallback Code used when the message is empty.
 * @returns {string}
 */
export function normalizeNativeHostError(message, fallback) {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) {
    return fallback;
  }
  return NATIVE_HOST_MISSING_PATTERNS.some((pattern) => pattern.test(text)) ? 'COMPANION_UNAVAILABLE' : text;
}

/**
 * Removes a trailing known media extension (or the given target extension) from a filename; other dot-suffixes
 * such as the ".com_clip" of "example.com_clip" or the ".2" of "v1.2" are kept.
 * @param {string} name
 * @param {string} [knownExt=''] Extra extension (without dot) to strip when present.
 * @returns {string}
 */
export function stripKnownMediaExtension(name, knownExt = '') {
  const match = /\.([^./\\]+)$/.exec(name);
  if (!match) {
    return name;
  }
  const suffix = match[1].toLowerCase();
  const target = typeof knownExt === 'string' ? knownExt.replace(/^\./, '').toLowerCase() : '';
  return MEDIA_EXTENSION_SET.has(suffix) || (target && suffix === target)
    ? name.slice(0, match.index)
    : name;
}

/**
 * Parses a host version string such as "1.3.0", "v1.3" or "1.3.0-dev" into numeric parts.
 * Pre-release and build suffixes are ignored; missing minor or patch parts count as 0.
 * @param {unknown} version
 * @returns {number[] | null} [major, minor, patch], or null when missing or invalid
 */
export function parseHostVersion(version) {
  if (typeof version !== 'string') {
    return null;
  }
  const match = HOST_VERSION_PATTERN.exec(version.trim());
  if (!match) {
    return null;
  }
  return Array.from({ length: HOST_VERSION_PARTS }, (_, i) => Number(match[i + 1] || 0));
}

/**
 * Compares two host versions numerically (1.10.0 is greater than 1.9.0).
 * @param {unknown} left
 * @param {unknown} right
 * @returns {number} Negative, zero or positive; NaN when either version is missing or invalid
 */
export function compareHostVersions(left, right) {
  const a = parseHostVersion(left);
  const b = parseHostVersion(right);
  if (!a || !b) {
    return Number.NaN;
  }
  for (let i = 0; i < HOST_VERSION_PARTS; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return 0;
}

/**
 * Reports whether a host version is below a required version. A missing or invalid version counts as below.
 * @param {unknown} hostVersion
 * @param {string} requiredVersion
 * @returns {boolean}
 */
export function isHostVersionBelow(hostVersion, requiredVersion) {
  const diff = compareHostVersions(hostVersion, requiredVersion);
  return Number.isNaN(diff) || diff < 0;
}

/**
 * Builds the status payload for a host that answered the ping.
 * @param {object | null | undefined} res
 * @returns {object}
 */
function buildAnsweredStatus(res) {
  const hostVersion = res && typeof res.hostVersion === 'string' ? res.hostVersion : '';
  const outdated = isHostVersionBelow(hostVersion, NATIVE_HOST.MIN_HOST_VERSION);
  return {
    available: Boolean(res && res.ok),
    ytDlpVersion: (res && res.ytDlpVersion) || '',
    ffmpegAvailable: Boolean(res && res.ffmpegAvailable),
    error: (res && res.error) || '',
    hostVersion,
    minHostVersion: NATIVE_HOST.MIN_HOST_VERSION,
    recommendedHostVersion: NATIVE_HOST.RECOMMENDED_HOST_VERSION,
    outdated,
    updateRecommended: !outdated && isHostVersionBelow(hostVersion, NATIVE_HOST.RECOMMENDED_HOST_VERSION)
  };
}

/**
 * Builds the status payload for a host that did not answer (not installed, blocked or API missing).
 * The version is unknown, so the host is not reported as outdated.
 * @param {string} error
 * @returns {object}
 */
function buildUnansweredStatus(error) {
  return {
    available: false,
    ytDlpVersion: '',
    ffmpegAvailable: false,
    error,
    hostVersion: '',
    minHostVersion: NATIVE_HOST.MIN_HOST_VERSION,
    recommendedHostVersion: NATIVE_HOST.RECOMMENDED_HOST_VERSION,
    outdated: false,
    updateRecommended: false
  };
}

/**
 * Clears the cached host status (used when the host files may have changed, and by tests).
 */
export function resetCompanionStatusCache() {
  cachedStatus = null;
  cachedStatusAt = 0;
}

/**
 * Probes the local Native Messaging companion host and reports yt-dlp/ffmpeg availability and host version.
 * `outdated` is true when the host answered with a version below NATIVE_HOST.MIN_HOST_VERSION (or none);
 * `updateRecommended` is true when it is compatible but below NATIVE_HOST.RECOMMENDED_HOST_VERSION.
 * @returns {Promise<{ available: boolean, ytDlpVersion: string, ffmpegAvailable: boolean, error: string, hostVersion: string, minHostVersion: string, recommendedHostVersion: string, outdated: boolean, updateRecommended: boolean }>}
 */
export async function checkCompanionStatus() {
  if (!chrome.runtime || typeof chrome.runtime.sendNativeMessage !== 'function') {
    return buildUnansweredStatus('UNAVAILABLE');
  }
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST.NAME, {
      action: NATIVE_HOST.ACTION_PING
    });
    const status = buildAnsweredStatus(res);
    cachedStatus = status;
    cachedStatusAt = Date.now();
    return status;
  } catch (err) {
    resetCompanionStatusCache();
    return buildUnansweredStatus(normalizeNativeHostError(err && err.message, 'COMPANION_UNAVAILABLE'));
  }
}

/**
 * Returns the host status for a download pre-check: a fresh compatible cached status, otherwise a new ping.
 * An outdated status is never served from the cache, so updating the host files takes effect immediately.
 * @returns {Promise<object>}
 */
async function getStatusForDownload() {
  const isFresh = cachedStatus && !cachedStatus.outdated
    && Date.now() - cachedStatusAt < NATIVE_HOST.STATUS_CACHE_TTL_MS;
  return isFresh ? cachedStatus : checkCompanionStatus();
}

/**
 * Requests cancellation of an active Native Messaging companion download by request key or URL.
 * @param {string} targetKeyOrUrl
 */
export function cancelCompanionDownload(targetKeyOrUrl) {
  if (typeof targetKeyOrUrl !== 'string' || !targetKeyOrUrl) {
    return;
  }
  const direct = activeCompanionPorts.get(targetKeyOrUrl);
  const targets = direct
    ? [direct]
    : [...activeCompanionPorts.values()].filter((entry) => entry && entry.url === targetKeyOrUrl);
  for (const entry of targets) {
    if (entry.port && typeof entry.port.postMessage === 'function') {
      try {
        entry.port.postMessage({ action: NATIVE_HOST.ACTION_CANCEL });
      } catch {
        // Port may already be closed
      }
    } else if (!entry.port) {
      // The host version pre-check is still running: abort before the download starts.
      entry.cancelled = true;
    }
  }
}

/**
 * Tells whether the extension runs in Firefox.
 * @returns {boolean}
 */
export function isFirefoxBrowser() {
  const userAgent = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  return typeof globalThis.browser?.runtime?.getBrowserInfo === 'function'
    || FIREFOX_USER_AGENT_PATTERN.test(userAgent);
}

/**
 * Detects which browser's cookie store the companion should read.
 * @returns {string} One of COOKIE_BROWSERS
 */
function detectCookieBrowser() {
  const userAgent = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  if (isFirefoxBrowser()) {
    return COOKIE_BROWSERS.FIREFOX;
  }
  return EDGE_USER_AGENT_PATTERN.test(userAgent) ? COOKIE_BROWSERS.EDGE : COOKIE_BROWSERS.CHROME;
}

/**
 * Delegates a URL or page URL download to the local yt-dlp/ffmpeg Native Messaging companion.
 * Uses connectNative for live progress streaming when available, with sendNativeMessage fallback.
 * @param {{ url: string, referer?: string, filename?: string, quality?: string, audioOnly?: boolean, audioFormat?: string }} payload
 * @returns {Promise<object>}
 */
export async function downloadWithCompanion(payload) {
  if (!payload || !isHttpUrl(payload.url)) {
    throw new Error('INVALID_URL');
  }
  const hasConnect = Boolean(chrome.runtime && typeof chrome.runtime.connectNative === 'function');
  const hasSend = Boolean(chrome.runtime && typeof chrome.runtime.sendNativeMessage === 'function');
  if (!hasConnect && !hasSend) {
    throw new Error('COMPANION_UNAVAILABLE');
  }

  companionSeq += 1;
  const companionKey = `cmp_${Date.now()}_${companionSeq}`;
  const pending = { url: payload.url, port: null, cancelled: false };
  activeCompanionPorts.set(companionKey, pending);
  try {
    const status = await getStatusForDownload();
    if (pending.cancelled) {
      throw new Error('DOWNLOAD_CANCELLED');
    }
    if (status.outdated) {
      throw new Error('COMPANION_OUTDATED');
    }
  } catch (err) {
    activeCompanionPorts.delete(companionKey);
    throw err;
  }

  const settings = await loadSettings().catch(() => ({}));
  const detectedCookieBrowser = detectCookieBrowser();
  const safeReferer = typeof payload.referer === 'string' && isHttpUrl(payload.referer.trim())
    ? payload.referer.trim()
    : '';
  // The host strips the last dot-suffix of the stem it receives, so the stem is always sent with a placeholder extension.
  const safeFilename = typeof payload.filename === 'string' && payload.filename.trim()
    ? sanitizeFilename(
        stripKnownMediaExtension(getTemplateLeafName(payload.filename.trim(), settings.filenameTemplate)),
        DEFAULT_FILENAMES.FALLBACK_EXT
      )
    : '';
  const rawQuality = typeof payload.quality === 'string' ? payload.quality.trim().toLowerCase() : '';
  const safeQuality = ALLOWED_QUALITIES.has(rawQuality) ? rawQuality : QUALITY_PREFERENCES.BEST;
  const rawAudioFmt = typeof payload.audioFormat === 'string' ? payload.audioFormat.trim().toLowerCase() : '';
  const safeAudioFmt = ALLOWED_AUDIO_FORMATS.has(rawAudioFmt) ? rawAudioFmt : COMPANION_DEFAULT_AUDIO_FORMAT;
  const rawPreset = typeof payload.animatedPreset === 'string' ? payload.animatedPreset.trim().toLowerCase() : '';
  const safePreset = ALLOWED_ANIMATED_PRESETS.has(rawPreset) ? rawPreset : '';
  const rawFit = typeof payload.fitMode === 'string' ? payload.fitMode.trim().toLowerCase() : '';
  const safeFit = ALLOWED_FIT_MODES.has(rawFit) ? rawFit : ANIMATED_FIT_MODES.CONTAIN;
  const parsedStart = Number(payload.startSec);
  const parsedDuration = Number(payload.durationSec);

  const requestPayload = {
    action: NATIVE_HOST.ACTION_DOWNLOAD,
    url: payload.url.trim(),
    referer: safeReferer,
    filename: safeFilename,
    quality: safeQuality,
    audioOnly: Boolean(payload.audioOnly),
    audioFormat: safeAudioFmt,
    animatedPreset: safePreset,
    fitMode: safeFit,
    startSec: Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : null,
    durationSec: Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : null,
    cookiesBrowser: settings && settings.enableCompanionCookies ? detectedCookieBrowser : ''
  };

  if (pending.cancelled) {
    activeCompanionPorts.delete(companionKey);
    throw new Error('DOWNLOAD_CANCELLED');
  }

  if (hasConnect) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let port = null;
      try {
        port = chrome.runtime.connectNative(NATIVE_HOST.NAME);
      } catch (err) {
        settled = true;
        activeCompanionPorts.delete(companionKey);
        reject(new Error(normalizeNativeHostError(err && err.message, 'COMPANION_FAILED')));
        return;
      }
      pending.port = port;

      const cleanup = () => {
        const current = activeCompanionPorts.get(companionKey);
        if (current && current.port === port) {
          activeCompanionPorts.delete(companionKey);
        }
        if (port && typeof port.disconnect === 'function') {
          try {
            port.disconnect();
          } catch {
            // Ignore disconnect error
          }
        }
      };

      port.onMessage.addListener((message) => {
        if (!message || typeof message !== 'object') {
          return;
        }
        if (message.event === NATIVE_HOST.EVENT_PROGRESS) {
          chrome.runtime.sendMessage({
            type: MESSAGE_TYPES.COMPANION_PROGRESS,
            url: payload.url,
            percent: Number.isFinite(message.percent) ? message.percent : 0
          }).catch(() => {
            // Popup may be closed
          });
          return;
        }
        if (message.event === NATIVE_HOST.EVENT_DONE || typeof message.ok === 'boolean') {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          if (message.ok) {
            resolve(message);
          } else {
            reject(new Error(message.error || 'COMPANION_FAILED'));
          }
        }
      });

      port.onDisconnect.addListener(() => {
        const current = activeCompanionPorts.get(companionKey);
        if (current && current.port === port) {
          activeCompanionPorts.delete(companionKey);
        }
        if (settled) {
          return;
        }
        settled = true;
        const runtimeErr = chrome.runtime && chrome.runtime.lastError && chrome.runtime.lastError.message;
        reject(new Error(normalizeNativeHostError(runtimeErr, 'COMPANION_FAILED')));
      });

      try {
        port.postMessage({ ...requestPayload, streamProgress: true });
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error((err && err.message) || 'COMPANION_FAILED'));
        }
      }
    });
  }

  activeCompanionPorts.delete(companionKey);
  let res;
  try {
    res = await chrome.runtime.sendNativeMessage(NATIVE_HOST.NAME, requestPayload);
  } catch (err) {
    throw new Error(normalizeNativeHostError(err && err.message, 'COMPANION_FAILED'));
  }
  if (!res || !res.ok) {
    throw new Error((res && res.error) || 'COMPANION_FAILED');
  }
  return res;
}
