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
  COMPANION_AUDIO_FORMATS,
  COMPANION_DEFAULT_AUDIO_FORMAT,
  COOKIE_BROWSERS,
  MESSAGE_TYPES,
  NATIVE_HOST,
  QUALITY_PREFERENCES
} from '../config/constants.js';
import { isHttpUrl, sanitizeFilename } from '../shared/media_classifier.js';
import { loadSettings } from '../shared/settings.js';

const activeCompanionPorts = new Map();
const ALLOWED_QUALITIES = new Set(Object.values(QUALITY_PREFERENCES));
const ALLOWED_AUDIO_FORMATS = new Set(COMPANION_AUDIO_FORMATS);
const ALLOWED_ANIMATED_PRESETS = new Set(Object.values(ANIMATED_EXPORT_PRESETS));
const ALLOWED_FIT_MODES = new Set(Object.values(ANIMATED_FIT_MODES));
let companionSeq = 0;

const FIREFOX_USER_AGENT_PATTERN = /Firefox\//i;
const EDGE_USER_AGENT_PATTERN = /Edg\//i;

/**
 * Probes the local Native Messaging companion host and reports yt-dlp/ffmpeg availability.
 * @returns {Promise<{ available: boolean, ytDlpVersion: string, ffmpegAvailable: boolean, error: string }>}
 */
export async function checkCompanionStatus() {
  if (!chrome.runtime || typeof chrome.runtime.sendNativeMessage !== 'function') {
    return { available: false, ytDlpVersion: '', ffmpegAvailable: false, error: 'UNAVAILABLE' };
  }
  try {
    const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST.NAME, {
      action: NATIVE_HOST.ACTION_PING
    });
    return {
      available: Boolean(res && res.ok),
      ytDlpVersion: (res && res.ytDlpVersion) || '',
      ffmpegAvailable: Boolean(res && res.ffmpegAvailable),
      error: (res && res.error) || ''
    };
  } catch (err) {
    return {
      available: false,
      ytDlpVersion: '',
      ffmpegAvailable: false,
      error: (err && err.message) || 'COMPANION_UNAVAILABLE'
    };
  }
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
    ? [direct.port]
    : [...activeCompanionPorts.values()]
        .filter((entry) => entry && entry.url === targetKeyOrUrl)
        .map((entry) => entry.port);
  for (const port of targets) {
    if (port && typeof port.postMessage === 'function') {
      try {
        port.postMessage({ action: NATIVE_HOST.ACTION_CANCEL });
      } catch {
        // Port may already be closed
      }
    }
  }
}

/**
 * Detects which browser's cookie store the companion should read.
 * @returns {string} One of COOKIE_BROWSERS
 */
function detectCookieBrowser() {
  const userAgent = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
  if (typeof globalThis.browser?.runtime?.getBrowserInfo === 'function' || FIREFOX_USER_AGENT_PATTERN.test(userAgent)) {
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
  const settings = await loadSettings().catch(() => ({}));
  const detectedCookieBrowser = detectCookieBrowser();
  const safeReferer = typeof payload.referer === 'string' && isHttpUrl(payload.referer.trim())
    ? payload.referer.trim()
    : '';
  const safeFilename = typeof payload.filename === 'string' && payload.filename.trim()
    ? sanitizeFilename(payload.filename.trim())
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

  if (hasConnect) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let port = null;
      companionSeq += 1;
      const companionKey = `cmp_${Date.now()}_${companionSeq}`;
      try {
        port = chrome.runtime.connectNative(NATIVE_HOST.NAME);
      } catch (err) {
        settled = true;
        reject(new Error((err && err.message) || 'COMPANION_FAILED'));
        return;
      }
      activeCompanionPorts.set(companionKey, { url: payload.url, port });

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
        reject(new Error(runtimeErr || 'COMPANION_FAILED'));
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

  const res = await chrome.runtime.sendNativeMessage(NATIVE_HOST.NAME, requestPayload);
  if (!res || !res.ok) {
    throw new Error((res && res.error) || 'COMPANION_FAILED');
  }
  return res;
}
