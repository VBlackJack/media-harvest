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
  IMAGE_ORIENTATION_FILTERS,
  LIMITS,
  MEDIA_TYPES,
  SORT_MODES,
  UNIT_CONVERSIONS
} from '../config/constants.js';
import { runWithConcurrency } from '../shared/fetch_utils.js';
import { getUiLanguage, t } from '../shared/i18n.js';

export { runWithConcurrency };

const ERROR_KEY_BY_CODE = Object.freeze({
  ENCRYPTED_STREAM: 'popup_error_encrypted_stream',
  RESTRICTED_PAGE: 'popup_error_restricted_page',
  DOWNLOAD_CANCELLED: 'popup_status_download_cancelled',
  CANCELLED: 'popup_status_download_cancelled',
  EMPTY_PLAYLIST: 'popup_error_empty_playlist',
  LIVE_STREAM: 'popup_error_live_stream',
  FETCH_TIMEOUT: 'popup_error_fetch_timeout',
  INVALID_URL: 'popup_error_invalid_url',
  INVALID_DASH_MANIFEST: 'popup_error_invalid_manifest',
  PLAY_FIRST: 'popup_error_play_first',
  CLEAR_FAILED: 'popup_error_clear_failed',
  NO_ACTIVE_TAB: 'popup_error_no_active_tab',
  INVALID_FMP4_INIT: 'popup_error_invalid_fmp4',
  MISSING_AUDIO_TRACK: 'popup_error_missing_audio',
  NO_AUDIO_TRACK: 'popup_error_no_audio_track',
  TRANSMUXER_UNAVAILABLE: 'popup_error_transmux_failed',
  TRANSMUX_EMPTY: 'popup_error_transmux_failed',
  BUILD_ABORTED: 'popup_error_build_aborted',
  HLS_ERROR: 'popup_error_stream_failed',
  NO_SEPARATE_AUDIO_TRACK: 'popup_error_no_separate_audio',
  INVALID_KEY: 'popup_error_invalid_key',
  IMAGE_CONVERT_FAILED: 'popup_error_image_convert',
  MSE_NOT_FOUND: 'popup_error_mse_failed',
  MSE_TIMEOUT: 'popup_error_mse_failed',
  MSE_EXPORT_FAILED: 'popup_error_mse_failed',
  MSE_BUFFER_LIMIT: 'popup_error_mse_buffer_limit',
  ANIMATED_SOURCE_UNAVAILABLE: 'popup_error_animated_source_unavailable',
  TAB_CAPTURE_UNAVAILABLE: 'popup_error_tab_capture_unavailable',
  TAB_CAPTURE_FAILED: 'popup_error_tab_capture_failed',
  COMPANION_UNAVAILABLE: 'popup_error_companion_unavailable',
  COMPANION_FAILED: 'popup_error_companion_failed',
  COMPANION_TIMEOUT: 'popup_error_companion_timeout',
  COMPANION_OUTDATED: 'popup_error_companion_outdated',
  YTDLP_NOT_FOUND: 'popup_error_ytdlp_not_found',
  FFMPEG_NOT_FOUND: 'popup_error_ffmpeg_not_found',
  INVALID_PRESET: 'popup_error_invalid_preset',
  DOWNLOAD_FAILED: 'popup_error_generic_download',
  DOWNLOAD_FORBIDDEN: 'popup_error_download_forbidden',
  DOWNLOAD_NETWORK_ERROR: 'popup_error_download_network',
  DOWNLOAD_SERVER_ERROR: 'popup_error_download_server',
  DOWNLOAD_DISK_ERROR: 'popup_error_download_disk',
  DOWNLOAD_FILE_MISSING: 'popup_error_file_missing',
  OFFSCREEN_UNAVAILABLE: 'popup_error_offscreen_unavailable',
  DRM_PROTECTED: 'popup_error_encrypted_stream',
  MIXED_PERIOD_INITS: 'popup_error_mixed_period_inits',
  HLS_EMPTY: 'popup_error_empty_playlist',
  STREAM_ERROR: 'popup_error_stream_failed',
  PICKER_FAILED: 'saver_error_picker_failed',
  ANIMATED_CONVERT_FAILED: 'popup_error_animated_convert_failed',
  INVALID_WEBM_INIT: 'popup_error_invalid_fmp4',
  INVALID_WEBM_TRACKS: 'popup_error_invalid_fmp4',
  EMPTY_WEBM_CLUSTERS: 'popup_error_invalid_fmp4',
  NO_FRAMES: 'popup_error_no_frames',
  INVALID_WEBP_FRAME: 'popup_error_invalid_frame',
  INVALID_PNG_FRAME: 'popup_error_invalid_frame',
  INVALID_FRAME_BUFFER: 'popup_error_invalid_frame',
  OPUS_ENCODER_UNAVAILABLE: 'popup_error_opus_unavailable',
  OPUS_ENCODE_FAILED: 'popup_error_opus_failed',
  OPUS_EMPTY_FRAMES: 'popup_error_opus_failed',
  UNSUPPORTED_WEBM_AUDIO_CODEC: 'popup_error_webm_audio_codec',
  EMPTY_FMP4_FRAGMENTS: 'popup_error_empty_fmp4',
  INVALID_AUDIO_BUFFER: 'popup_error_invalid_audio',
  BATCH_ALREADY_RUNNING: 'popup_error_batch_running'
});

/**
 * Feature-detects whether tab capture can work in this browser: it needs both
 * the tabCapture API and the offscreen document API.
 * @param {object} chromeApi
 * @returns {boolean}
 */
export function isTabCaptureSupported(chromeApi) {
  return Boolean(
    chromeApi
    && chromeApi.tabCapture
    && typeof chromeApi.tabCapture.getMediaStreamId === 'function'
    && chromeApi.offscreen
    && typeof chromeApi.offscreen.createDocument === 'function'
  );
}

const HTTP_ERROR_PATTERN = /^HTTP[ _](\d{3})$/;

const BYTE_SIZE_FRACTION_DIGITS = 1;

/**
 * Formats byte counts into a localized KB, MB or GB string (locale-aware decimal separator).
 * @param {number} bytes
 * @param {(key: string, substitutions?: string[]) => string} [translate]
 * @returns {string}
 */
export function formatBytes(bytes, translate = t) {
  if (!bytes || bytes <= 0) {
    return '';
  }
  const formatter = new Intl.NumberFormat(getUiLanguage(), {
    maximumFractionDigits: BYTE_SIZE_FRACTION_DIGITS,
    useGrouping: false
  });
  if (bytes >= UNIT_CONVERSIONS.BYTES_PER_GB) {
    return translate('popup_unit_gb', [formatter.format(bytes / UNIT_CONVERSIONS.BYTES_PER_GB)]);
  }
  if (bytes >= UNIT_CONVERSIONS.BYTES_PER_MB) {
    return translate('popup_unit_mb', [formatter.format(bytes / UNIT_CONVERSIONS.BYTES_PER_MB)]);
  }
  return translate('popup_unit_kb', [
    formatter.format(Math.max(1, Math.round(bytes / UNIT_CONVERSIONS.BYTES_PER_KB)))
  ]);
}

/**
 * Returns only the leaf file name of a suggested filename that may contain folders
 * (for example "example.com/2026-12-06/clip.mp4" becomes "clip.mp4").
 * @param {string} name
 * @returns {string}
 */
export function getLeafFileName(name) {
  const value = String(name || '');
  const leaf = value.split(/[\\/]/).pop();
  return leaf || value;
}

/**
 * Formats duration in seconds as M:SS.
 * @param {number} seconds
 * @returns {string}
 */
export function formatDuration(seconds) {
  if (!seconds || seconds <= 0) {
    return '';
  }
  const mins = Math.floor(seconds / UNIT_CONVERSIONS.SECONDS_PER_MINUTE);
  const secs = Math.floor(seconds % UNIT_CONVERSIONS.SECONDS_PER_MINUTE);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

const ARIA_DISABLED_ATTRIBUTE = 'aria-disabled';

/**
 * Marks a button as unavailable without removing it from the tab order: a native
 * `disabled` drops keyboard focus to the body, `aria-disabled` keeps it where it is.
 * Handlers must also call isAriaDisabled and ignore activation.
 * @param {HTMLElement|null} el
 * @param {boolean} disabled
 */
export function setAriaDisabled(el, disabled) {
  if (!el) {
    return;
  }
  if (disabled) {
    el.setAttribute(ARIA_DISABLED_ATTRIBUTE, 'true');
  } else {
    el.removeAttribute(ARIA_DISABLED_ATTRIBUTE);
  }
}

/**
 * Tells whether a button was marked unavailable with setAriaDisabled.
 * @param {HTMLElement|null} el
 * @returns {boolean}
 */
export function isAriaDisabled(el) {
  return Boolean(el) && el.getAttribute(ARIA_DISABLED_ATTRIBUTE) === 'true';
}

/**
 * Tells whether an internal error code means the user cancelled the operation
 * (background code or companion host code). Cancellation is a neutral status, not an error.
 * @param {string} errorCode
 * @returns {boolean}
 */
export function isCancelledErrorCode(errorCode) {
  return errorCode === 'DOWNLOAD_CANCELLED' || errorCode === 'CANCELLED';
}

function isKnownErrorCode(errorCode) {
  return errorCode === 'STREAM_TOO_LARGE'
    || errorCode === 'PROGRESSIVE_AUDIO_UNSUPPORTED'
    || (typeof errorCode === 'string' && HTTP_ERROR_PATTERN.test(errorCode))
    || Object.hasOwn(ERROR_KEY_BY_CODE, errorCode);
}

/**
 * Returns the localized reason for an internal error code, without any
 * "Download failed" prefix. Unknown codes never surface raw: they map to the
 * generic unexpected-error message.
 * @param {string} errorCode
 * @param {(key: string, substitutions?: Array<string>) => string} [translateFn=t]
 * @returns {string}
 */
export function describeErrorReason(errorCode, translateFn = t) {
  if (!errorCode) {
    return translateFn('popup_error_unknown');
  }
  if (errorCode === 'STREAM_TOO_LARGE' || errorCode === 'PROGRESSIVE_AUDIO_UNSUPPORTED') {
    const maxMb = String(Math.round(LIMITS.MAX_HLS_BUFFER_BYTES / UNIT_CONVERSIONS.BYTES_PER_MB));
    const key = errorCode === 'STREAM_TOO_LARGE'
      ? 'popup_error_stream_too_large'
      : 'saver_error_progressive_audio';
    return translateFn(key, [maxMb]);
  }
  const httpMatch = typeof errorCode === 'string' ? HTTP_ERROR_PATTERN.exec(errorCode) : null;
  if (httpMatch) {
    return translateFn('popup_error_http_status', [httpMatch[1]]);
  }
  if (Object.hasOwn(ERROR_KEY_BY_CODE, errorCode)) {
    return translateFn(ERROR_KEY_BY_CODE[errorCode]);
  }
  return translateFn('popup_error_unexpected');
}

/**
 * Maps internal error codes from background/offscreen to localized messages.
 * Known codes yield their bare reason; unknown codes yield the generic
 * unexpected-error message (a raw code is never shown).
 * @param {string} errorCode
 * @param {(key: string, substitutions?: Array<string>) => string} [translateFn=t]
 * @returns {string}
 */
export function localizeError(errorCode, translateFn = t) {
  if (!errorCode) {
    return translateFn('popup_error_download_failed', [translateFn('popup_error_unknown')]);
  }
  if (isKnownErrorCode(errorCode)) {
    return describeErrorReason(errorCode, translateFn);
  }
  return translateFn('popup_error_unexpected');
}

/**
 * Checks whether an item matches the active category filter.
 * @param {object} item
 * @param {string} filter
 * @returns {boolean}
 */
export function matchesFilter(item, filter) {
  if (filter === 'all') {
    return true;
  }
  if (filter === 'videos') {
    return item.type === MEDIA_TYPES.VIDEO || item.type === MEDIA_TYPES.STREAM;
  }
  if (filter === 'images') {
    return item.type === MEDIA_TYPES.IMAGE;
  }
  if (filter === 'svg') {
    return (item.ext || '').toLowerCase() === 'svg';
  }
  if (filter === 'audio') {
    return item.type === MEDIA_TYPES.AUDIO;
  }
  if (filter === 'subtitles') {
    return item.type === MEDIA_TYPES.SUBTITLE;
  }
  return true;
}

/**
 * Computes estimated byte size for a stream item based on selected or default variant.
 * @param {object} entry
 * @param {Map<string, object>} metaByUrl
 * @returns {number}
 */
export function getEstimatedStreamBytes(entry, metaByUrl) {
  const meta = metaByUrl ? metaByUrl.get(entry.item.url) : null;
  if (!meta || !Array.isArray(meta.variants) || meta.variants.length === 0) {
    return entry.item.estimatedBytes || entry.item.sizeBytes || 0;
  }
  const selectedUrl = entry.qualitySelect && !entry.qualitySelect.classList.contains('hidden')
    ? entry.qualitySelect.value
    : '';
  const selectedVariant = meta.variants.find((v) => v.url === selectedUrl) || meta.variants[0];
  return (selectedVariant && selectedVariant.estimatedBytes) || 0;
}

/**
 * Checks whether an image item passes quick pixel-size, extension, and orientation filters.
 * Non-image items pass through unchanged.
 * @param {object} item
 * @param {{ minImagePx?: number, imageExt?: string, orientation?: string }} [options={}]
 * @returns {boolean}
 */
export function matchesImageQuickFilters(
  item,
  { minImagePx = 0, imageExt = '', orientation = IMAGE_ORIENTATION_FILTERS.ALL } = {}
) {
  if (!item || item.type !== MEDIA_TYPES.IMAGE) {
    return true;
  }
  const minPx = Number(minImagePx) || 0;
  if (minPx > 0) {
    const maxSide = Math.max(Number(item.width) || 0, Number(item.height) || 0);
    if (maxSide < minPx) {
      return false;
    }
  }
  const normalizedTarget = typeof imageExt === 'string' ? imageExt.trim().toLowerCase() : '';
  if (normalizedTarget) {
    const itemExt = (item.ext || '').toLowerCase();
    if (normalizedTarget === 'jpg') {
      if (itemExt !== 'jpg' && itemExt !== 'jpeg') {
        return false;
      }
    } else if (itemExt !== normalizedTarget) {
      return false;
    }
  }
  const normalizedOrientation = typeof orientation === 'string' ? orientation.trim().toLowerCase() : '';
  if (normalizedOrientation && normalizedOrientation !== IMAGE_ORIENTATION_FILTERS.ALL) {
    const w = Number(item.width) || 0;
    const h = Number(item.height) || 0;
    if (w <= 0 || h <= 0) {
      return false;
    }
    if (normalizedOrientation === IMAGE_ORIENTATION_FILTERS.LANDSCAPE && !(w > h)) {
      return false;
    }
    if (normalizedOrientation === IMAGE_ORIENTATION_FILTERS.PORTRAIT && !(h > w)) {
      return false;
    }
    if (normalizedOrientation === IMAGE_ORIENTATION_FILTERS.SQUARE && w !== h) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether an item matches the user's search query, supporting:
 * - Extension matching: 'ext:mp4', 'ext:m3u8', 'ext:jpg'
 * - Type filters: 'is:stream', 'is:video', 'is:image', 'is:audio', 'is:subtitles'
 * - Size filters: '>5m', '<1m', '>500k'
 * - Resolution tokens: '1080p', '720p', '4k'
 * - Multi-term substring matching across filename, url, title, and extension.
 * @param {object} item
 * @param {string} rawQuery
 * @returns {boolean}
 */
export function matchesSearch(item, rawQuery) {
  const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : '';
  if (!query) {
    return true;
  }
  const tokens = query.split(/\s+/).filter(Boolean);
  const ext = (item.ext || '').toLowerCase();
  // A folder of the filename template is shared by the whole list: the page title would match every card.
  const fields = [getLeafFileName(item.suggestedFilename), item.url, item.title, ext];

  return tokens.every((token) => {
    if (token.startsWith('ext:')) {
      const targetExt = token.slice(4).replace(/^\./, '');
      return ext === targetExt;
    }
    if (token.startsWith('is:')) {
      const typeTarget = token.slice(3);
      if (typeTarget === 'stream') return Boolean(item.isStream);
      if (typeTarget === 'mse') return Boolean(item.isMse);
      if (typeTarget === 'direct') return !item.isStream && !item.isMse;
      if (typeTarget === 'video') return item.type === 'video' || item.type === 'stream';
      if (typeTarget === 'image') return item.type === 'image';
      if (typeTarget === 'svg') return ext === 'svg';
      if (typeTarget === 'audio') return item.type === 'audio';
      if (typeTarget === 'subtitles' || typeTarget === 'subtitle') return item.type === 'subtitle';
    }
    if (token === '1080p') {
      return (item.height || 0) >= 1080 || (item.width || 0) >= 1920;
    }
    if (token === '720p') {
      return (item.height || 0) >= 720 || (item.width || 0) >= 1280;
    }
    if (token === '4k' || token === '2160p') {
      return (item.height || 0) >= 2160 || (item.width || 0) >= 3840;
    }
    const sizeMatch = token.match(/^([><]=?)(\d+(?:\.\d+)?)\s*([kmgt]?b?)$/);
    if (sizeMatch) {
      const op = sizeMatch[1];
      const num = parseFloat(sizeMatch[2]);
      const unit = (sizeMatch[3] || '').replace(/b$/, '');
      let multiplier = 1;
      if (unit === 'k') multiplier = 1024;
      else if (unit === 'm') multiplier = 1024 * 1024;
      else if (unit === 'g') multiplier = 1024 * 1024 * 1024;
      else if (unit === 't') multiplier = 1024 * 1024 * 1024 * 1024;
      const targetBytes = num * multiplier;
      const itemBytes = item.sizeBytes || item.estimatedBytes || 0;
      if (op === '>') return itemBytes > targetBytes;
      if (op === '>=') return itemBytes >= targetBytes;
      if (op === '<') return itemBytes > 0 && itemBytes < targetBytes;
      if (op === '<=') return itemBytes > 0 && itemBytes <= targetBytes;
    }
    return fields.some((val) => typeof val === 'string' && val.toLowerCase().includes(token));
  });
}

/**
 * Computes sorting metric for a media item given optional stream inspection metadata.
 * @param {object} item
 * @param {string} sortBy
 * @param {Map<string, object> | undefined} metaByUrl
 * @returns {number}
 */
function getItemSortMetric(item, sortBy, metaByUrl) {
  const meta = metaByUrl ? metaByUrl.get(item.url) : null;
  if (sortBy === SORT_MODES.SIZE_DESC) {
    const maxVariantBytes = meta && Array.isArray(meta.variants)
      ? Math.max(0, ...meta.variants.map((v) => v.estimatedBytes || 0))
      : 0;
    return item.sizeBytes || maxVariantBytes || item.estimatedBytes || 0;
  }
  if (sortBy === SORT_MODES.RESOLUTION_DESC) {
    const domPixels = (item.width || 0) * (item.height || 0);
    const maxVariantPixels = meta && Array.isArray(meta.variants)
      ? Math.max(0, ...meta.variants.map((v) => (v.width || 0) * (v.height || 0)))
      : 0;
    return Math.max(domPixels, maxVariantPixels);
  }
  if (sortBy === SORT_MODES.DURATION_DESC) {
    return item.duration || (meta && meta.totalDurationSec) || 0;
  }
  return 0;
}

/**
 * Returns a copy of media items ordered according to sortBy while keeping default order stable.
 * @param {Array<object>} items
 * @param {string} sortBy
 * @param {Map<string, object> | undefined} [metaByUrl]
 * @returns {Array<object>}
 */
export function sortMediaItems(items, sortBy, metaByUrl) {
  if (!Array.isArray(items) || !sortBy || sortBy === SORT_MODES.DEFAULT) {
    return Array.isArray(items) ? [...items] : [];
  }
  return items
    .map((item, idx) => ({ item, idx, metric: getItemSortMetric(item, sortBy, metaByUrl) }))
    .sort((a, b) => (b.metric - a.metric) || (a.idx - b.idx))
    .map((entry) => entry.item);
}

/**
 * Returns the MSE capture fields shared by the animated export and pack builders.
 * @param {object} item
 * @returns {{ mseId: string, frameId: (number|undefined), videoMime: string }}
 */
function readMseCaptureFields(item) {
  return {
    mseId: typeof item.mseId === 'string' ? item.mseId : '',
    frameId: typeof item.frameId === 'number' ? item.frameId : undefined,
    videoMime: typeof item.videoMime === 'string' ? item.videoMime : ''
  };
}

/**
 * Builds the EXPORT_ANIMATED_MEDIA payload for a popup media item. A captured MSE item also
 * carries the fields the background needs to stage it from its tab, and never uses the
 * companion: the companion cannot read a buffer that only exists inside the page.
 * Pure: no DOM and no extension API access.
 * @param {object} item Popup media item; its name is `filename`, or `suggestedFilename` on a listed card.
 * @param {{ presetId: string, fitMode: string, useCompanion: boolean, referer: string,
 *   saveAs: boolean, tabId: (number|null|undefined), requestId: string }} options
 * @returns {object}
 */
export function buildAnimatedExportPayload(item, {
  presetId,
  fitMode,
  useCompanion,
  referer,
  saveAs,
  tabId,
  requestId
}) {
  // A suggested name always ends with the source extension, possibly one the background does not
  // know (".bin"): only the stem travels, the export adds its own extension.
  const suggestedStem = String(item.suggestedFilename || '').replace(/\.[^./\\]+$/, '');
  const payload = {
    url: item.url,
    mimeType: item.mimeType || '',
    isStream: Boolean(item.isStream || item.type === MEDIA_TYPES.STREAM),
    filename: item.filename || suggestedStem,
    presetId,
    fitMode,
    useCompanion,
    referer,
    saveAs,
    tabId,
    requestId
  };
  if (!item.isMse) {
    return payload;
  }
  const { mseId, frameId, videoMime } = readMseCaptureFields(item);
  return {
    ...payload,
    useCompanion: false,
    isMse: true,
    mseId,
    frameId,
    videoMime,
    mediaType: item.type || ''
  };
}

/**
 * Builds the ADD_TO_STICKER_PACK item for a popup media item. A captured MSE item also
 * records the tab and frame that hold its buffer, since the pack converts it at export time.
 * Pure: no DOM and no extension API access.
 * @param {object} item Popup media item.
 * @param {{ referer: string, pageTitle: string, tabId: (number|null|undefined) }} options
 * @returns {object}
 */
export function buildStickerPackItem(item, { referer, pageTitle, tabId }) {
  const packItem = {
    url: item.url,
    filename: item.filename || item.suggestedFilename || '',
    ext: item.ext || '',
    mimeType: item.mimeType || '',
    type: item.type || '',
    isStream: Boolean(item.isStream || item.type === MEDIA_TYPES.STREAM),
    poster: item.poster || '',
    referer,
    pageTitle
  };
  if (!item.isMse) {
    return packItem;
  }
  const { mseId, frameId, videoMime } = readMseCaptureFields(item);
  return {
    ...packItem,
    isMse: true,
    mseId,
    frameId: typeof frameId === 'number' ? frameId : 0,
    videoMime,
    tabId: typeof tabId === 'number' ? tabId : -1
  };
}

/** Arrow keys that walk a button group, as a step from the focused button. */
const ROVING_STEPS = Object.freeze({ ArrowRight: 1, ArrowLeft: -1 });

/**
 * Turns a row of buttons into a single tab stop walked with the arrow keys, Home and End
 * (toolbar pattern), so the list below stays a few Tab presses away.
 * @param {Array<HTMLElement | null>} candidates
 * @returns {{ sync: (preferred?: HTMLElement | null) => void }}
 */
export function createRovingGroup(candidates) {
  const buttons = candidates.filter(Boolean);
  let current = null;

  const usable = () => buttons.filter((button) => !button.disabled
    && !button.classList.contains('hidden')
    // Buttons removed by a media query have no box at all.
    && !(typeof button.getClientRects === 'function' && button.getClientRects().length === 0));

  const sync = (preferred = null) => {
    const available = usable();
    current = [preferred, current].find((button) => button && available.includes(button))
      || available[0]
      || null;
    for (const button of buttons) {
      button.setAttribute('tabindex', button === current ? '0' : '-1');
    }
  };

  for (const button of buttons) {
    button.addEventListener('focus', () => sync(button));
    button.addEventListener('keydown', (event) => {
      const available = usable();
      const from = available.indexOf(button);
      let next = null;
      if (event.key === 'Home') {
        next = available[0];
      } else if (event.key === 'End') {
        next = available[available.length - 1];
      } else if (ROVING_STEPS[event.key] && from >= 0) {
        next = available[(from + ROVING_STEPS[event.key] + available.length) % available.length];
      }
      if (!next) {
        return;
      }
      event.preventDefault();
      sync(next);
      next.focus();
    });
  }

  sync();
  return { sync };
}
