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
  AUDIO_EXPORT_FORMATS,
  DEFAULT_FILENAMES,
  HLS_SUBTITLE_CONSTANTS,
  IMAGE_CONVERT_FORMATS,
  DOWNLOAD_ERROR_CODES,
  HTML_MIME_TYPE,
  LIMITS,
  LIVE_RECORD_END_REASONS,
  LIVE_SPOOL_ROLES,
  MESSAGE_TYPES,
  OFFSCREEN_MESSAGE_TARGET,
  QUALITY_PREFERENCES,
  SUBTITLE_EXTENSIONS,
  UNIT_CONVERSIONS,
  ZIP_RENAME_MODES
} from '../config/constants.js';
import { parseDashManifest } from '../shared/dash_parser.js';
import { computeInitSignature, sameInitSignature } from '../shared/fmp4_init_signature.js';
import { requestRefererScopeExtension } from '../background/offscreen_transport.js';
import {
  decodeBase64DataUri,
  decodeBase64ToBytes,
  decryptAes128Segment,
  importAes128Key,
  isBase64DataUri,
  resolveSegmentIv
} from '../shared/hls_crypto.js';
import {
  CANCEL_REASON,
  fetchWithManagedTimeout,
  isDashDescriptor,
  looksLikeDashXml,
  runWithConcurrency
} from '../shared/fetch_utils.js';
import {
  alignFmp4MseFragments,
  countTracksInInit,
  extractAudioOnlyFromFmp4Parts,
  hasAudioTrackInInit,
  mergeFmp4VideoAndAudioParts,
  parseIsoBoxes,
  splitFmp4InitAndFragments
} from '../shared/fmp4_muxer.js';
import {
  looksLikeAdtsAudio,
  transmuxAdtsSegmentsToFmp4Parts
} from '../shared/adts_transmuxer.js';
import {
  mergeWebmVideoAndFmp4AacParts,
  transmuxWebmOpusToFmp4Parts
} from '../shared/mixed_mse_muxer.js';
import {
  mergeWebmVideoAndAudioParts,
  parseEbmlElements,
  readUintPayload,
  splitWebmInitAndClusters
} from '../shared/webm_muxer.js';
import { parseHlsPlaylist } from '../shared/hls_parser.js';
import {
  isBlockedPlaylistEncryption,
  pickStreamVariant,
  resolveDashAudioTrack,
  resolveStreamPlan as resolveSharedStreamPlan
} from '../shared/stream_planner.js';
import {
  classifyMseMime,
  extractUrlExtension,
  isHttpUrl,
  isRasterImageDataUrl,
  isSvgDataUrl
} from '../shared/media_classifier.js';
import { toErrorCode } from '../shared/error_codes.js';
import { clampInteger } from '../shared/settings.js';
import { convertWebVttToSrt } from '../shared/subtitle_utils.js';
import { splitSvgSpriteUrl } from '../shared/svg_utils.js';
import { buildMseAnimatedSource, extractVideoCodecMime } from '../shared/mse_animated_source.js';
import { resolveStickerPackItemCap } from '../shared/sticker_pack_rules.js';
import { decodeMediaPartsToAudioBlob } from './audio_transcoder.js';
import { readMp4DurationSec } from '../shared/mp4_duration.js';
import {
  imageDataUrlToBlob,
  rasterizeImageToBlob,
  resolveSvgSourceText
} from './image_processor.js';
import {
  convertSourceBlobToAnimated,
  convertUrlToAnimatedBlob,
  renderWhatsAppTrayIcon,
  resolvePresetSpec
} from './animated_processor.js';
import { estimateStorageHeadroomBytes, pruneOrphanedOpfsSpools } from './opfs_spool.js';
import { createLiveSegmentSpool, resolveLiveSpoolCapBytes } from './live_segment_spool.js';
import { assembleLiveRecording } from './live_recording_assembly.js';
import {
  startTabCaptureRecording as runTabCaptureRecording,
  stopTabCaptureSessions as runStopTabCaptureSessions
} from './tab_capture.js';
import { closeKeptPeriodGaps } from '../shared/fmp4_timeline.js';
import { rebaseTimelinesTogether, transmuxTsSegmentsToMp4Parts } from '../shared/ts_transmuxer.js';
import { buildZipBlobAsync, resolveZipEntryFilename } from '../shared/zip_builder.js';

const activeBlobUrls = new Set();
const blobCleanupByUrl = new Map();
const BUILD_FINISHED_REASON = 'BUILD_FINISHED';
const WEBM_VIDEO_MIME = 'video/webm';
const MATROSKA_MIME = 'video/x-matroska';
const EBML_ID_HEADER = 0x1a45dfa3;
const EBML_ID_DOC_TYPE = 0x4282;
const EBML_ID_TRACK_TYPE = 0x83;
const EBML_DOC_TYPE_MATROSKA = 'matroska';
const EBML_TRACK_TYPE_AUDIO = 2;
const activeBuildControllers = new Map();
const activeLiveRecorders = new Map();
const activeTabCaptures = new Map();
const activeMseAssemblies = new Map();
/**
 * Video-only MSE captures waiting for their animated conversion step, keyed by request id.
 * @type {Map<string, { chunks: Uint8Array[] | null, videoMime: string, ownerTabId: number | null, byteLength: number, createdAt: number }>}
 */
const mseAnimatedSources = new Map();
/**
 * Bytes of staged MSE captures taken by an animated conversion that has not settled yet. They
 * still count toward LIMITS.MAX_HLS_BUFFER_BYTES: the conversion holds a copy of the capture
 * for the whole encode.
 * @type {number}
 */
let mseConvertReservedBytes = 0;
/**
 * Request ids cancelled recently, mapped to their expiry timestamp, so a second build step that
 * starts after the cancel (such as the animated conversion of a staged MSE capture) is refused.
 * @type {Map<string, number>}
 */
const cancelledBuildIds = new Map();
/**
 * Converted MSE items of a Sticker & GIF Pack waiting for the pack build, keyed by pack request id,
 * then by item index in the capped pack items. Not counted as active builds; dropped by the pack
 * build, by a cancel of the pack, or after LIMITS.STICKER_PACK_PREPARED_IDLE_TTL_MS without a new entry.
 * @type {Map<string, { entries: Map<number, PreparedPackEntry>, updatedAt: number }>}
 */
const preparedPackEntries = new Map();

/**
 * @typedef {object} PreparedPackEntry
 * @property {Uint8Array} bytes encoded sticker or GIF
 * @property {string} ext
 * @property {number} width
 * @property {number} height
 * @property {number} frameCount
 * @property {boolean} underLimit
 * @property {Uint8Array | null} trayIconBytes WhatsApp tray icon rendered from the source, or null
 */

let localMessageSink = null;
let runtimeInitPromise = null;
/** Asks the background to extend the Referer rule of a job; replaceable by tests. */
let refererScopeRequester = requestRefererScopeExtension;

/**
 * Replaces (or restores, with a non-function) the function that asks the background to extend the
 * Referer scope of a running job. It must resolve and never reject. Test seam.
 * @param {((requestId: string, urls: string[]) => Promise<{ ok: boolean, added?: number }>) | null | undefined} fn
 */
export function setRefererScopeRequester(fn) {
  refererScopeRequester = typeof fn === 'function' ? fn : requestRefererScopeExtension;
}

/**
 * Sets (or clears) a local sink that also receives offscreen-to-background
 * progress messages. Used when the offscreen logic runs in-process and
 * runtime.sendMessage cannot loop back to the same context.
 * @param {((message: object) => void) | null | undefined} fn
 */
export function setLocalMessageSink(fn) {
  localMessageSink = typeof fn === 'function' ? fn : null;
}

/**
 * Runs one-time runtime initialization (orphaned OPFS spool pruning).
 * Safe to call repeatedly: the same promise is returned and never rejects.
 * @returns {Promise<void>}
 */
export function initOffscreenRuntime() {
  if (!runtimeInitPromise) {
    runtimeInitPromise = pruneOrphanedOpfsSpools().catch(() => {});
  }
  return runtimeInitPromise;
}

/**
 * Fetches a segment URL with optional HTTP Range support, enforcing the memory cap.
 * Caches full HTTP 200 responses per URL when a server ignores Range headers.
 * @param {string} url
 * @param {{ offset: number, length: number } | null} byteRange
 * @param {AbortSignal} cancelSignal
 * @param {Map<string, object>} rangeCacheByUrl
 * @param {{ bytes: number }} byteTracker
 * @param {number} [maxBytes] Optional lower cap than the default memory cap.
 * @returns {Promise<ArrayBuffer>}
 */
async function fetchSegmentBuffer(url, byteRange, cancelSignal, rangeCacheByUrl, byteTracker, maxBytes) {
  if (!byteRange) {
    const { buffer } = await fetchWithManagedTimeout(url, {
      responseMode: 'bufferWithStatus',
      cancelSignal,
      byteTracker,
      maxBytes,
      retries: LIMITS.SEGMENT_FETCH_RETRIES
    });
    return buffer;
  }

  let cacheEntry = rangeCacheByUrl.get(url);
  if (cacheEntry && cacheEntry.mode === 'probe') {
    await cacheEntry.promise;
    cacheEntry = rangeCacheByUrl.get(url);
  }

  if (cacheEntry && cacheEntry.mode === '200') {
    return cacheEntry.buffer.slice(byteRange.offset, byteRange.offset + byteRange.length);
  }

  const headers = {
    Range: `bytes=${byteRange.offset}-${byteRange.offset + byteRange.length - 1}`
  };

  if (!cacheEntry) {
    let resolveProbe;
    const probePromise = new Promise((res) => {
      resolveProbe = res;
    });
    rangeCacheByUrl.set(url, { mode: 'probe', promise: probePromise });

    try {
      const { status, buffer } = await fetchWithManagedTimeout(url, {
        responseMode: 'bufferWithStatus',
        cancelSignal,
        headers,
        byteTracker,
        maxBytes,
        retries: LIMITS.SEGMENT_FETCH_RETRIES
      });
      if (status === 200) {
        rangeCacheByUrl.set(url, { mode: '200', buffer });
        resolveProbe();
        return buffer.slice(byteRange.offset, byteRange.offset + byteRange.length);
      }
      rangeCacheByUrl.set(url, { mode: '206' });
      resolveProbe();
      return buffer;
    } catch (err) {
      rangeCacheByUrl.delete(url);
      resolveProbe();
      throw err;
    }
  }

  const { status, buffer } = await fetchWithManagedTimeout(url, {
    responseMode: 'bufferWithStatus',
    cancelSignal,
    headers,
    retries: LIMITS.SEGMENT_FETCH_RETRIES,
    byteTracker,
    maxBytes
  });
  if (status === 200) {
    rangeCacheByUrl.set(url, { mode: '200', buffer });
    return buffer.slice(byteRange.offset, byteRange.offset + byteRange.length);
  }
  return buffer;
}

/**
 * Fetches or decodes and caches a 16-byte AES-128 CryptoKey by URI for a single build.
 * @param {string} keyUrl
 * @param {Map<string, Promise<CryptoKey>>} keyCacheByUrl
 * @param {AbortSignal} cancelSignal
 * @returns {Promise<CryptoKey>}
 */
function resolveCachedCryptoKey(keyUrl, keyCacheByUrl, cancelSignal) {
  let cached = keyCacheByUrl.get(keyUrl);
  if (cached) {
    return cached;
  }
  const loadPromise = (async () => {
    const rawKey = isBase64DataUri(keyUrl)
      ? decodeBase64DataUri(keyUrl)
      : await fetchWithManagedTimeout(keyUrl, {
        responseMode: 'buffer',
        cancelSignal,
        maxBytes: LIMITS.MAX_KEY_FETCH_BYTES
      });
    return importAes128Key(rawKey);
  })().catch((err) => {
    keyCacheByUrl.delete(keyUrl);
    throw err;
  });
  keyCacheByUrl.set(keyUrl, loadPromise);
  return loadPromise;
}

/**
 * Decrypts a fetched segment buffer when an AES-128 key descriptor is attached.
 * @param {ArrayBuffer} buffer
 * @param {{ key?: { method: string, keyUrl: string, ivHex: string } | null, sequenceNumber?: number }} req
 * @param {Map<string, Promise<CryptoKey>>} keyCacheByUrl
 * @param {AbortSignal} cancelSignal
 * @returns {Promise<ArrayBuffer>}
 */
async function maybeDecryptSegment(buffer, req, keyCacheByUrl, cancelSignal) {
  if (!req || !req.key || !req.key.keyUrl) {
    return buffer;
  }
  const cryptoKey = await resolveCachedCryptoKey(req.key.keyUrl, keyCacheByUrl, cancelSignal);
  const iv = resolveSegmentIv(req.key.ivHex, req.sequenceNumber || 0);
  return decryptAes128Segment(buffer, cryptoKey, iv);
}

/**
 * Runs async tasks over an array with a bounded concurrency pool.
 * @template T, R
 * @param {Array<T>} items
 * @param {number} concurrency
 * @param {AbortSignal} cancelSignal
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<Array<R>>}
 */
async function mapWithConcurrency(items, concurrency, cancelSignal, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let failed = false;

  const runWorker = async () => {
    while (!failed && nextIndex < items.length) {
      if (cancelSignal && cancelSignal.aborted) {
        if (cancelSignal.reason === CANCEL_REASON) {
          throw new Error(CANCEL_REASON);
        }
        return;
      }
      const current = nextIndex;
      nextIndex += 1;
      try {
        results[current] = await worker(items[current], current);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };

  const poolSize = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  return results;
}

/**
 * Emits stream segment download progress updates to open UI listeners.
 * @param {string} requestId
 * @param {string} itemUrl
 * @param {number} done
 * @param {number} total
 */
function notifyProgress(requestId, itemUrl, done, total, extra = {}) {
  chrome.runtime.sendMessage({
    type: MESSAGE_TYPES.DOWNLOAD_PROGRESS,
    requestId,
    url: itemUrl,
    done,
    total,
    ...extra
  }).catch(() => {
    // Popup may be closed during background download
  });
  const sink = localMessageSink;
  if (typeof sink === 'function') {
    const localMessage = {
      type: MESSAGE_TYPES.DOWNLOAD_PROGRESS,
      requestId,
      url: itemUrl,
      done,
      total,
      ...extra
    };
    queueMicrotask(() => {
      try {
        sink(localMessage);
      } catch {
        // A faulty sink must never break a build
      }
    });
  }
}

async function resolveStreamPlan(
  masterOrMediaUrl,
  preferredVariantUrl,
  qualityPreference,
  cancelSignal,
  preferredAudioUrl = '',
  options = {}
) {
  return resolveSharedStreamPlan({
    masterOrMediaUrl,
    preferredVariantUrl,
    qualityPreference,
    preferredAudioUrl,
    allowLiveHls: Boolean(options && options.allowLiveHls),
    allowLiveDash: Boolean(options && options.allowLiveDash),
    variantTarget: (options && options.variantTarget) || null,
    skipAudio: Boolean(options && options.skipAudio),
    nowMs: options && Number.isFinite(options.nowMs) ? options.nowMs : null,
    liveStartMs: options && Number.isFinite(options.liveStartMs) ? options.liveStartMs : null,
    fetchText: (url) => fetchWithManagedTimeout(url, {
      responseMode: 'text',
      cancelSignal,
      retries: LIMITS.SEGMENT_FETCH_RETRIES
    })
  });
}

/**
 * Finds again, in a re-parsed live MPD, the video variant a recording started on. The variant url is
 * matched first; ids can repeat across quality groups, and the parser only qualifies a url while an id is
 * duplicated, so without a url match an id match with the same resolution and bandwidth wins.
 * @param {Array<object>} variants Variants of the re-parsed manifest.
 * @param {{ url?: string, id?: string, resolution?: string, bandwidth?: number } | null} recorded Variant of the initial plan.
 * @returns {object | null}
 */
function findRecordedDashVariant(variants, recorded) {
  if (!recorded || !Array.isArray(variants)) {
    return null;
  }
  const byUrl = recorded.url ? variants.find((v) => v.url === recorded.url) : null;
  if (byUrl) {
    return byUrl;
  }
  if (!recorded.id) {
    return null;
  }
  const sameId = variants.filter((v) => v.id === recorded.id);
  return sameId.find((v) => v.resolution === recorded.resolution && v.bandwidth === recorded.bandwidth)
    || sameId[0]
    || null;
}

/**
 * Builds ordered segment request descriptors from a resolved playlist descriptor.
 * @param {object} playlist
 * @returns {Array<{ url: string, byteRange: { offset: number, length: number } | null, key?: object | null, sequenceNumber?: number }>}
 */
function buildSegmentRequests(playlist) {
  const requests = [];
  if (playlist.initSegmentUrl) {
    requests.push({
      url: playlist.initSegmentUrl,
      byteRange: playlist.initSegmentByteRange || null,
      key: null,
      sequenceNumber: 0,
      isInit: true
    });
  }
  for (let i = 0; i < playlist.segments.length; i += 1) {
    const seg = playlist.segments[i];
    requests.push({
      url: seg.url,
      byteRange: seg.byteRange || null,
      key: seg.key || null,
      sequenceNumber: Number.isFinite(seg.sequenceNumber) ? seg.sequenceNumber : i
    });
  }
  return requests;
}

/**
 * Throws the error that ends a build whose signal was aborted (user cancel or size cap).
 * @param {AbortSignal} signal
 * @returns {void}
 */
function throwIfBuildAborted(signal) {
  if (signal.aborted) {
    throw new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : CANCEL_REASON);
  }
}

/**
 * Describes the init segments a DASH track declared per period (merge order).
 * @param {{ periodInits?: Array<{ periodIndex?: number, initSegmentUrl?: string | null, initSegmentByteRange?: object | null }> } | null} playlist
 * @returns {{
 *   entries: Array<{ periodIndex: number, init: { key: string, url: string, byteRange: object | null } }>,
 *   distinct: Array<{ key: string, url: string, byteRange: object | null }>,
 *   hasNullInit: boolean,
 *   hasDuplicatePeriod: boolean,
 *   hasInvalidPeriod: boolean
 * }}
 */
function listDistinctPeriodInits(playlist) {
  const info = { entries: [], distinct: [], hasNullInit: false, hasDuplicatePeriod: false, hasInvalidPeriod: false };
  if (!playlist || !Array.isArray(playlist.periodInits)) {
    return info;
  }
  const distinct = new Map();
  const seenPeriods = new Set();
  for (const entry of playlist.periodInits) {
    if (!entry || !entry.initSegmentUrl) {
      info.hasNullInit = true;
      continue;
    }
    if (!Number.isInteger(entry.periodIndex)) {
      info.hasInvalidPeriod = true;
      continue;
    }
    if (seenPeriods.has(entry.periodIndex)) {
      info.hasDuplicatePeriod = true;
    }
    seenPeriods.add(entry.periodIndex);
    const byteRange = entry.initSegmentByteRange || null;
    const key = buildSegmentKey({ url: entry.initSegmentUrl, byteRange });
    const init = { key, url: entry.initSegmentUrl, byteRange };
    if (!distinct.has(key)) {
      distinct.set(key, init);
    }
    info.entries.push({ periodIndex: entry.periodIndex, init });
  }
  info.distinct = [...distinct.values()];
  return info;
}

/**
 * Drops the periods of a multi-period DASH stream that cannot share one init segment with the main
 * content, so the single init written to the file matches every kept segment.
 *
 * The decision is taken on the primary track (video, or audio when there is no video): its periods are
 * grouped by init compatibility (signature of the fetched init) and the group with the largest total
 * segment duration is kept (ties keep the group that appears first, so a short pre-roll ad never wins
 * over the programme). A kept period is also dropped when the other track's init for it is incompatible
 * with the other track's init of the kept group's first period. The returned tracks carry the init of
 * the kept group's first period, and prefetchedInits holds only those inits (every other fetched init
 * buffer is released).
 *
 * Periods are dropped only when the evidence is complete and unambiguous. Any doubt leaves both tracks
 * untouched (all periods merged, the behaviour before period filtering) and returns no prefetched init:
 * an init without URL, several inits for one period of a track, more distinct inits than
 * LIMITS.MAX_DASH_PERIOD_INIT_FETCHES, a failed init fetch (cancellation and STREAM_TOO_LARGE still
 * propagate), a segment that cannot be tied to a period, a segment of the primary track with an
 * unknown duration, or the two tracks declaring different sets of periods. A filter cannot leave a
 * track without segments: the kept group has a segment on the primary track and the reference period
 * is never dropped. Playlists with a single distinct init come back untouched without any fetch.
 * @param {{
 *   mediaPlaylist: object,
 *   audioPlaylist: object | null,
 *   audioOnly: boolean,
 *   signal: AbortSignal,
 *   fetchInit: (init: { url: string, byteRange: object | null }) => Promise<ArrayBuffer>
 * }} args
 * @returns {Promise<{
 *   mediaPlaylist: object,
 *   audioPlaylist: object | null,
 *   excludedDurationSec: number,
 *   droppedPeriodCount: number,
 *   prefetchedInits: Map<string, ArrayBuffer>
 * }>}
 */
export async function dropIncompatibleDashPeriods({ mediaPlaylist, audioPlaylist, audioOnly, signal, fetchInit }) {
  const unchanged = () => ({
    mediaPlaylist,
    audioPlaylist,
    excludedDurationSec: 0,
    droppedPeriodCount: 0,
    prefetchedInits: new Map()
  });
  const hasSeparateAudio = Boolean(
    audioPlaylist && Array.isArray(audioPlaylist.segments) && audioPlaylist.segments.length > 0
  );
  const tracks = [];
  if (!(audioOnly && hasSeparateAudio)) {
    tracks.push(mediaPlaylist);
  }
  if (hasSeparateAudio) {
    tracks.push(audioPlaylist);
  }
  const infos = tracks.map((track) => listDistinctPeriodInits(track));
  if (!infos.some((info) => info.distinct.length > 1)) {
    return unchanged();
  }
  const primaryIndex = tracks.findIndex((track) => Array.isArray(track.segments) && track.segments.length > 0);
  if (primaryIndex < 0 || infos[primaryIndex].entries.length === 0) {
    return unchanged();
  }
  for (let t = 0; t < tracks.length; t += 1) {
    const info = infos[t];
    if (
      info.hasNullInit
      || info.hasDuplicatePeriod
      || info.hasInvalidPeriod
      || info.distinct.length > LIMITS.MAX_DASH_PERIOD_INIT_FETCHES
    ) {
      return unchanged();
    }
    // Every segment of a track that declares periods must belong to one of them.
    const declared = new Set(info.entries.map((entry) => entry.periodIndex));
    if (info.entries.length > 0 && !tracks[t].segments.every((seg) => declared.has(seg.periodIndex))) {
      return unchanged();
    }
  }
  // Durations decide which group is the programme: one unknown duration makes the sums meaningless.
  if (!tracks[primaryIndex].segments.every((seg) => Number.isFinite(seg.duration) && seg.duration > 0)) {
    return unchanged();
  }
  // A period declared by one track only was never compared on the other: the build is left as it is.
  const primaryPeriods = new Set(infos[primaryIndex].entries.map((entry) => entry.periodIndex));
  for (let t = 0; t < tracks.length; t += 1) {
    if (t === primaryIndex || tracks[t].segments.length === 0 || infos[t].entries.length === 0) {
      continue;
    }
    const otherPeriods = new Set(infos[t].entries.map((entry) => entry.periodIndex));
    if (otherPeriods.size !== primaryPeriods.size || [...otherPeriods].some((p) => !primaryPeriods.has(p))) {
      return unchanged();
    }
  }

  const fetched = new Map();
  const loadInit = async (init) => {
    if (fetched.has(init.key)) {
      return fetched.get(init.key);
    }
    let entry;
    try {
      const bytes = await fetchInit(init);
      entry = { bytes, signature: computeInitSignature(bytes) };
    } catch (err) {
      if (signal.aborted || (err && err.message === 'STREAM_TOO_LARGE')) {
        throw err;
      }
      entry = null;
    }
    fetched.set(init.key, entry);
    return entry;
  };
  const compatible = (a, b) => a.init.key === b.init.key
    || sameInitSignature(a.loaded.signature, b.loaded.signature, a.loaded.bytes, b.loaded.bytes);

  try {
    // Group the periods of the primary track by init compatibility, in document order.
    const primary = tracks[primaryIndex];
    const groups = [];
    const groupByPeriod = new Map();
    const orderedEntries = [...infos[primaryIndex].entries].sort((a, b) => a.periodIndex - b.periodIndex);
    for (const entry of orderedEntries) {
      const loaded = await loadInit(entry.init);
      if (!loaded) {
        return unchanged();
      }
      const candidate = { init: entry.init, loaded };
      let group = groups.find((existing) => compatible(existing, candidate));
      if (!group) {
        group = { ...candidate, periods: new Set(), durationSec: 0, firstPeriod: entry.periodIndex };
        groups.push(group);
      }
      group.periods.add(entry.periodIndex);
      groupByPeriod.set(entry.periodIndex, group);
    }
    for (const seg of primary.segments) {
      groupByPeriod.get(seg.periodIndex).durationSec += seg.duration;
    }
    let kept = groups[0];
    for (const group of groups) {
      if (group.durationSec > kept.durationSec) {
        kept = group;
      }
    }

    const dropped = new Set(orderedEntries.map((entry) => entry.periodIndex).filter((p) => !kept.periods.has(p)));
    const references = tracks.map(() => null);
    references[primaryIndex] = kept;
    for (let t = 0; t < tracks.length; t += 1) {
      if (t === primaryIndex || tracks[t].segments.length === 0 || infos[t].entries.length === 0) {
        continue;
      }
      // Both tracks declare the same periods, so the reference period has an init on this track too.
      const referenceEntry = infos[t].entries.find((entry) => entry.periodIndex === kept.firstPeriod);
      const referenceLoaded = await loadInit(referenceEntry.init);
      if (!referenceLoaded) {
        return unchanged();
      }
      const reference = { init: referenceEntry.init, loaded: referenceLoaded };
      for (const entry of infos[t].entries) {
        if (dropped.has(entry.periodIndex)) {
          continue;
        }
        const loaded = await loadInit(entry.init);
        if (!loaded) {
          return unchanged();
        }
        if (!compatible(reference, { init: entry.init, loaded })) {
          dropped.add(entry.periodIndex);
        }
      }
      references[t] = reference;
    }

    const isDropped = (seg) => Number.isInteger(seg.periodIndex) && dropped.has(seg.periodIndex);
    const rebuild = (track) => {
      const t = tracks.indexOf(track);
      const reference = t >= 0 ? references[t] : null;
      return {
        ...track,
        segments: track.segments.filter((seg) => !isDropped(seg)),
        ...(reference
          ? { initSegmentUrl: reference.init.url, initSegmentByteRange: reference.init.byteRange }
          : {})
      };
    };
    const prefetchedInits = new Map();
    for (const reference of references) {
      if (reference) {
        prefetchedInits.set(reference.init.key, reference.loaded.bytes);
      }
    }
    const excludedDurationSec = primary.segments
      .filter(isDropped)
      .reduce((sum, seg) => sum + seg.duration, 0);
    if (dropped.size === 0) {
      return { mediaPlaylist, audioPlaylist, excludedDurationSec: 0, droppedPeriodCount: 0, prefetchedInits };
    }
    return {
      mediaPlaylist: tracks.includes(mediaPlaylist) ? rebuild(mediaPlaylist) : mediaPlaylist,
      audioPlaylist: hasSeparateAudio ? rebuild(audioPlaylist) : audioPlaylist,
      excludedDurationSec,
      droppedPeriodCount: dropped.size,
      prefetchedInits
    };
  } finally {
    // Only the inits handed to the main fetch survive; every other buffer is released here.
    fetched.clear();
  }
}

/**
 * Collects one URL per host not yet sent among the init, period init, segment and key URLs of playlists.
 * Hosts are recorded in sentHosts as they are picked, up to LIMITS.MAX_REFERER_SCOPE_EXTEND_URLS per call.
 * @param {Array<object | null | undefined>} playlists
 * @param {Set<string>} sentHosts
 * @returns {string[]}
 */
function collectRefererScopeUrls(playlists, sentHosts) {
  const urls = [];
  const consider = (url) => {
    if (urls.length >= LIMITS.MAX_REFERER_SCOPE_EXTEND_URLS || typeof url !== 'string' || !isHttpUrl(url)) {
      return;
    }
    let host;
    try {
      host = new URL(url).hostname;
    } catch {
      return;
    }
    if (host && !sentHosts.has(host)) {
      // Marked as sent before the acknowledgement: a host whose request timed out is deliberately not
      // retried (the download proceeds as it did before the scope could be extended).
      sentHosts.add(host);
      urls.push(url);
    }
  };
  for (const playlist of playlists) {
    if (!playlist) {
      continue;
    }
    consider(playlist.initSegmentUrl);
    if (Array.isArray(playlist.periodInits)) {
      for (const entry of playlist.periodInits) {
        consider(entry && entry.initSegmentUrl);
      }
    }
    for (const seg of Array.isArray(playlist.segments) ? playlist.segments : []) {
      consider(seg.url);
      consider(seg.key && seg.key.keyUrl);
    }
  }
  return urls;
}

/**
 * Asks the background to add the hosts of a planned download to the Referer rule of the job. Sends
 * nothing (and waits for nothing) when the job has no request id or every host was already sent. The
 * answer is ignored; a cancel while the request is pending ends the build at once.
 * @param {string | undefined} requestId
 * @param {Array<object | null | undefined>} playlists
 * @param {Set<string>} sentHosts Hosts already sent for this job; updated in place.
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
async function extendRefererScope(requestId, playlists, sentHosts, signal) {
  if (typeof requestId !== 'string' || requestId === '') {
    return;
  }
  const urls = collectRefererScopeUrls(playlists, sentHosts);
  if (urls.length === 0) {
    return;
  }
  throwIfBuildAborted(signal);
  let onAbort;
  const aborted = new Promise((resolve) => {
    onAbort = resolve;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    let pending;
    try {
      pending = Promise.resolve(refererScopeRequester(requestId, urls)).catch(() => null);
    } catch {
      pending = Promise.resolve(null);
    }
    await Promise.race([pending, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  throwIfBuildAborted(signal);
}

/**
 * Muxes segmented fMP4 video and audio buffers (init segment + fragments).
 * @param {Array<ArrayBuffer>} videoBuffers
 * @param {Array<ArrayBuffer>} audioBuffers
 * @returns {{ outputParts: Array<ArrayBuffer | Uint8Array>, outputExtension: string, mimeType: string }}
 */
function tryAssembleFmp4Parts(videoBuffers, audioBuffers) {
  return {
    outputParts: mergeFmp4VideoAndAudioParts(
      videoBuffers[0],
      videoBuffers.slice(1),
      audioBuffers[0],
      audioBuffers.slice(1)
    ),
    outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT,
    mimeType: 'video/mp4'
  };
}

/**
 * Checks whether a buffer begins with an ISO BMFF ftyp or moov box.
 * @param {ArrayBuffer | Uint8Array | undefined} input
 * @returns {boolean}
 */
function looksLikeIsoBmffBuffer(input) {
  if (!input) {
    return false;
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 8) {
    return false;
  }
  const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return boxType === 'ftyp' || boxType === 'styp' || boxType === 'moov';
}

/**
 * Checks whether a buffer begins with WebM EBML header bytes.
 * @param {ArrayBuffer | Uint8Array | undefined} input
 * @returns {boolean}
 */
function looksLikeWebmBuffer(input) {
  if (!input) {
    return false;
  }
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  return bytes.byteLength >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3;
}

/**
 * Transmuxes packed ADTS segments one timeline at a time (a timeline ends at every discontinuity), so
 * each timeline restarts at decode time 0 and can be rebased together with the video timelines.
 * @param {Array<ArrayBuffer | Uint8Array>} audioBuffers
 * @param {Array<number>} discontinuityIndices
 * @returns {{
 *   initSegment: Uint8Array,
 *   dataChunks: Array<Uint8Array>,
 *   parts: Array<Uint8Array>,
 *   timelines: Array<{ start: number, init: Uint8Array | null }>,
 *   timelineRebased: boolean
 * }}
 */
function transmuxAdtsTimelines(audioBuffers, discontinuityIndices) {
  const breaks = new Set(discontinuityIndices);
  const groups = [];
  audioBuffers.forEach((buffer, i) => {
    if (i === 0 || breaks.has(i)) {
      groups.push([]);
    }
    groups[groups.length - 1].push(buffer);
  });
  let initSegment = null;
  let startSequenceNumber = 1;
  const dataChunks = [];
  const timelines = [];
  for (const group of groups) {
    try {
      const parts = transmuxAdtsSegmentsToFmp4Parts(group, { baseMediaDecodeTime: 0, startSequenceNumber });
      timelines.push({ start: dataChunks.length, init: parts.initSegment });
      initSegment = initSegment || parts.initSegment;
      dataChunks.push(...parts.dataChunks);
      startSequenceNumber = parts.nextSequenceNumber;
    } catch (err) {
      if (!err || err.message !== 'TRANSMUX_EMPTY') {
        throw err;
      }
      // A timeline without a decodable ADTS frame keeps its ordinal but has no chunks.
      timelines.push({ start: dataChunks.length, init: null });
    }
  }
  if (!initSegment) {
    throw new Error('TRANSMUX_EMPTY');
  }
  return { initSegment, dataChunks, parts: [initSegment, ...dataChunks], timelines, timelineRebased: false };
}

/**
 * Normalizes separate audio segment buffers (fMP4 init+frags, progressive fMP4, MPEG-TS, or ADTS AAC)
 * into single-track fMP4 `{ initSegment, dataChunks }` ready for muxing.
 * @param {Array<ArrayBuffer | Uint8Array>} audioBuffers
 * @param {boolean} hasInitAudio
 * @param {Array<number>} [audioDiscontinuityIndices=[]]
 * @param {{ deferTimelineRebase?: boolean }} [options] With `deferTimelineRebase` a result that has
 *   timelines is returned unshifted; the caller must pass it to `rebaseTimelinesTogether`.
 * @returns {{ initSegment: Uint8Array, dataChunks: Array<Uint8Array> } | null}
 */
function resolveAudioTransmuxedParts(
  audioBuffers,
  hasInitAudio,
  audioDiscontinuityIndices = [],
  { deferTimelineRebase = false } = {}
) {
  if (!Array.isArray(audioBuffers) || audioBuffers.length === 0) {
    return null;
  }
  if (looksLikeWebmBuffer(audioBuffers[0])) {
    const opusFmp4 = transmuxWebmOpusToFmp4Parts(audioBuffers);
    return { initSegment: opusFmp4.initSegment, dataChunks: opusFmp4.dataChunks };
  }
  if (hasInitAudio && audioBuffers.length > 1) {
    return {
      initSegment: audioBuffers[0] instanceof Uint8Array ? audioBuffers[0] : new Uint8Array(audioBuffers[0]),
      dataChunks: audioBuffers.slice(1)
    };
  }
  if (looksLikeIsoBmffBuffer(audioBuffers[0])) {
    const mergedBuf = audioBuffers.length === 1
      ? audioBuffers[0]
      : concatUint8Arrays(audioBuffers.map((b) => (b instanceof Uint8Array ? b : new Uint8Array(b))));
    const split = splitFmp4InitAndFragments(mergedBuf);
    if (split.fragments.length > 0) {
      return { initSegment: split.initSegment, dataChunks: split.fragments };
    }
  }
  if (looksLikeAdtsAudio(audioBuffers[0])) {
    const hasBreaks = audioDiscontinuityIndices.some((i) => i > 0 && i < audioBuffers.length);
    if (deferTimelineRebase && hasBreaks) {
      return transmuxAdtsTimelines(audioBuffers, audioDiscontinuityIndices);
    }
    const adtsParts = transmuxAdtsSegmentsToFmp4Parts(audioBuffers);
    return { initSegment: adtsParts.initSegment, dataChunks: adtsParts.dataChunks };
  }
  try {
    const tsParts = transmuxTsSegmentsToMp4Parts(audioBuffers, undefined, {
      discontinuityIndices: audioDiscontinuityIndices,
      deferTimelineRebase
    });
    if (tsParts.initSegment && tsParts.dataChunks.length > 0) {
      return tsParts;
    }
  } catch {
    if (looksLikeAdtsAudio(audioBuffers[0])) {
      const adtsParts = transmuxAdtsSegmentsToFmp4Parts(audioBuffers);
      return { initSegment: adtsParts.initSegment, dataChunks: adtsParts.dataChunks };
    }
  }
  return null;
}

/**
 * Attempts to split and mux progressive single-file fMP4 video and audio (fMP4 or ADTS) streams.
 * @param {Array<ArrayBuffer | Uint8Array>} videoBuffers
 * @param {Array<ArrayBuffer | Uint8Array>} audioBuffers
 * @returns {{ outputParts: Array<ArrayBuffer | Uint8Array>, outputExtension: string, mimeType: string } | null}
 */
function tryAssembleProgressiveParts(videoBuffers, audioBuffers) {
  try {
    const videoSplit = splitFmp4InitAndFragments(videoBuffers[0]);
    if (
      hasAudioTrackInInit(videoSplit.initSegment) ||
      countTracksInInit(videoSplit.initSegment) === 0 ||
      videoSplit.fragments.length === 0
    ) {
      return null;
    }
    const audioResolved = resolveAudioTransmuxedParts(audioBuffers, false);
    if (
      audioResolved &&
      audioResolved.initSegment &&
      countTracksInInit(audioResolved.initSegment) >= 1 &&
      audioResolved.dataChunks.length > 0
    ) {
      return {
        outputParts: mergeFmp4VideoAndAudioParts(
          videoSplit.initSegment,
          videoSplit.fragments,
          audioResolved.initSegment,
          audioResolved.dataChunks
        ),
        outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT,
        mimeType: 'video/mp4'
      };
    }
  } catch {
    // Fall back to video-only buffer when progressive stream is not fragmented MP4
  }
  return null;
}

/**
 * Reads the EBML DocType of a WebM or Matroska buffer.
 * @param {ArrayBuffer | Uint8Array | Array<ArrayBuffer | Uint8Array>} input
 * @returns {string} Lowercase DocType, or an empty string when it cannot be read.
 */
function readEbmlDocType(input) {
  try {
    const first = Array.isArray(input) ? input[0] : input;
    const bytes = first instanceof Uint8Array ? first : new Uint8Array(first);
    const header = parseEbmlElements(bytes).find((el) => el.id === EBML_ID_HEADER);
    const docType = header && parseEbmlElements(header.data).find((el) => el.id === EBML_ID_DOC_TYPE);
    return docType ? String.fromCharCode(...docType.data).replace(/\0+$/, '').toLowerCase() : '';
  } catch {
    return '';
  }
}

/**
 * Picks the container extension and mime for a progressive EBML video from its DocType.
 * @param {ArrayBuffer | Uint8Array | Array<ArrayBuffer | Uint8Array>} input
 * @returns {{ outputExtension: string, mimeType: string }}
 */
function resolveEbmlOutputType(input) {
  return readEbmlDocType(input) === EBML_DOC_TYPE_MATROSKA
    ? { outputExtension: DEFAULT_FILENAMES.MKV_EXT, mimeType: MATROSKA_MIME }
    : { outputExtension: DEFAULT_FILENAMES.WEBM_EXT, mimeType: WEBM_VIDEO_MIME };
}

/**
 * Reports whether a WebM or Matroska buffer declares an audio TrackEntry.
 * @param {ArrayBuffer | Uint8Array | Array<ArrayBuffer | Uint8Array>} input
 * @returns {boolean | null} null when the track list cannot be parsed.
 */
function webmHasAudioTrack(input) {
  try {
    return splitWebmInitAndClusters(input).trackEntries.some((entry) => {
      const typeEl = parseEbmlElements(entry.data).find((el) => el.id === EBML_ID_TRACK_TYPE);
      return Boolean(typeEl) && readUintPayload(typeEl.data, 0, typeEl.data.byteLength) === EBML_TRACK_TYPE_AUDIO;
    });
  } catch {
    return null;
  }
}

/**
 * Muxes a progressive single-file WebM video with its separate audio file.
 * WebM audio gives a two-track WebM; fMP4 AAC audio gives a Matroska file. A video that already
 * carries audio is returned untouched.
 * @param {Array<ArrayBuffer | Uint8Array>} videoBuffers
 * @param {Array<ArrayBuffer | Uint8Array>} audioBuffers
 * @returns {{ outputParts: Array<ArrayBuffer | Uint8Array>, outputExtension: string, mimeType: string } | null}
 */
function tryAssembleProgressiveWebmParts(videoBuffers, audioBuffers) {
  if (webmHasAudioTrack(videoBuffers) === true) {
    return { outputParts: videoBuffers, ...resolveEbmlOutputType(videoBuffers) };
  }
  try {
    if (looksLikeWebmBuffer(audioBuffers[0])) {
      return {
        outputParts: mergeWebmVideoAndAudioParts(videoBuffers, audioBuffers),
        ...resolveEbmlOutputType(videoBuffers)
      };
    }
    return {
      outputParts: mergeWebmVideoAndFmp4AacParts(videoBuffers, audioBuffers),
      outputExtension: DEFAULT_FILENAMES.MKV_EXT,
      mimeType: MATROSKA_MIME
    };
  } catch {
    return null;
  }
}

/**
 * Reports whether a progressive video file already carries an audio track.
 * @param {ArrayBuffer | Uint8Array} videoBuffer
 * @returns {boolean | null} null when the container cannot be parsed, so absence is not proven.
 */
function progressiveVideoHasAudio(videoBuffer) {
  try {
    if (looksLikeWebmBuffer(videoBuffer)) {
      return webmHasAudioTrack(videoBuffer);
    }
    const bytes = videoBuffer instanceof Uint8Array ? videoBuffer : new Uint8Array(videoBuffer);
    if (!parseIsoBoxes(bytes).some((box) => box.type === 'moov')) {
      return null;
    }
    return hasAudioTrackInInit(bytes);
  } catch {
    return null;
  }
}

/**
 * Collects zero-based segment indices marked with HLS discontinuity tags.
 * @param {object} playlist
 * @returns {Array<number>}
 */
function collectDiscontinuityIndices(playlist) {
  if (!playlist || !Array.isArray(playlist.segments)) {
    return [];
  }
  const indices = [];
  for (let i = 0; i < playlist.segments.length; i += 1) {
    if (playlist.segments[i] && playlist.segments[i].discontinuity) {
      indices.push(i);
    }
  }
  return indices;
}

/**
 * Transmuxes MPEG-TS segments to MP4 and optionally muxes separate audio tracks.
 * @param {Array<ArrayBuffer>} videoBuffers
 * @param {Array<ArrayBuffer>} audioBuffers
 * @param {boolean} hasAudioBuffers
 * @param {boolean} hasInitAudio
 * @param {Array<number>} [discontinuityIndices=[]]
 * @param {Array<number>} [audioDiscontinuityIndices=[]]
 * @returns {{ outputParts: Array<ArrayBuffer | Uint8Array>, outputExtension: string, mimeType: string } | null}
 */
function tryAssembleTsParts(
  videoBuffers,
  audioBuffers,
  hasAudioBuffers,
  hasInitAudio,
  discontinuityIndices = [],
  audioDiscontinuityIndices = []
) {
  try {
    // The video and the separate audio share one clock: their timelines are rebased together so both
    // tracks start every timeline after a discontinuity at the same time.
    const videoTransmuxed = transmuxTsSegmentsToMp4Parts(videoBuffers, undefined, {
      discontinuityIndices,
      deferTimelineRebase: true
    });
    if (
      hasAudioBuffers &&
      videoTransmuxed.initSegment &&
      !hasAudioTrackInInit(videoTransmuxed.initSegment) &&
      countTracksInInit(videoTransmuxed.initSegment) >= 1
    ) {
      try {
        const audioTransmuxed = resolveAudioTransmuxedParts(
          audioBuffers,
          hasInitAudio,
          audioDiscontinuityIndices,
          { deferTimelineRebase: true }
        );
        if (
          audioTransmuxed &&
          audioTransmuxed.initSegment &&
          countTracksInInit(audioTransmuxed.initSegment) >= 1 &&
          audioTransmuxed.dataChunks.length > 0
        ) {
          rebaseTimelinesTogether([videoTransmuxed, audioTransmuxed]);
          return {
            outputParts: mergeFmp4VideoAndAudioParts(
              videoTransmuxed.initSegment,
              videoTransmuxed.dataChunks,
              audioTransmuxed.initSegment,
              audioTransmuxed.dataChunks
            ),
            outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT,
            mimeType: 'video/mp4'
          };
        }
      } catch {
        // Fall back to transmuxed video-only when separate audio cannot be muxed
      }
    }

    rebaseTimelinesTogether([videoTransmuxed]);
    return {
      outputParts: videoTransmuxed.parts,
      outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT,
      mimeType: 'video/mp4'
    };
  } catch {
    return null;
  }
}

/**
 * Muxes downloaded video and optional audio buffers using zero-copy part arrays where possible.
 * @param {object} mediaPlaylist
 * @param {object | null} audioPlaylist
 * @param {Array<ArrayBuffer>} videoBuffers
 * @param {Array<ArrayBuffer>} audioBuffers
 * @returns {{ outputParts: Array<ArrayBuffer | Uint8Array>, outputExtension: string, mimeType: string }}
 */
function assembleOutputParts(mediaPlaylist, audioPlaylist, videoBuffers, audioBuffers) {
  const hasInitVideo = Boolean(mediaPlaylist.initSegmentUrl && videoBuffers.length > 1);
  const hasInitAudio = Boolean(audioPlaylist && audioPlaylist.initSegmentUrl && audioBuffers.length > 1);
  const hasAudioBuffers = Boolean(audioPlaylist && audioBuffers.length > 0);
  const videoIsWebm = mediaPlaylist.outputExtension === DEFAULT_FILENAMES.WEBM_EXT || mediaPlaylist.mimeType === WEBM_VIDEO_MIME;

  if (videoIsWebm) {
    const audioLooksWebm = hasAudioBuffers && (
      (audioPlaylist && (audioPlaylist.mimeType === 'audio/webm' || audioPlaylist.outputExtension === DEFAULT_FILENAMES.WEBM_EXT)) ||
      looksLikeWebmBuffer(audioBuffers[0])
    );
    if (audioLooksWebm) {
      try {
        return {
          outputParts: mergeWebmVideoAndAudioParts(videoBuffers, audioBuffers),
          outputExtension: DEFAULT_FILENAMES.WEBM_EXT,
          mimeType: WEBM_VIDEO_MIME
        };
      } catch {
        // Fall back to video-only WebM if dual-track EBML headers are malformed
      }
    }
    return {
      outputParts: videoBuffers,
      outputExtension: DEFAULT_FILENAMES.WEBM_EXT,
      mimeType: WEBM_VIDEO_MIME
    };
  }

  if (hasInitVideo && hasAudioBuffers) {
    if (hasInitAudio && !looksLikeWebmBuffer(audioBuffers[0])) {
      return tryAssembleFmp4Parts(videoBuffers, audioBuffers);
    }
    try {
      const audioTransmuxed = resolveAudioTransmuxedParts(
        audioBuffers,
        false,
        collectDiscontinuityIndices(audioPlaylist)
      );
      if (
        audioTransmuxed &&
        audioTransmuxed.initSegment &&
        countTracksInInit(audioTransmuxed.initSegment) >= 1 &&
        audioTransmuxed.dataChunks.length > 0
      ) {
        return {
          outputParts: mergeFmp4VideoAndAudioParts(
            videoBuffers[0],
            videoBuffers.slice(1),
            audioTransmuxed.initSegment,
            audioTransmuxed.dataChunks
          ),
          outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT,
          mimeType: 'video/mp4'
        };
      }
    } catch {
      // Fall through to video-only fMP4 when separate audio cannot be converted
    }
  }

  if (
    mediaPlaylist.isProgressive &&
    hasAudioBuffers &&
    videoBuffers.length === 1
  ) {
    const progressiveResult = looksLikeWebmBuffer(videoBuffers[0])
      ? tryAssembleProgressiveWebmParts(videoBuffers, audioBuffers)
      : tryAssembleProgressiveParts(videoBuffers, audioBuffers);
    if (progressiveResult) {
      return progressiveResult;
    }
    if (mediaPlaylist.requireAudioMerge && progressiveVideoHasAudio(videoBuffers[0]) === false) {
      // A separate audio track was requested but cannot be merged: fail instead of dropping it silently
      throw new Error('MISSING_AUDIO_TRACK');
    }
    if (looksLikeWebmBuffer(videoBuffers[0])) {
      return { outputParts: videoBuffers, ...resolveEbmlOutputType(videoBuffers) };
    }
  }

  if (!mediaPlaylist.initSegmentUrl && !mediaPlaylist.isProgressive) {
    const tsResult = tryAssembleTsParts(
      videoBuffers,
      audioBuffers,
      hasAudioBuffers,
      hasInitAudio,
      collectDiscontinuityIndices(mediaPlaylist),
      collectDiscontinuityIndices(audioPlaylist)
    );
    if (tsResult) {
      return tsResult;
    }
  }

  const outputExtension = mediaPlaylist.outputExtension || DEFAULT_FILENAMES.HLS_TS_EXT;
  const mimeType = outputExtension === DEFAULT_FILENAMES.HLS_FMP4_EXT ? 'video/mp4' : 'video/mp2t';
  return {
    outputParts: videoBuffers,
    outputExtension,
    mimeType
  };
}

/**
 * Assembles audio-only buffers into a standalone audio container (.m4a or .webm).
 * @param {object} audioPlaylist
 * @param {Array<ArrayBuffer>} audioBuffers
 * @returns {{ outputParts: Array<ArrayBuffer | Uint8Array>, outputExtension: string, mimeType: string }}
 */
function assembleAudioOnlyParts(audioPlaylist, audioBuffers) {
  const isWebm = audioPlaylist.mimeType === 'audio/webm' || audioPlaylist.outputExtension === DEFAULT_FILENAMES.WEBM_EXT;
  if (isWebm) {
    return {
      outputParts: audioBuffers,
      outputExtension: DEFAULT_FILENAMES.WEBM_EXT,
      mimeType: 'audio/webm'
    };
  }
  if (!audioPlaylist.initSegmentUrl && !audioPlaylist.isProgressive) {
    try {
      const transmuxed = looksLikeAdtsAudio(audioBuffers[0])
        ? transmuxAdtsSegmentsToFmp4Parts(audioBuffers)
        : transmuxTsSegmentsToMp4Parts(audioBuffers, undefined, {
          discontinuityIndices: collectDiscontinuityIndices(audioPlaylist)
        });
      return {
        outputParts: transmuxed.parts,
        outputExtension: DEFAULT_FILENAMES.AUDIO_M4A_EXT,
        mimeType: 'audio/mp4'
      };
    } catch {
      // Fall back to concatenated fMP4/AAC bytes when TS transmuxer cannot split audio packets
    }
  }
  return {
    outputParts: audioBuffers,
    outputExtension: DEFAULT_FILENAMES.AUDIO_M4A_EXT,
    mimeType: 'audio/mp4'
  };
}

/**
 * Extracts standalone AAC/MP4 audio from a muxed single-playlist fMP4 or MPEG-TS stream.
 * @param {object} mediaPlaylist
 * @param {Array<ArrayBuffer>} videoBuffers
 * @returns {{ outputParts: Array<Uint8Array>, outputExtension: string, mimeType: string }}
 */
function assembleMuxedAudioOnlyParts(mediaPlaylist, videoBuffers) {
  if (mediaPlaylist.outputExtension === DEFAULT_FILENAMES.WEBM_EXT) {
    throw new Error('NO_AUDIO_TRACK');
  }
  if (!mediaPlaylist.initSegmentUrl && !mediaPlaylist.isProgressive) {
    const transmuxed = transmuxTsSegmentsToMp4Parts(videoBuffers, undefined, {
      discontinuityIndices: collectDiscontinuityIndices(mediaPlaylist)
    });
    if (!transmuxed.initSegment) {
      throw new Error('NO_AUDIO_TRACK');
    }
    return {
      outputParts: extractAudioOnlyFromFmp4Parts(transmuxed.initSegment, transmuxed.dataChunks),
      outputExtension: DEFAULT_FILENAMES.AUDIO_M4A_EXT,
      mimeType: 'audio/mp4'
    };
  }
  const split = splitFmp4InitAndFragments(videoBuffers[0]);
  const fragments = [...split.fragments, ...videoBuffers.slice(1)];
  return {
    outputParts: extractAudioOnlyFromFmp4Parts(split.initSegment, fragments),
    outputExtension: DEFAULT_FILENAMES.AUDIO_M4A_EXT,
    mimeType: 'audio/mp4'
  };
}

/**
 * Narrows an MPEG-TS media playlist to the segments overlapping a time window, plus a one-segment margin on each side.
 * Returns the offset of the requested start inside the first kept segment so callers can seek correctly.
 * Non-TS playlists (fMP4, progressive) and playlists without durations are returned unchanged.
 * @param {object} playlist
 * @param {number} startSec
 * @param {number} windowSec
 * @returns {{ playlist: object, startOffsetSec: number }}
 */
function narrowTsPlaylistToWindow(playlist, startSec, windowSec) {
  const isTs = playlist
    && playlist.outputExtension === DEFAULT_FILENAMES.HLS_TS_EXT
    && !playlist.initSegmentUrl
    && !playlist.isProgressive
    && Array.isArray(playlist.segments);
  if (!isTs || !(windowSec > 0)) {
    return { playlist, startOffsetSec: Math.max(0, Number(startSec) || 0) };
  }
  const safeStart = Math.max(0, Number(startSec) || 0);
  const windowEnd = safeStart + windowSec;
  const starts = [];
  let cursor = 0;
  for (const seg of playlist.segments) {
    starts.push(cursor);
    cursor += Math.max(0, Number(seg.duration) || 0);
  }
  if (cursor <= 0) {
    return { playlist, startOffsetSec: safeStart };
  }
  let first = -1;
  let last = -1;
  for (let i = 0; i < playlist.segments.length; i += 1) {
    const segEnd = i + 1 < starts.length ? starts[i + 1] : cursor;
    if (segEnd > safeStart && starts[i] < windowEnd) {
      if (first < 0) {
        first = i;
      }
      last = i;
    }
  }
  if (first < 0) {
    return { playlist, startOffsetSec: safeStart };
  }
  const from = Math.max(0, first - 1);
  const to = Math.min(playlist.segments.length - 1, last + 1);
  return {
    playlist: { ...playlist, segments: playlist.segments.slice(from, to + 1) },
    startOffsetSec: Math.max(0, safeStart - starts[from])
  };
}

/**
 * @param {...(object | null | undefined)} playlists
 * @returns {boolean} True when one of the playlists had its segment list cut at the parser limit.
 */
function hasTruncatedPlaylist(...playlists) {
  return playlists.some((playlist) => Boolean(playlist) && playlist.segmentsTruncated === true);
}

/**
 * Segment counts to keep per track when the size cap hit inside a segment batch. Each track keeps what it
 * had before the batch plus the same number of segments of that batch on both tracks (the shorter prefix
 * of the tracks that had segments in the batch), so the capped batch never leaves a track longer than the
 * other because of the cap. A track with no segment in the batch keeps what it has.
 * @param {{ preVideo: number, preAudio: number, videoPending: number, audioPending: number }} batch
 * @param {number} videoNow Segments in the video spool after the failed batch.
 * @param {number} audioNow Segments in the audio spool after the failed batch.
 * @returns {{ video: number, audio: number, emptiesTrack: boolean }}
 *   `emptiesTrack` is true when a track that had segments is left with none.
 */
export function computeCapSegmentLimits(batch, videoNow, audioNow) {
  const shared = Math.min(
    batch.videoPending > 0 ? Math.max(0, videoNow - batch.preVideo) : Number.POSITIVE_INFINITY,
    batch.audioPending > 0 ? Math.max(0, audioNow - batch.preAudio) : Number.POSITIVE_INFINITY
  );
  const video = batch.videoPending > 0 ? batch.preVideo + shared : videoNow;
  const audio = batch.audioPending > 0 ? batch.preAudio + shared : audioNow;
  return {
    video,
    audio,
    emptiesTrack: (videoNow > 0 && video === 0) || (audioNow > 0 && audio === 0)
  };
}

const LIVE_DASH_NO_PERIOD_KEY = 'period:none';

/**
 * Stable identity of the Period of a DASH segment: its Period key (id or start) when the parser found
 * one, else its index in the manifest, which shifts when old Periods leave a live manifest.
 * @param {{ periodKey?: string, periodIndex?: number }} segment
 * @returns {string}
 */
function livePeriodKeyOf(segment) {
  if (segment && segment.periodKey) {
    return segment.periodKey;
  }
  return segment && Number.isInteger(segment.periodIndex) ? `period:index:${segment.periodIndex}` : LIVE_DASH_NO_PERIOD_KEY;
}

/**
 * Narrows a live DASH playlist to the one Period that is recorded. With no recorded Period yet, the
 * live-edge (last) Period is chosen. Segments of older Periods are dropped, and the init segment of the
 * recorded Period replaces the one of the merged chain. A Period that follows the recorded one sets
 * `newerPeriodSeen`, so the recording can stop after the recorded Period's segments of this poll.
 * Without stable Period keys the index cannot be trusted across polls: once a Period is recorded, any
 * poll that spans several Periods is reported as newer and contributes no segment.
 * @param {object | null} playlist
 * @param {string | null} recordedKey
 * @returns {{ playlist: object | null, recordedKey: string | null, newerPeriodSeen: boolean }}
 */
export function selectLiveDashPeriod(playlist, recordedKey) {
  if (!playlist || !Array.isArray(playlist.segments) || playlist.segments.length === 0) {
    return { playlist, recordedKey, newerPeriodSeen: false };
  }
  const order = [];
  for (const segment of playlist.segments) {
    const key = livePeriodKeyOf(segment);
    if (!order.includes(key)) {
      order.push(key);
    }
  }
  if (order.length === 1 && (recordedKey === null || recordedKey === order[0])) {
    return { playlist, recordedKey: order[0], newerPeriodSeen: false };
  }
  const stable = playlist.segments.every((segment) => Boolean(segment && segment.periodKey));
  if (recordedKey !== null && !stable) {
    return { playlist: { ...playlist, segments: [] }, recordedKey, newerPeriodSeen: true };
  }
  const key = recordedKey === null ? order[order.length - 1] : recordedKey;
  const position = order.indexOf(key);
  const newerPeriodSeen = position < 0 || position < order.length - 1;
  const narrowed = { ...playlist, segments: playlist.segments.filter((segment) => livePeriodKeyOf(segment) === key) };
  const init = Array.isArray(playlist.periodInits)
    ? playlist.periodInits.find((entry) => (
      (entry.periodKey || (Number.isInteger(entry.periodIndex) ? `period:index:${entry.periodIndex}` : LIVE_DASH_NO_PERIOD_KEY)) === key
    ))
    : null;
  if (init) {
    narrowed.initSegmentUrl = init.initSegmentUrl;
    if (init.initSegmentByteRange) {
      narrowed.initSegmentByteRange = init.initSegmentByteRange;
    } else {
      delete narrowed.initSegmentByteRange;
    }
  }
  return { playlist: narrowed, recordedKey: key, newerPeriodSeen };
}

/**
 * Tells whether the segments of a playlist belong to more than one DASH period. HLS playlists carry
 * no periodIndex, so they never span several periods.
 * @param {{ segments?: Array<{ periodIndex?: number }> } | null | undefined} playlist
 * @returns {boolean}
 */
export function spansMultiplePeriods(playlist) {
  if (!playlist || !Array.isArray(playlist.segments)) {
    return false;
  }
  const periods = new Set();
  for (const segment of playlist.segments) {
    if (segment && Number.isInteger(segment.periodIndex)) {
      periods.add(segment.periodIndex);
    }
  }
  return periods.size > 1;
}

/**
 * Closes the decode-time gaps between the kept periods (holes left by dropped periods, or a timeline
 * that restarts in a later period), in place, on the buffers that are muxed next.
 * Every fetched track must be an fMP4 track with an init (a WebM track, a track without init, or a
 * missing buffer leaves everything as it is), because a track left out would lose sync with the
 * shifted ones. The first track given is the primary one.
 * @param {Array<{ playlist: object, buffers: Array<ArrayBuffer | Uint8Array | undefined> }>} tracks
 * @returns {{ applied: boolean }}
 */
function closePeriodGapsInBuffers(tracks) {
  const toView = (buffer) => (buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer));
  const inputs = [];
  for (const { playlist, buffers } of tracks) {
    const isWebm = playlist.outputExtension === DEFAULT_FILENAMES.WEBM_EXT
      || playlist.mimeType === WEBM_VIDEO_MIME
      || playlist.mimeType === 'audio/webm';
    if (
      isWebm
      || !playlist.initSegmentUrl
      || !Array.isArray(playlist.segments)
      || buffers.length !== playlist.segments.length + 1
      || buffers.some((buffer) => !buffer)
    ) {
      return { applied: false };
    }
    inputs.push({
      init: toView(buffers[0]),
      segments: buffers.slice(1).map(toView),
      periodIndices: playlist.segments.map((segment) => segment.periodIndex)
    });
  }
  if (inputs.length === 0) {
    return { applied: false };
  }
  return closeKeptPeriodGaps(inputs);
}

/**
 * Fetches an HLS or DASH stream, muxes segments into a Blob URL, and enforces caps/cancellation.
 * @param {{ playlistUrl: string, originalUrl: string, requestId: string, concurrency?: number, qualityPreference?: string, audioUrl?: string, audioOnly?: boolean }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number }>}
 */
async function buildStreamBlob(payload) {
  const { playlistUrl, originalUrl, requestId } = payload;
  if (!isHttpUrl(originalUrl) || !isHttpUrl(playlistUrl)) {
    throw new Error('INVALID_URL');
  }

  const concurrency = clampInteger(
    payload.concurrency,
    LIMITS.HLS_FETCH_CONCURRENCY,
    LIMITS.MIN_HLS_CONCURRENCY,
    LIMITS.MAX_HLS_CONCURRENCY
  );
  const qualityPreference = payload.qualityPreference || QUALITY_PREFERENCES.BEST;
  const preferredAudioUrl = typeof payload.audioUrl === 'string' ? payload.audioUrl : '';
  const audioOnly = Boolean(payload.audioOnly);
  const skipAudio = Boolean(payload.skipAudio) && !audioOnly;
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);

  const fullBodyCache = new Map();
  const keyCacheByUrl = new Map();
  const byteTracker = { bytes: 0 };

  try {
    const resolvedPlan = payload.progressiveMux && isHttpUrl(preferredAudioUrl)
      ? {
          mediaPlaylist: {
            isProgressive: true,
            requireAudioMerge: true,
            initSegmentUrl: null,
            initSegmentByteRange: null,
            outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT,
            segments: [{ url: originalUrl, duration: 0, byteRange: null, sequenceNumber: 0, discontinuity: false, key: null }]
          },
          audioPlaylist: {
            isProgressive: true,
            initSegmentUrl: null,
            initSegmentByteRange: null,
            outputExtension: DEFAULT_FILENAMES.AUDIO_M4A_EXT,
            segments: [{ url: preferredAudioUrl, duration: 0, byteRange: null, sequenceNumber: 0, discontinuity: false, key: null }]
          }
        }
      : await resolveStreamPlan(
          originalUrl,
          playlistUrl,
          qualityPreference,
          buildController.signal,
          preferredAudioUrl,
          { variantTarget: payload.variantTarget, skipAudio }
        );
    let mediaPlaylist = resolvedPlan.mediaPlaylist;
    let audioPlaylist = skipAudio ? null : resolvedPlan.audioPlaylist;
    let startOffsetSec = 0;
    if (payload.segmentWindow) {
      const narrowed = narrowTsPlaylistToWindow(
        mediaPlaylist,
        payload.segmentWindow.startSec,
        payload.segmentWindow.durationSec
      );
      mediaPlaylist = narrowed.playlist;
      startOffsetSec = narrowed.startOffsetSec;
    }
    const hasSeparateAudio = Boolean(
      audioPlaylist && Array.isArray(audioPlaylist.segments) && audioPlaylist.segments.length > 0
    );
    if (!hasSeparateAudio && mediaPlaylist.segments.length === 0) {
      throw new Error('EMPTY_PLAYLIST');
    }

    // The Referer rule must cover every host before the first fetch below, period inits included.
    await extendRefererScope(
      requestId,
      [audioOnly && hasSeparateAudio ? null : mediaPlaylist, hasSeparateAudio ? audioPlaylist : null],
      new Set(),
      buildController.signal
    );

    // Periods whose init differs from the first one cannot share the file: the plan is cut before the
    // requests are built (the segment window only narrows MPEG-TS playlists, which have no periods).
    // Inits are fetched against a scratch tracker seeded with the current total, so the size cap and the
    // abort signal still apply. The real tracker then takes the scratch total: a body that stays in
    // use (a cached full 200 answer, or a prefetched init) is charged as without the filter, and a
    // later slice of a cached body costs nothing. The inits of dropped periods stay counted (the
    // conservative form: the cap may over-count them, it never under-counts).
    const initScratchTracker = { bytes: byteTracker.bytes };
    const periodFilter = await dropIncompatibleDashPeriods({
      mediaPlaylist,
      audioPlaylist,
      audioOnly,
      signal: buildController.signal,
      fetchInit: (init) => fetchSegmentBuffer(
        init.url,
        init.byteRange,
        buildController.signal,
        fullBodyCache,
        initScratchTracker
      )
    });
    byteTracker.bytes = initScratchTracker.bytes;
    mediaPlaylist = periodFilter.mediaPlaylist;
    audioPlaylist = periodFilter.audioPlaylist;

    const extractFromMuxed = audioOnly && !hasSeparateAudio;
    const videoRequests = audioOnly && hasSeparateAudio ? [] : buildSegmentRequests(mediaPlaylist);
    const shouldFetchAudio = Boolean(hasSeparateAudio);
    const audioRequests = shouldFetchAudio ? buildSegmentRequests(audioPlaylist) : [];
    for (const req of [...videoRequests, ...audioRequests]) {
      if (req.isInit) {
        // An init already fetched to compare periods is reused instead of fetched again.
        req.prefetched = periodFilter.prefetchedInits.get(buildSegmentKey(req)) || null;
      }
    }

    let completed = 0;
    const total = videoRequests.length + audioRequests.length;
    notifyProgress(requestId, originalUrl, completed, total);

    const fetchTracked = async (req) => {
      try {
        const rawBuf = req.prefetched || await fetchSegmentBuffer(
          req.url,
          req.byteRange,
          buildController.signal,
          fullBodyCache,
          byteTracker
        );
        req.prefetched = null;
        const buf = await maybeDecryptSegment(
          rawBuf,
          req,
          keyCacheByUrl,
          buildController.signal
        );
        completed += 1;
        notifyProgress(requestId, originalUrl, completed, total);
        return buf;
      } catch (err) {
        if (err && err.message === 'STREAM_TOO_LARGE' && !buildController.signal.aborted) {
          buildController.abort('STREAM_TOO_LARGE');
        }
        throw err;
      }
    };

    const videoBuffers = videoRequests.length > 0
      ? await mapWithConcurrency(
          videoRequests,
          concurrency,
          buildController.signal,
          fetchTracked
        )
      : [];
    const audioBuffers = audioRequests.length > 0
      ? await mapWithConcurrency(audioRequests, concurrency, buildController.signal, fetchTracked)
      : [];

    if (buildController.signal.aborted && buildController.signal.reason === CANCEL_REASON) {
      throw new Error(CANCEL_REASON);
    }

    const gapReferencePlaylist = videoRequests.length > 0 ? mediaPlaylist : audioPlaylist;
    if (spansMultiplePeriods(gapReferencePlaylist) && !extractFromMuxed) {
      // The kept periods keep their own timestamps (holes left by dropped periods, or a timeline that
      // restarts in a later period): make the decode times continuous, before any muxing reads the
      // buffers. Anything doubtful leaves the build exactly as it was.
      const gapTracks = [];
      if (videoRequests.length > 0) {
        gapTracks.push({ playlist: mediaPlaylist, buffers: videoBuffers });
      }
      if (shouldFetchAudio) {
        gapTracks.push({ playlist: audioPlaylist, buffers: audioBuffers });
      }
      closePeriodGapsInBuffers(gapTracks);
    }

    let assembled;
    if (extractFromMuxed) {
      assembled = assembleMuxedAudioOnlyParts(mediaPlaylist, videoBuffers);
    } else if (audioOnly) {
      assembled = assembleAudioOnlyParts(audioPlaylist, audioBuffers);
    } else {
      assembled = assembleOutputParts(
        mediaPlaylist,
        audioPlaylist,
        videoBuffers,
        audioBuffers
      );
    }
    const { outputParts, outputExtension, mimeType } = assembled;

    let finalBlob;
    let finalExtension = outputExtension;
    if (
      audioOnly
      && (payload.audioFormat === AUDIO_EXPORT_FORMATS.WAV || payload.audioFormat === AUDIO_EXPORT_FORMATS.OPUS)
    ) {
      const decodedResult = await decodeMediaPartsToAudioBlob(outputParts, payload.audioFormat, {
        durationHintSec: sumPlaylistDurationSec(hasSeparateAudio ? audioPlaylist : mediaPlaylist)
      });
      finalBlob = decodedResult.blob;
      finalExtension = decodedResult.extension;
    } else {
      finalBlob = new Blob(outputParts, { type: mimeType });
    }
    videoBuffers.length = 0;
    audioBuffers.length = 0;
    outputParts.length = 0;
    fullBodyCache.clear();
    keyCacheByUrl.clear();

    const blobUrl = URL.createObjectURL(finalBlob);
    activeBlobUrls.add(blobUrl);

    return {
      blobUrl,
      outputExtension: finalExtension,
      byteLength: finalBlob.size,
      ...(payload.segmentWindow ? { startOffsetSec } : {}),
      ...(hasTruncatedPlaylist(videoRequests.length > 0 ? mediaPlaylist : null, shouldFetchAudio ? audioPlaylist : null)
        ? { segmentsTruncated: true }
        : {}),
      ...(periodFilter.excludedDurationSec >= LIMITS.MIN_REPORTED_EXCLUDED_DURATION_SEC
        ? { excludedDurationSec: periodFilter.excludedDurationSec }
        : {})
    };
  } finally {
    fullBodyCache.clear();
    keyCacheByUrl.clear();
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

/**
 * Creates an AbortController that follows a parent signal (same reason) and can also be aborted on its own.
 * @param {AbortSignal} parentSignal
 * @returns {{ controller: AbortController, dispose: () => void }}
 */
function createLinkedAbortController(parentSignal) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  return { controller, dispose: () => parentSignal.removeEventListener('abort', onParentAbort) };
}

/**
 * Asks a live recorder to stop: wakes its poll wait and cuts the in-flight video segment fetches
 * when the recorder armed that (only once segments are recorded).
 * @param {{ stopped: boolean, wakeUp: Function | null, abortInFlight?: Function | null }} recorder
 */
function requestLiveRecorderStop(recorder) {
  recorder.stopped = true;
  if (typeof recorder.wakeUp === 'function') {
    recorder.wakeUp();
  }
  if (typeof recorder.abortInFlight === 'function') {
    recorder.abortInFlight();
  }
}

/**
 * Sums the segment durations of a playlist, in seconds (0 when unknown).
 * @param {{ segments?: Array<{ duration?: number }> } | null} playlist
 * @returns {number}
 */
function sumPlaylistDurationSec(playlist) {
  if (!playlist || !Array.isArray(playlist.segments)) {
    return 0;
  }
  return playlist.segments.reduce((sum, seg) => sum + Math.max(0, Number(seg && seg.duration) || 0), 0);
}

/**
 * Waits for the next live HLS playlist poll unless stopped or cancelled earlier.
 * @param {number} delayMs
 * @param {{ stopped: boolean, wakeUp: Function | null }} recorderState
 * @param {AbortSignal} cancelSignal
 * @returns {Promise<void>}
 */
function waitForLivePollDelay(delayMs, recorderState, cancelSignal) {
  if (recorderState.stopped || (cancelSignal && cancelSignal.aborted)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      recorderState.wakeUp = null;
      if (cancelSignal && typeof cancelSignal.removeEventListener === 'function') {
        cancelSignal.removeEventListener('abort', finish);
      }
      resolve();
    };
    recorderState.wakeUp = finish;
    if (cancelSignal && typeof cancelSignal.addEventListener === 'function') {
      cancelSignal.addEventListener('abort', finish, { once: true });
    }
    timer = setTimeout(finish, delayMs);
  });
}

/** Tags a failure raised while writing to a live spool: the disk is unusable, retrying cannot help. */
const SPOOL_FAILURE_TAG = Symbol('liveSpoolFailure');
/** Tags a raw network failure (a bare TypeError rejected by fetch, which fetch_utils lets through unwrapped). */
const NETWORK_FAILURE_TAG = Symbol('liveNetworkFailure');
/** Abort reason of the per-batch controller that Stop uses to cut in-flight video segment fetches (P-27). */
const LIVE_STOP_ABORT_REASON = 'LIVE_STOP_IN_FLIGHT';
const LIVE_POLL_ACTIONS = Object.freeze({ RETRY: 'retry', STOP_AND_SAVE: 'stop', FAIL: 'fail' });
const LIVE_POLL_RETRYABLE_MESSAGES = new Set(['EMPTY_PLAYLIST', 'INVALID_DASH_MANIFEST', 'FETCH_TIMEOUT']);
const LIVE_POLL_STOP_MESSAGES = new Set(['STREAM_TOO_LARGE', 'ENCRYPTED_STREAM']);
const HTTP_STATUS_ERROR_PATTERN = /^HTTP \d{3}$/;

/**
 * Runs a step that performs network fetches and tags a raw fetch network failure (a TypeError) so a live
 * poll can tell it from a programming error by its origin.
 * @template T
 * @param {() => Promise<T>} step
 * @returns {Promise<T>}
 */
async function runNetworkStep(step) {
  try {
    return await step();
  } catch (err) {
    if (err instanceof TypeError) {
      err[NETWORK_FAILURE_TAG] = true;
    }
    throw err;
  }
}

/**
 * Runs a spool write step and tags any failure as a spool failure.
 * @template T
 * @param {() => Promise<T>} step
 * @returns {Promise<T>}
 */
async function runSpoolStep(step) {
  try {
    return await step();
  } catch (err) {
    if (err && typeof err === 'object') {
      err[SPOOL_FAILURE_TAG] = true;
    }
    throw err;
  }
}

/**
 * Decides what a live recording does with an error raised by a poll after segments were recorded.
 * Spool write failures fail the recording (the spool is unusable); encryption and size-cap errors stop
 * and save; HTTP status errors, timeouts, raw network failures, empty playlists and unparsable manifests
 * are transient and retried; anything else is unknown and stops and saves at once.
 * @param {unknown} err
 * @returns {string} one of LIVE_POLL_ACTIONS
 */
function classifyLivePollError(err) {
  if (err && typeof err === 'object' && err[SPOOL_FAILURE_TAG]) {
    return LIVE_POLL_ACTIONS.FAIL;
  }
  const message = err && typeof err.message === 'string' ? err.message : '';
  if (LIVE_POLL_STOP_MESSAGES.has(message)) {
    return LIVE_POLL_ACTIONS.STOP_AND_SAVE;
  }
  if (
    LIVE_POLL_RETRYABLE_MESSAGES.has(message)
    || HTTP_STATUS_ERROR_PATTERN.test(message)
    || (err && typeof err === 'object' && err[NETWORK_FAILURE_TAG])
  ) {
    return LIVE_POLL_ACTIONS.RETRY;
  }
  return LIVE_POLL_ACTIONS.STOP_AND_SAVE;
}

/**
 * Builds the dedupe key of a playlist segment (URL plus byte range).
 * @param {{ url: string, byteRange?: { offset: number, length: number } | null }} seg
 * @returns {string}
 */
function buildSegmentKey(seg) {
  const br = seg.byteRange ? `${seg.byteRange.offset}-${seg.byteRange.length}` : '';
  return `${seg.url}#${br}`;
}

/**
 * Lists the playlist segments that were not recorded yet, in playlist order.
 * A segment is flagged as a discontinuity when it carries EXT-X-DISCONTINUITY, or when its
 * discontinuity sequence is higher than the previous segment's: that catches a tag that slid out of
 * the playlist window before the recorder fetched the segment it was attached to. The previous
 * segment is the previous pending one, or the last recorded one (trackState) for the first.
 * A null sequence (playlist without EXT-X-DISCONTINUITY-SEQUENCE) never flags and resets the
 * baseline to null, so no break is ever invented.
 * @param {object} playlist
 * @param {Set<string>} seenKeys
 * @param {{ lastDiscontinuitySequence: number | null }} trackState
 * @returns {Array<{ key: string, discontinuity: boolean, discontinuitySequence: number | null, req: object }>}
 */
function collectPendingSegments(playlist, seenKeys, trackState) {
  const pending = [];
  if (!playlist || !Array.isArray(playlist.segments)) {
    return pending;
  }
  let baseline = trackState ? trackState.lastDiscontinuitySequence : null;
  for (let i = 0; i < playlist.segments.length; i += 1) {
    const seg = playlist.segments[i];
    const key = buildSegmentKey(seg);
    if (seenKeys.has(key)) {
      continue;
    }
    const dsn = Number.isFinite(seg.discontinuitySequence) ? seg.discontinuitySequence : null;
    const slidOutBreak = dsn !== null && Number.isFinite(baseline) && dsn > baseline;
    baseline = dsn;
    pending.push({
      key,
      discontinuity: Boolean(seg.discontinuity) || slidOutBreak,
      discontinuitySequence: dsn,
      req: {
        url: seg.url,
        byteRange: seg.byteRange || null,
        key: seg.key || null,
        sequenceNumber: Number.isFinite(seg.sequenceNumber) ? seg.sequenceNumber : i
      }
    });
  }
  return pending;
}

/**
 * Aligns the start of a live video track and its separate audio track after the two playlist fetches
 * of the first poll. They are fetched one after the other, so the packager may publish one segment in
 * between and the windows then start one segment apart; pairing tracks by index would offset the audio
 * for the whole file. The skew a race can produce is exactly one segment, so the leading segment of the
 * track that starts earlier is dropped only when every condition holds: both first segments carry a
 * sequence number and those numbers differ by exactly one, the windows have the same segment count, the
 * playlists declare the same target duration, and the first segments have the same duration. Two
 * renditions that merely number their segments from different counters fail these checks and are left
 * untouched. The dropped segment is added to the seen keys so it is never recorded while it stays in the
 * window; no sequence filter outlives the first poll.
 * @param {object} videoPlaylist
 * @param {object} audioPlaylist
 * @param {Set<string>} seenVideoKeys
 * @param {Set<string>} seenAudioKeys
 * @returns {void}
 */
function alignTrackStartSequences(videoPlaylist, audioPlaylist, seenVideoKeys, seenAudioKeys) {
  const videoSegments = videoPlaylist && Array.isArray(videoPlaylist.segments) ? videoPlaylist.segments : [];
  const audioSegments = audioPlaylist && Array.isArray(audioPlaylist.segments) ? audioPlaylist.segments : [];
  if (videoSegments.length === 0 || videoSegments.length !== audioSegments.length) {
    return;
  }
  const videoFirst = videoSegments[0];
  const audioFirst = audioSegments[0];
  if (!Number.isFinite(videoFirst.sequenceNumber) || !Number.isFinite(audioFirst.sequenceNumber)) {
    return;
  }
  if (Math.abs(videoFirst.sequenceNumber - audioFirst.sequenceNumber) !== LIMITS.LIVE_TRACK_SKEW_SEGMENTS) {
    return;
  }
  if (!Number.isFinite(videoPlaylist.targetDurationSec) || videoPlaylist.targetDurationSec !== audioPlaylist.targetDurationSec) {
    return;
  }
  if (Math.abs((videoFirst.duration || 0) - (audioFirst.duration || 0)) > LIMITS.LIVE_TRACK_DURATION_TOLERANCE_SEC) {
    return;
  }
  if (videoFirst.sequenceNumber < audioFirst.sequenceNumber) {
    seenVideoKeys.add(buildSegmentKey(videoFirst));
  } else {
    seenAudioKeys.add(buildSegmentKey(audioFirst));
  }
}

/**
 * Fetches the init segment of a live track once and writes it first into the track spool.
 * @param {object} playlist
 * @param {{ initLoaded: boolean }} initState
 * @param {object} spool
 * @param {object} fetchContext
 * @returns {Promise<void>}
 */
async function spoolTrackInitSegment(playlist, initState, spool, fetchContext) {
  if (!playlist || !playlist.initSegmentUrl || initState.initLoaded) {
    return;
  }
  const initBuf = await runNetworkStep(() => fetchSegmentBuffer(
    playlist.initSegmentUrl,
    playlist.initSegmentByteRange || null,
    fetchContext.cancelSignal,
    fetchContext.fullBodyCache,
    { bytes: fetchContext.getSpooledBytes() },
    fetchContext.maxBytes
  ));
  await runSpoolStep(() => spool.appendInit(initBuf));
  initState.initLoaded = true;
}

/**
 * Fetches one ordered batch of unseen segments and appends it to the track spool before marking
 * its keys as seen, so retained heap stays bounded to one batch and a failed batch is retried.
 * The fetch byte tracker starts from the bytes already spooled, so the memory cap guard applies to
 * the whole recording.
 * The track state records the discontinuity sequence of each appended segment, so a failed batch
 * leaves it untouched and the retry flags the same breaks.
 * When a segment hits the byte cap, the in-order prefix of the segments fetched before the first
 * missing one is still appended (and marked as seen), then STREAM_TOO_LARGE is rethrown so the recording
 * is saved and stops: the last batch is not dropped as a whole.
 * @param {Array<{ key: string, discontinuity: boolean, discontinuitySequence: number | null, req: object }>} batch
 * @param {Set<string>} seenKeys
 * @param {{ lastDiscontinuitySequence: number | null }} trackState
 * @param {object} spool
 * @param {object} fetchContext
 * @returns {Promise<void>}
 */
async function spoolPendingBatch(batch, seenKeys, trackState, spool, fetchContext) {
  if (batch.length === 0) {
    return;
  }
  const byteTracker = { bytes: fetchContext.getSpooledBytes() };
  let capError = null;
  try {
    const buffers = await mapWithConcurrency(
      batch,
      batch.length,
      fetchContext.cancelSignal,
      async (entry) => {
        try {
          return await runNetworkStep(async () => {
            const rawBuf = await fetchSegmentBuffer(
              entry.req.url,
              entry.req.byteRange,
              fetchContext.cancelSignal,
              fetchContext.fullBodyCache,
              byteTracker,
              fetchContext.maxBytes
            );
            return maybeDecryptSegment(rawBuf, entry.req, fetchContext.keyCacheByUrl, fetchContext.cancelSignal);
          });
        } catch (err) {
          if (err && err.message === 'STREAM_TOO_LARGE') {
            // Keep the sibling fetches: the segments before the first capped one are still spooled below.
            capError = capError || err;
            return null;
          }
          throw err;
        }
      }
    );
    for (let i = 0; i < batch.length; i += 1) {
      if (!buffers[i]) {
        // The pool stopped early because the build was aborted: do not mark unfetched segments as seen.
        break;
      }
      await runSpoolStep(() => spool.appendSegment(buffers[i], { discontinuity: batch[i].discontinuity }));
      seenKeys.add(batch[i].key);
      trackState.lastDiscontinuitySequence = batch[i].discontinuitySequence ?? null;
      buffers[i] = null;
    }
    if (capError) {
      throw capError;
    }
  } finally {
    fetchContext.fullBodyCache.clear();
  }
}

/**
 * Records a live HLS stream (DVR mode) until stopped, ended, or reaching buffer cap, then exports MP4.
 * Segments are spooled to disk batch by batch while recording, and Stop & Save streams them through
 * the muxers into the output file, so memory stays bounded to a few segments at any time.
 * A finite `maxBufferBytes` (internal field) can only lower `LIMITS.MAX_HLS_BUFFER_BYTES`, never raise it.
 * Without it, a recording whose video spool is on disk may grow up to a share of the free storage quota
 * (see `resolveLiveSpoolCapBytes`); an audio spool in memory brings the cap back to the memory cap.
 * @param {{ playlistUrl: string, originalUrl: string, requestId: string, concurrency?: number, qualityPreference?: string, audioUrl?: string, pollIntervalMs?: number, maxBufferBytes?: number }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number, liveEndReason?: string, liveCapBytes?: number, segmentsTruncated?: true }>}
 *   `liveEndReason` is set only when the recorder itself ended the recording (size cap, failed polls or a multi-period DASH stream);
 *   `liveCapBytes` then carries the size cap that was in force when the reason is the size cap.
 */
async function recordLiveHlsBlob(payload) {
  const { playlistUrl, originalUrl, requestId } = payload;
  if (!isHttpUrl(originalUrl) || !isHttpUrl(playlistUrl)) {
    throw new Error('INVALID_URL');
  }

  const concurrency = clampInteger(
    payload.concurrency,
    LIMITS.HLS_FETCH_CONCURRENCY,
    LIMITS.MIN_HLS_CONCURRENCY,
    LIMITS.MAX_HLS_CONCURRENCY
  );
  const hasExplicitCap = Number.isFinite(payload.maxBufferBytes);
  const maxSpoolBytes = clampInteger(
    payload.maxBufferBytes,
    LIMITS.MAX_HLS_BUFFER_BYTES,
    LIMITS.MIN_LIVE_BUFFER_CAP_BYTES,
    LIMITS.MAX_HLS_BUFFER_BYTES
  );
  const qualityPreference = payload.qualityPreference || QUALITY_PREFERENCES.BEST;
  const preferredAudioUrl = typeof payload.audioUrl === 'string' ? payload.audioUrl : '';
  const buildController = new AbortController();
  const recorderState = { stopped: false, wakeUp: null, abortInFlight: null };
  activeBuildControllers.set(requestId, buildController);
  activeLiveRecorders.set(requestId, recorderState);

  const fullBodyCache = new Map();
  const keyCacheByUrl = new Map();
  const seenVideoKeys = new Set();
  const seenAudioKeys = new Set();
  /** Hosts already sent to the background for the Referer rule of this recording. */
  const refererHostsSent = new Set();
  const videoTrackState = { lastDiscontinuitySequence: null };
  const audioTrackState = { lastDiscontinuitySequence: null };
  const videoInitState = { initLoaded: false };
  const audioInitState = { initLoaded: false };
  let videoSpool = null;
  let audioSpool = null;
  let recordedSegments = 0;
  // Set when the size cap hit inside a segment batch while an audio spool existed: the final file then
  // ends each track at its own limit, so the capped batch leaves no video tail without audio.
  let segmentLimits = null;
  // Stable identity of the DASH Period being recorded (the live-edge one of the first poll).
  let recordedPeriodKey = null;
  let retainRawVideo = false;
  /** Why the recorder itself ended the recording; stays undefined for a user stop or an ended stream. */
  let liveEndReason;

  const getSpooledBytes = () => (
    (videoSpool ? videoSpool.getBytesSpooled() : 0) + (audioSpool ? audioSpool.getBytesSpooled() : 0)
  );
  const fetchContext = {
    cancelSignal: buildController.signal,
    fullBodyCache,
    keyCacheByUrl,
    getSpooledBytes,
    maxBytes: maxSpoolBytes
  };

  try {
    // The live window of SegmentTemplate @duration manifests is anchored on the clock at recording start
    // and stays fixed across re-parses, so the recorded window only grows.
    const liveStartMs = Date.now();
    const initialPlan = await resolveStreamPlan(
      originalUrl,
      playlistUrl,
      qualityPreference,
      buildController.signal,
      preferredAudioUrl,
      { allowLiveHls: true, allowLiveDash: true, nowMs: liveStartMs, liveStartMs }
    );
    if (initialPlan.format !== 'hls' && initialPlan.format !== 'dash') {
      throw new Error('LIVE_STREAM');
    }

    let latestMediaPlaylist = initialPlan.mediaPlaylist;
    let latestAudioPlaylist = initialPlan.audioPlaylist;
    // The container decisions of the final file (init segment, extension) come from the first plan:
    // a later poll can only add segments to the recording, never change its layout.
    // (For DASH they are narrowed to the recorded Period at the first poll.)
    let layoutMediaPlaylist = initialPlan.mediaPlaylist;
    let layoutAudioPlaylist = initialPlan.audioPlaylist;
    // Set once a poll shows the stream has ended (ENDLIST), not when a poll merely lists no segment.
    let streamEnded = !latestMediaPlaylist.isDynamic;
    const isDashStream = initialPlan.format === 'dash';
    const videoPlaylistUrl = initialPlan.videoPlaylistUrl || playlistUrl;
    const audioPlaylistUrl = initialPlan.audioPlaylistUrl || '';

    videoSpool = await createLiveSegmentSpool(requestId, { role: LIVE_SPOOL_ROLES.VIDEO });
    if (!hasExplicitCap && videoSpool.isDiskBacked) {
      // The recording lives on disk, so its size is bounded by the storage headroom and not by memory.
      // The ceiling stays at 512 MB on purpose: see LIVE_DISK_SPOOL_MAX_BYTES in src/config/constants.js.
      fetchContext.maxBytes = resolveLiveSpoolCapBytes({
        diskBacked: true,
        headroomBytes: await estimateStorageHeadroomBytes(),
        concurrentRecordings: Math.max(1, activeLiveRecorders.size)
      });
    }

    notifyProgress(requestId, originalUrl, 0, 0, { isLiveRecord: true, bytes: 0 });

    // The first poll always runs, so a Stop pressed while the initial plan resolves still saves its first batch.
    let failedPolls = 0;
    for (let pollIndex = 0; !recorderState.stopped || pollIndex === 0; pollIndex += 1) {
      if (buildController.signal.aborted && buildController.signal.reason === CANCEL_REASON) {
        throw new Error(CANCEL_REASON);
      }

      let pollFailed = false;
      let stopCutPoll = false;
      // The segment batch being spooled, with the track counts before it: set only while a batch runs.
      let activeBatch = null;
      try {
        if (pollIndex > 0) {
          if (isDashStream) {
            const xmlText = await runNetworkStep(() => fetchWithManagedTimeout(videoPlaylistUrl, {
              responseMode: 'text',
              cancelSignal: buildController.signal,
              retries: LIMITS.SEGMENT_FETCH_RETRIES
            }));
            const dashParsed = parseDashManifest(xmlText, videoPlaylistUrl, { nowMs: Date.now(), liveStartMs });
            if (dashParsed.encrypted) {
              throw new Error('ENCRYPTED_STREAM');
            }
            if (!dashParsed.isDynamic) {
              // The event ended: a static MPD lists the whole event from its start, so it must not be
              // queued after the live part that was already recorded.
              recorderState.stopped = true;
              break;
            }
            const matchedVariant = findRecordedDashVariant(dashParsed.variants, initialPlan.mediaPlaylist)
              || pickStreamVariant(dashParsed.variants, playlistUrl, qualityPreference);
            if (!matchedVariant || matchedVariant.segments.length === 0) {
              throw new Error('EMPTY_PLAYLIST');
            }
            const isWebm = matchedVariant.mimeType === WEBM_VIDEO_MIME;
            latestMediaPlaylist = {
              ...matchedVariant,
              isDynamic: Boolean(dashParsed.isDynamic),
              outputExtension: isWebm ? DEFAULT_FILENAMES.WEBM_EXT : DEFAULT_FILENAMES.HLS_FMP4_EXT
            };
            const matchedAudio = resolveDashAudioTrack(
              dashParsed.audioTracks,
              isWebm,
              preferredAudioUrl,
              initialPlan.selectedAudioId
            );
            latestAudioPlaylist = matchedAudio
              ? { ...matchedAudio, outputExtension: isWebm ? DEFAULT_FILENAMES.WEBM_EXT : DEFAULT_FILENAMES.AUDIO_M4A_EXT }
              : null;
          } else {
            const videoText = await runNetworkStep(() => fetchWithManagedTimeout(videoPlaylistUrl, {
              responseMode: 'text',
              cancelSignal: buildController.signal,
              retries: LIMITS.SEGMENT_FETCH_RETRIES
            }));
            const parsedVideo = parseHlsPlaylist(videoText, videoPlaylistUrl);
            if (isBlockedPlaylistEncryption(parsedVideo)) {
              throw new Error('ENCRYPTED_STREAM');
            }
            if (parsedVideo.segments.length === 0) {
              // A playlist without segments is not an ended stream: only ENDLIST ends it. The poll is
              // skipped and the last playlist that had segments stays the reference.
              if (!parsedVideo.hasEndList) {
                throw new Error('EMPTY_PLAYLIST');
              }
              streamEnded = true;
            } else {
              latestMediaPlaylist = parsedVideo;
              streamEnded = !parsedVideo.isDynamic;
            }
            if (audioPlaylistUrl && latestAudioPlaylist) {
              const audioText = await runNetworkStep(() => fetchWithManagedTimeout(audioPlaylistUrl, {
                responseMode: 'text',
                cancelSignal: buildController.signal,
                retries: LIMITS.SEGMENT_FETCH_RETRIES
              }));
              const parsedAudio = parseHlsPlaylist(audioText, audioPlaylistUrl);
              if (!isBlockedPlaylistEncryption(parsedAudio) && parsedAudio.segments.length > 0) {
                latestAudioPlaylist = parsedAudio;
              }
            }
          }
        }

        let stopForNewPeriod = false;
        if (isDashStream) {
          // Only one Period is recorded: the live-edge one of the first poll. Older Periods are ignored and
          // a newer one ends the recording after this poll's segments of the recorded Period are kept.
          const selection = selectLiveDashPeriod(latestMediaPlaylist, recordedPeriodKey);
          recordedPeriodKey = selection.recordedKey;
          latestMediaPlaylist = selection.playlist;
          stopForNewPeriod = selection.newerPeriodSeen;
          if (latestAudioPlaylist) {
            latestAudioPlaylist = selectLiveDashPeriod(latestAudioPlaylist, recordedPeriodKey).playlist;
          }
          if (pollIndex === 0) {
            // The layout is the one of the Period that is recorded, not of the merged chain of the plan.
            layoutMediaPlaylist = latestMediaPlaylist;
            layoutAudioPlaylist = layoutAudioPlaylist ? latestAudioPlaylist : layoutAudioPlaylist;
          }
        }

        const audioHasSegments = Boolean(
          latestAudioPlaylist
          && Array.isArray(latestAudioPlaylist.segments)
          && latestAudioPlaylist.segments.length > 0
        );
        if (audioHasSegments && !audioSpool) {
          audioSpool = await runSpoolStep(() => createLiveSegmentSpool(requestId, { role: LIVE_SPOOL_ROLES.AUDIO }));
          if (!audioSpool.isDiskBacked) {
            // A memory spool cannot hold more than the memory cap, whatever the disk could take.
            fetchContext.maxBytes = Math.min(fetchContext.maxBytes, LIMITS.MAX_HLS_BUFFER_BYTES);
          }
          if (!isDashStream && videoSpool.getSegmentCount() === 0) {
            alignTrackStartSequences(latestMediaPlaylist, latestAudioPlaylist, seenVideoKeys, seenAudioKeys);
          }
        }
        await extendRefererScope(
          requestId,
          [latestMediaPlaylist, audioSpool ? latestAudioPlaylist : null],
          refererHostsSent,
          buildController.signal
        );
        await spoolTrackInitSegment(latestMediaPlaylist, videoInitState, videoSpool, fetchContext);
        if (audioSpool) {
          await spoolTrackInitSegment(latestAudioPlaylist, audioInitState, audioSpool, fetchContext);
        }

        const pendingVideo = collectPendingSegments(latestMediaPlaylist, seenVideoKeys, videoTrackState);
        const pendingAudio = audioSpool ? collectPendingSegments(latestAudioPlaylist, seenAudioKeys, audioTrackState) : [];
        const batchCount = Math.ceil(Math.max(pendingVideo.length, pendingAudio.length) / concurrency);
        for (let batchIndex = 0; batchIndex < batchCount; batchIndex += 1) {
          if (buildController.signal.aborted && buildController.signal.reason === CANCEL_REASON) {
            throw new Error(CANCEL_REASON);
          }
          if (recorderState.stopped && recordedSegments > 0) {
            // Batches already spooled are kept; the rest of this poll is dropped. The first batch is
            // always saved so an early Stop never ends with an empty recording.
            break;
          }
          const from = batchIndex * concurrency;
          const to = from + concurrency;
          const videoBatch = pendingVideo.slice(from, to);
          const audioBatch = audioSpool ? pendingAudio.slice(from, to) : [];
          activeBatch = {
            preVideo: videoSpool.getSegmentCount(),
            preAudio: audioSpool ? audioSpool.getSegmentCount() : 0,
            videoPending: videoBatch.length,
            audioPending: audioBatch.length
          };
          // Stop cuts the video segment fetches of this batch, which is not spooled yet, but only once
          // something is recorded (the first batch is always saved). Audio batches are never cut: the
          // two tracks of a batch index are spooled together or not at all.
          const batchAbort = createLinkedAbortController(buildController.signal);
          if (videoSpool.getSegmentCount() > 0) {
            recorderState.abortInFlight = () => {
              stopCutPoll = true;
              batchAbort.controller.abort(LIVE_STOP_ABORT_REASON);
            };
          }
          try {
            await spoolPendingBatch(
              videoBatch,
              seenVideoKeys,
              videoTrackState,
              videoSpool,
              { ...fetchContext, cancelSignal: batchAbort.controller.signal }
            );
          } finally {
            recorderState.abortInFlight = null;
            // After a failed batch the sibling fetches are still running: stop them. A no-op once all settled.
            batchAbort.controller.abort(BUILD_FINISHED_REASON);
            batchAbort.dispose();
          }
          // The video batch returned normally: Stop arrived after its fetches resolved, so it was fully
          // spooled. Its audio batch must follow, or the tracks would end with different lengths. Only a
          // batch that threw on the abort takes the stop-cut path in the catch below.
          stopCutPoll = false;
          recordedSegments = videoSpool.getSegmentCount();
          if (audioSpool) {
            await spoolPendingBatch(audioBatch, seenAudioKeys, audioTrackState, audioSpool, fetchContext);
          }
          activeBatch = null;
        }
        if (stopForNewPeriod) {
          liveEndReason = LIVE_RECORD_END_REASONS.MULTI_PERIOD;
          recorderState.stopped = true;
        }
        notifyProgress(requestId, originalUrl, recordedSegments, 0, {
          isLiveRecord: true,
          bytes: getSpooledBytes()
        });
        failedPolls = 0;
      } catch (err) {
        if (buildController.signal.aborted && buildController.signal.reason === CANCEL_REASON) {
          throw new Error(CANCEL_REASON);
        }
        const isCapError = Boolean(err && err.message === 'STREAM_TOO_LARGE');
        // A cap error wins over a Stop that landed while the fetched prefix was being appended: the
        // recording is saved either way, but it must report the cap and trim its tracks.
        if (stopCutPoll && !isCapError) {
          // Stop cut the in-flight fetches: that is not a failed poll, the batch was never spooled.
          recorderState.stopped = true;
          break;
        }
        if (seenVideoKeys.size > 0) {
          // A capped batch still spooled its fetched prefix before it threw.
          recordedSegments = videoSpool.getSegmentCount();
        }
        if (recordedSegments === 0) {
          throw err;
        }
        const action = classifyLivePollError(err);
        if (action === LIVE_POLL_ACTIONS.FAIL) {
          throw err;
        }
        if (action === LIVE_POLL_ACTIONS.STOP_AND_SAVE) {
          if (isCapError) {
            liveEndReason = LIVE_RECORD_END_REASONS.SIZE_CAP;
            if (audioSpool && activeBatch) {
              // Only a cap hit inside a segment batch trims; a cap on a manifest or init fetch does not.
              const limits = computeCapSegmentLimits(
                activeBatch,
                videoSpool.getSegmentCount(),
                audioSpool.getSegmentCount()
              );
              if (limits.emptiesTrack) {
                // Nothing would be left of a track that had data: fail like a cap before the first segment.
                throw err;
              }
              segmentLimits = { video: limits.video, audio: limits.audio };
              recordedSegments = limits.video;
            }
          }
          recorderState.stopped = true;
          break;
        }
        // Segments are only marked as seen once their whole batch is spooled, so an abandoned poll is
        // retried from the same position on the next one.
        failedPolls += 1;
        if (failedPolls >= LIMITS.LIVE_RECORD_MAX_FAILED_POLLS) {
          liveEndReason = LIVE_RECORD_END_REASONS.FAILED_POLLS;
          recorderState.stopped = true;
          break;
        }
        pollFailed = true;
      }

      if (recorderState.stopped || (!pollFailed && streamEnded)) {
        break;
      }

      const requestedPollMs = Number(payload.pollIntervalMs);
      const pollDelayMs = Number.isFinite(requestedPollMs) && requestedPollMs > 0
        ? Math.min(requestedPollMs, LIMITS.LIVE_RECORD_POLL_MAX_MS)
        : Math.min(
            Math.max((latestMediaPlaylist.targetDurationSec || LIMITS.LIVE_DEFAULT_TARGET_DURATION_SEC) * (UNIT_CONVERSIONS.MS_PER_SECOND / LIMITS.LIVE_POLL_TARGET_DURATION_DIVISOR), LIMITS.LIVE_RECORD_POLL_MIN_MS),
            LIMITS.LIVE_RECORD_POLL_MAX_MS
          );
      await waitForLivePollDelay(pollDelayMs, recorderState, buildController.signal);
    }

    if (buildController.signal.aborted && buildController.signal.reason === CANCEL_REASON) {
      throw new Error(CANCEL_REASON);
    }
    if (recordedSegments === 0) {
      throw new Error('EMPTY_PLAYLIST');
    }

    notifyProgress(requestId, originalUrl, recordedSegments, recordedSegments, {
      isLiveRecord: true,
      bytes: getSpooledBytes()
    });

    fullBodyCache.clear();
    keyCacheByUrl.clear();
    const videoReader = await videoSpool.finalize();
    const audioReader = audioSpool && audioSpool.getSegmentCount() > 0 ? await audioSpool.finalize() : null;
    const assembled = await assembleLiveRecording({
      mediaPlaylist: layoutMediaPlaylist,
      audioPlaylist: layoutAudioPlaylist || latestAudioPlaylist,
      videoReader,
      audioReader,
      requestId,
      concurrency,
      segmentLimits,
      cancelSignal: buildController.signal,
      TransmuxerCtor: globalThis.muxjs && globalThis.muxjs.Transmuxer
    });

    const { blob, byteLength, cleanup, outputExtension } = assembled;
    let blobUrl;
    try {
      blobUrl = URL.createObjectURL(blob);
      activeBlobUrls.add(blobUrl);
      blobCleanupByUrl.set(blobUrl, cleanup);
    } catch (registerErr) {
      await cleanup().catch(() => {});
      throw registerErr;
    }
    // Only now does the blob URL own the cleanup of the handed-off raw spool.
    retainRawVideo = assembled.retainedRawVideo;

    return {
      blobUrl,
      outputExtension,
      byteLength,
      ...(liveEndReason ? { liveEndReason } : {}),
      ...(liveEndReason === LIVE_RECORD_END_REASONS.SIZE_CAP ? { liveCapBytes: fetchContext.maxBytes } : {}),
      ...(hasTruncatedPlaylist(latestMediaPlaylist, audioReader ? latestAudioPlaylist : null)
        ? { segmentsTruncated: true }
        : {})
    };
  } finally {
    fullBodyCache.clear();
    keyCacheByUrl.clear();
    activeLiveRecorders.delete(requestId);
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
    if (videoSpool && !retainRawVideo) {
      await videoSpool.dispose().catch(() => {});
    }
    if (audioSpool) {
      await audioSpool.dispose().catch(() => {});
    }
  }
}

/**
 * Merges WebVTT segment payloads while keeping a single leading WEBVTT header.
 * @param {Array<ArrayBuffer>} segmentBuffers
 * @returns {string}
 */
function mergeWebVttSegments(segmentBuffers) {
  const decoder = new TextDecoder('utf-8');
  const headerPrefix = HLS_SUBTITLE_CONSTANTS.WEBVTT_HEADER;
  const chunks = [];

  for (let i = 0; i < segmentBuffers.length; i += 1) {
    const raw = decoder.decode(segmentBuffers[i]).replace(/^\uFEFF/, '').trim();
    if (!raw) {
      continue;
    }
    if (chunks.length === 0) {
      const normalized = raw.startsWith(headerPrefix) ? raw : `${headerPrefix}\n\n${raw}`;
      chunks.push(normalized);
      continue;
    }
    const stripped = raw.replace(/^WEBVTT(?:[^\r\n]*)?(?:\r?\n)+/i, '').trim();
    if (stripped) {
      chunks.push(stripped);
    }
  }

  if (chunks.length === 0) {
    return `${headerPrefix}\n`;
  }
  return `${chunks.join('\n\n')}\n`;
}

/**
 * Fetches an HLS subtitle playlist or direct subtitle file and emits a downloadable Blob URL.
 * @param {{ subtitleUrl: string, requestId: string, concurrency?: number }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number }>}
 */
async function buildSubtitleBlob(payload) {
  const { subtitleUrl, requestId } = payload;
  if (!isHttpUrl(subtitleUrl)) {
    throw new Error('INVALID_URL');
  }

  const concurrency = clampInteger(
    payload.concurrency,
    LIMITS.HLS_FETCH_CONCURRENCY,
    LIMITS.MIN_HLS_CONCURRENCY,
    LIMITS.MAX_HLS_CONCURRENCY
  );
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  const fullBodyCache = new Map();
  const keyCacheByUrl = new Map();
  const byteTracker = { bytes: 0 };

  try {
    const manifestText = await fetchWithManagedTimeout(subtitleUrl, {
      responseMode: 'text',
      cancelSignal: buildController.signal
    });
    const isHlsSub = manifestText.trimStart().startsWith('#EXTM3U');
    let blob;
    let outputExtension = DEFAULT_FILENAMES.SUBTITLE_EXT;

    if (isHlsSub) {
      const parsed = parseHlsPlaylist(manifestText, subtitleUrl);
      if (isBlockedPlaylistEncryption(parsed)) {
        throw new Error('ENCRYPTED_STREAM');
      }
      if (parsed.segments.length === 0) {
        throw new Error('EMPTY_PLAYLIST');
      }
      const segmentBuffers = await mapWithConcurrency(
        parsed.segments,
        concurrency,
        buildController.signal,
        async (seg) => {
          const rawBuf = await fetchSegmentBuffer(
            seg.url,
            seg.byteRange || null,
            buildController.signal,
            fullBodyCache,
            byteTracker
          );
          return maybeDecryptSegment(rawBuf, seg, keyCacheByUrl, buildController.signal);
        }
      );
      if (buildController.signal.aborted && buildController.signal.reason === CANCEL_REASON) {
        throw new Error(CANCEL_REASON);
      }
      const mergedVtt = mergeWebVttSegments(segmentBuffers);
      if (payload.subtitleFormat === 'srt') {
        const srtText = convertWebVttToSrt(mergedVtt);
        outputExtension = 'srt';
        blob = new Blob([srtText], { type: 'application/x-subrip;charset=utf-8' });
      } else {
        blob = new Blob([mergedVtt], { type: 'text/vtt;charset=utf-8' });
      }
    } else {
      const ext = extractUrlExtension(subtitleUrl);
      if (payload.subtitleFormat === 'srt' && (!ext || ext === 'vtt')) {
        const srtText = convertWebVttToSrt(manifestText);
        outputExtension = 'srt';
        blob = new Blob([srtText || manifestText], { type: 'application/x-subrip;charset=utf-8' });
      } else {
        // Only a known subtitle extension is kept: an arbitrary URL extension (e.g. .bat) must not name the file
        if (ext && SUBTITLE_EXTENSIONS.includes(ext)) {
          outputExtension = ext;
        }
        blob = new Blob([manifestText], { type: 'text/plain;charset=utf-8' });
      }
    }

    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension,
      byteLength: blob.size
    };
  } finally {
    fullBodyCache.clear();
    keyCacheByUrl.clear();
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

/**
 * Concatenates a list of Uint8Array chunks into a single ArrayBuffer.
 * @param {Array<Uint8Array>} chunks
 * @returns {ArrayBuffer}
 */
function concatUint8Arrays(chunks) {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Handles chunked MSE stream assembly and optional dual-track fMP4 muxing.
 * @param {object} message
 * @returns {{ ok: boolean, blobUrl?: string, outputExtension?: string, byteLength?: number, error?: string }}
 */
function pruneStaleMseAssemblies() {
  const now = Date.now();
  const cutoff = now - LIMITS.MSE_ASSEMBLY_TTL_MS;
  for (const [id, session] of activeMseAssemblies.entries()) {
    if (session && typeof session.updatedAt === 'number' && session.updatedAt < cutoff) {
      activeMseAssemblies.delete(id);
    }
  }
  const stageCutoff = now - LIMITS.MSE_ANIMATED_STAGE_TTL_MS;
  for (const [id, entry] of mseAnimatedSources.entries()) {
    if (!entry || typeof entry.createdAt !== 'number' || entry.createdAt < stageCutoff) {
      mseAnimatedSources.delete(id);
    }
  }
  const preparedCutoff = now - LIMITS.STICKER_PACK_PREPARED_IDLE_TTL_MS;
  for (const [id, group] of preparedPackEntries.entries()) {
    if (!group || typeof group.updatedAt !== 'number' || group.updatedAt < preparedCutoff) {
      preparedPackEntries.delete(id);
    }
  }
}

/**
 * Validates the optional `packPrepare` field of an MSE animated conversion.
 * @param {unknown} value
 * @returns {{ packRequestId: string, index: number } | null} null when absent or invalid
 */
function normalizePackPrepare(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const { packRequestId, index } = value;
  if (typeof packRequestId !== 'string' || !packRequestId || !Number.isInteger(index) || index < 0) {
    return null;
  }
  return { packRequestId, index };
}

/**
 * Keeps the converted result of one MSE pack item for the pack build and refreshes its group.
 * @param {{ packRequestId: string, index: number }} packPrepare
 * @param {PreparedPackEntry} result
 */
function storePreparedPackEntry(packPrepare, result) {
  let group = preparedPackEntries.get(packPrepare.packRequestId);
  if (!group) {
    group = { entries: new Map(), updatedAt: 0 };
    preparedPackEntries.set(packPrepare.packRequestId, group);
  }
  group.entries.set(packPrepare.index, result);
  group.updatedAt = Date.now();
}

/**
 * Takes (and removes) the prepared result of one MSE pack item from a group the pack build owns.
 * @param {{ entries: Map<number, PreparedPackEntry> } | null} group
 * @param {number} index
 * @returns {PreparedPackEntry | null}
 */
function takePreparedPackEntry(group, index) {
  if (!group) {
    return null;
  }
  const result = group.entries.get(index) || null;
  group.entries.delete(index);
  return result;
}

/**
 * Tells whether a pack already holds a prepared result carrying a WhatsApp tray icon.
 * @param {string} packRequestId
 * @returns {boolean}
 */
function hasPreparedTrayIcon(packRequestId) {
  const group = preparedPackEntries.get(packRequestId);
  if (!group) {
    return false;
  }
  for (const entry of group.entries.values()) {
    if (entry && entry.trayIconBytes) {
      return true;
    }
  }
  return false;
}

/**
 * Sums the bytes held by MSE assemblies, by staged animated sources, and by animated conversions
 * still running, checked against LIMITS.MAX_HLS_BUFFER_BYTES before each append.
 * @returns {number}
 */
function getTotalActiveMseBytes() {
  let total = mseConvertReservedBytes;
  for (const session of activeMseAssemblies.values()) {
    if (session && typeof session.totalBytes === 'number') {
      total += session.totalBytes;
    }
  }
  for (const entry of mseAnimatedSources.values()) {
    if (entry && typeof entry.byteLength === 'number') {
      total += entry.byteLength;
    }
  }
  return total;
}

/**
 * Drops expired cancel tombstones.
 */
function pruneCancelledBuildIds() {
  const now = Date.now();
  for (const [id, expiresAt] of cancelledBuildIds.entries()) {
    if (expiresAt <= now) {
      cancelledBuildIds.delete(id);
    }
  }
}

/**
 * Remembers a cancelled request id for LIMITS.CANCELLED_BUILD_TOMBSTONE_TTL_MS.
 * @param {string} requestId
 */
function recordCancelledBuild(requestId) {
  pruneCancelledBuildIds();
  cancelledBuildIds.set(requestId, Date.now() + LIMITS.CANCELLED_BUILD_TOMBSTONE_TTL_MS);
}

/**
 * Tells whether a request id was cancelled recently, without consuming the tombstone.
 * @param {string} requestId
 * @returns {boolean}
 */
function isBuildCancelled(requestId) {
  pruneCancelledBuildIds();
  return cancelledBuildIds.has(requestId);
}

/**
 * Consumes the cancel tombstone of a request id.
 * @param {string} requestId
 * @returns {boolean} True when the request had been cancelled.
 */
function consumeCancelledBuild(requestId) {
  const cancelled = isBuildCancelled(requestId);
  cancelledBuildIds.delete(requestId);
  return cancelled;
}

/**
 * Stages the video chunks of a finished video-only MSE capture for the animated conversion step,
 * instead of building a downloadable Blob.
 * @param {string} requestId
 * @param {{ videoChunks: Uint8Array[], audioChunks: Uint8Array[], ownerTabId: number | null } | undefined} session
 * @param {object} message finalize message
 * @returns {{ ok: boolean, staged?: boolean, byteLength?: number, error?: string }}
 */
function stageMseAnimatedSource(requestId, session, message) {
  if (isBuildCancelled(requestId)) {
    return { ok: false, error: CANCEL_REASON };
  }
  if (!session || session.videoChunks.length === 0) {
    return { ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' };
  }
  const chunks = session.videoChunks;
  let byteLength = 0;
  for (const chunk of chunks) {
    byteLength += chunk.byteLength;
  }
  session.audioChunks.length = 0;
  mseAnimatedSources.set(requestId, {
    chunks,
    videoMime: typeof message.videoMime === 'string' ? message.videoMime : '',
    ownerTabId: session.ownerTabId,
    byteLength,
    createdAt: Date.now()
  });
  return { ok: true, staged: true, byteLength };
}

function handleMseBlobMessage(message, sender = null) {
  pruneStaleMseAssemblies();
  const requestId = message.requestId;
  if (!requestId) {
    return { ok: false, error: 'INVALID_REQUEST' };
  }
  const senderTabId = sender && sender.tab && typeof sender.tab.id === 'number' ? sender.tab.id : null;

  if (message.action === 'abort') {
    const existing = activeMseAssemblies.get(requestId);
    if (existing && existing.ownerTabId !== senderTabId) {
      return { ok: false, error: 'FORBIDDEN_SENDER' };
    }
    activeMseAssemblies.delete(requestId);
    // The bridge aborts on its own timeout, possibly after finalize already staged the capture.
    const staged = mseAnimatedSources.get(requestId);
    if (staged) {
      if (staged.ownerTabId !== senderTabId) {
        return { ok: false, error: 'FORBIDDEN_SENDER' };
      }
      staged.chunks = null;
      mseAnimatedSources.delete(requestId);
    }
    return { ok: true };
  }

  if (message.action === 'append') {
    let session = activeMseAssemblies.get(requestId);
    if (session && session.ownerTabId !== senderTabId) {
      return { ok: false, error: 'FORBIDDEN_SENDER' };
    }
    if (!session) {
      if (activeMseAssemblies.size + mseAnimatedSources.size >= LIMITS.MAX_CONCURRENT_MSE_ASSEMBLIES) {
        return { ok: false, error: 'STREAM_TOO_LARGE' };
      }
      session = { videoChunks: [], audioChunks: [], totalBytes: 0, ownerTabId: senderTabId, updatedAt: Date.now() };
      activeMseAssemblies.set(requestId, session);
    }
    const bytes = decodeBase64ToBytes(message.chunkBase64);
    if (
      session.totalBytes + bytes.byteLength > LIMITS.MAX_HLS_BUFFER_BYTES
      || getTotalActiveMseBytes() + bytes.byteLength > LIMITS.MAX_HLS_BUFFER_BYTES
    ) {
      activeMseAssemblies.delete(requestId);
      return { ok: false, error: 'STREAM_TOO_LARGE' };
    }
    if (message.track === 'audio') {
      session.audioChunks.push(bytes);
    } else {
      session.videoChunks.push(bytes);
    }
    session.totalBytes += bytes.byteLength;
    session.updatedAt = Date.now();
    return { ok: true };
  }

  if (message.action === 'finalize') {
    const session = activeMseAssemblies.get(requestId);
    if (session && session.ownerTabId !== senderTabId) {
      return { ok: false, error: 'FORBIDDEN_SENDER' };
    }
    activeMseAssemblies.delete(requestId);
    if (message.videoOnly) {
      return stageMseAnimatedSource(requestId, session, message);
    }
    if (!session || (session.videoChunks.length === 0 && session.audioChunks.length === 0)) {
      return { ok: false, error: 'MSE_NOT_FOUND' };
    }

    const videoMime = message.videoMime || '';
    const audioMime = message.audioMime || '';
    const hasVideo = session.videoChunks.length > 0;
    const hasAudio = session.audioChunks.length > 0;
    const wantAudioOnly = Boolean(message.audioOnly);
    const videoIsWebm = videoMime.toLowerCase().includes('webm')
      || (hasVideo && looksLikeWebmBuffer(session.videoChunks[0]));
    const audioIsWebm = audioMime.toLowerCase().includes('webm')
      || (hasAudio && looksLikeWebmBuffer(session.audioChunks[0]));

    let outputParts = null;
    let outputExtension = DEFAULT_FILENAMES.HLS_FMP4_EXT;
    let mimeType = 'video/mp4';

    if (wantAudioOnly) {
      if (hasAudio) {
        outputParts = session.audioChunks;
        const info = classifyMseMime(audioMime);
        outputExtension = audioIsWebm ? DEFAULT_FILENAMES.WEBM_EXT : (info.ext || DEFAULT_FILENAMES.AUDIO_M4A_EXT);
        mimeType = audioIsWebm ? 'audio/webm' : 'audio/mp4';
      } else if (hasVideo && !videoIsWebm) {
        const videoBuf = concatUint8Arrays(session.videoChunks);
        const split = splitFmp4InitAndFragments(videoBuf);
        outputParts = extractAudioOnlyFromFmp4Parts(split.initSegment, split.fragments);
        outputExtension = DEFAULT_FILENAMES.AUDIO_M4A_EXT;
        mimeType = 'audio/mp4';
      } else {
        return { ok: false, error: 'NO_AUDIO_TRACK' };
      }
    } else if (hasVideo && hasAudio && videoIsWebm && audioIsWebm) {
      try {
        outputParts = mergeWebmVideoAndAudioParts(session.videoChunks, session.audioChunks, { alignAbr: true });
        outputExtension = DEFAULT_FILENAMES.WEBM_EXT;
        mimeType = WEBM_VIDEO_MIME;
      } catch {
        outputParts = session.videoChunks;
        outputExtension = DEFAULT_FILENAMES.WEBM_EXT;
        mimeType = WEBM_VIDEO_MIME;
      }
    } else if (hasVideo && hasAudio && !videoIsWebm && audioIsWebm) {
      const videoBuf = concatUint8Arrays(session.videoChunks);
      try {
        const splitVideo = splitFmp4InitAndFragments(videoBuf);
        const opusAudio = transmuxWebmOpusToFmp4Parts(session.audioChunks);
        const aligned = alignFmp4MseFragments(
          splitVideo.initSegment,
          splitVideo.fragments,
          opusAudio.initSegment,
          opusAudio.dataChunks
        );
        outputParts = mergeFmp4VideoAndAudioParts(
          splitVideo.initSegment,
          aligned.videoFrags,
          opusAudio.initSegment,
          aligned.audioFrags
        );
      } catch {
        outputParts = [videoBuf];
      }
    } else if (hasVideo && hasAudio && videoIsWebm && !audioIsWebm) {
      try {
        outputParts = mergeWebmVideoAndFmp4AacParts(session.videoChunks, session.audioChunks);
        outputExtension = DEFAULT_FILENAMES.MKV_EXT;
        mimeType = MATROSKA_MIME;
      } catch {
        outputParts = session.videoChunks;
        outputExtension = DEFAULT_FILENAMES.WEBM_EXT;
        mimeType = WEBM_VIDEO_MIME;
      }
    } else if (hasVideo && hasAudio && !videoIsWebm && !audioIsWebm) {
      const videoBuf = concatUint8Arrays(session.videoChunks);
      const audioBuf = concatUint8Arrays(session.audioChunks);
      try {
        const splitVideo = splitFmp4InitAndFragments(videoBuf);
        const splitAudio = splitFmp4InitAndFragments(audioBuf);
        if (splitVideo.fragments.length > 0 && splitAudio.fragments.length > 0) {
          const aligned = alignFmp4MseFragments(
            splitVideo.initSegment,
            splitVideo.fragments,
            splitAudio.initSegment,
            splitAudio.fragments
          );
          outputParts = mergeFmp4VideoAndAudioParts(
            splitVideo.initSegment,
            aligned.videoFrags,
            splitAudio.initSegment,
            aligned.audioFrags
          );
        } else {
          const muxed = tryAssembleProgressiveParts([videoBuf], [audioBuf]);
          outputParts = muxed ? muxed.outputParts : [videoBuf];
        }
      } catch {
        const muxed = tryAssembleProgressiveParts([videoBuf], [audioBuf]);
        outputParts = muxed ? muxed.outputParts : [videoBuf];
      }
    } else if (hasVideo) {
      outputParts = session.videoChunks;
      const info = classifyMseMime(videoMime);
      outputExtension = videoIsWebm ? DEFAULT_FILENAMES.WEBM_EXT : info.ext;
      mimeType = videoIsWebm ? WEBM_VIDEO_MIME : 'video/mp4';
    } else {
      outputParts = session.audioChunks;
      const info = classifyMseMime(audioMime);
      outputExtension = audioIsWebm ? DEFAULT_FILENAMES.WEBM_EXT : info.ext;
      mimeType = audioIsWebm ? 'audio/webm' : 'audio/mp4';
    }

    const blob = new Blob(outputParts, { type: mimeType });
    session.videoChunks.length = 0;
    session.audioChunks.length = 0;
    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrls.add(blobUrl);
    return {
      ok: true,
      blobUrl,
      outputExtension,
      byteLength: blob.size
    };
  }

  return { ok: false, error: 'INVALID_ACTION' };
}

let activeFileFetches = 0;
/** Resume callbacks of the file fetches waiting for a slot, oldest first. */
const fileFetchWaiters = [];

/**
 * Waits for one of the LIMITS.MAX_CONCURRENT_FILE_FETCHES slots. A cancel removes a waiting caller at
 * once. Every resolved call must be matched by releaseFileFetchSlot.
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
function acquireFileFetchSlot(signal) {
  if (activeFileFetches < LIMITS.MAX_CONCURRENT_FILE_FETCHES) {
    activeFileFetches += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      fileFetchWaiters.splice(fileFetchWaiters.indexOf(resume), 1);
      reject(new Error(CANCEL_REASON));
    };
    function resume() {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    signal.addEventListener('abort', onAbort, { once: true });
    fileFetchWaiters.push(resume);
  });
}

/**
 * Hands the slot to the oldest waiting fetch, or frees it.
 * @returns {void}
 */
function releaseFileFetchSlot() {
  const next = fileFetchWaiters.shift();
  if (next) {
    next();
  } else {
    activeFileFetches -= 1;
  }
}

/**
 * Fetches one file as it is and exposes it as a Blob URL. Used when the browser's own download was
 * refused: a fetch from here runs under the Referer rule of the job.
 * @param {{ requestId: string, url: string }} payload
 * @returns {Promise<{ blobUrl: string, byteLength: number }>}
 */
async function buildFileBlob({ requestId, url }) {
  if (!isHttpUrl(url)) {
    throw new Error('INVALID_URL');
  }
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  let contentType = '';
  let lastProgressAt = 0;
  let hasSlot = false;
  try {
    // The request and its timeout only start with a slot: waiting here costs nothing.
    await acquireFileFetchSlot(buildController.signal);
    hasSlot = true;
    const buf = await fetchWithManagedTimeout(url, {
      responseMode: 'buffer',
      cancelSignal: buildController.signal,
      maxBytes: LIMITS.MAX_HLS_BUFFER_BYTES,
      retries: LIMITS.SEGMENT_FETCH_RETRIES,
      onResponse: (response) => {
        if (response.url && !isHttpUrl(response.url)) {
          throw new Error('INVALID_URL');
        }
        contentType = response.headers?.get('content-type') || '';
        if (contentType.split(';')[0].trim().toLowerCase() === HTML_MIME_TYPE) {
          throw new Error(DOWNLOAD_ERROR_CODES.FORBIDDEN);
        }
      },
      onChunk: (receivedBytes) => {
        if (Date.now() - lastProgressAt >= LIMITS.FILE_FETCH_PROGRESS_INTERVAL_MS) {
          lastProgressAt = Date.now();
          notifyProgress(requestId, url, 0, 0, { bytes: receivedBytes });
        }
      }
    });
    const blob = new Blob([buf], { type: contentType });
    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrls.add(blobUrl);
    return { blobUrl, byteLength: blob.size };
  } finally {
    if (hasSlot) {
      releaseFileFetchSlot();
    }
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

/**
 * Fetches a direct HTTP media URL and decodes its audio track to PCM WAV or compact Ogg/Opus.
 * @param {{ targetUrl: string, audioFormat?: string, requestId: string }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number }>}
 */
async function decodeDirectMediaToWav(payload) {
  const targetUrl = typeof payload.targetUrl === 'string' ? payload.targetUrl : '';
  if (!isHttpUrl(targetUrl)) {
    throw new Error('INVALID_URL');
  }
  const targetFormat = payload.audioFormat === AUDIO_EXPORT_FORMATS.OPUS
    ? AUDIO_EXPORT_FORMATS.OPUS
    : AUDIO_EXPORT_FORMATS.WAV;
  const requestId = payload.requestId || `aud_${Date.now()}`;
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  try {
    const buf = await fetchWithManagedTimeout(targetUrl, {
      responseMode: 'buffer',
      cancelSignal: buildController.signal,
      byteTracker: { bytes: 0 },
      retries: LIMITS.SEGMENT_FETCH_RETRIES
    });
    const { blob, extension } = await decodeMediaPartsToAudioBlob([buf], targetFormat, {
      durationHintSec: readMp4DurationSec(buf)
    });
    const blobUrl = URL.createObjectURL(blob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension: extension,
      byteLength: blob.size
    };
  } finally {
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

async function extractSvgSymbolBlob(payload) {
  const targetUrl = typeof payload.targetUrl === 'string' ? payload.targetUrl : '';
  if (!isHttpUrl(targetUrl) && !isSvgDataUrl(targetUrl)) {
    throw new Error('INVALID_URL');
  }
  const requestId = payload.requestId || `svg_${Date.now()}`;
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  try {
    const svgText = await resolveSvgSourceText(targetUrl, payload.symbolId || '', buildController.signal);
    const outBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const blobUrl = URL.createObjectURL(outBlob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension: DEFAULT_FILENAMES.SVG_EXT,
      byteLength: outBlob.size
    };
  } finally {
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

/**
 * Fetches or decodes an image (WebP, AVIF, SVG, etc.) and converts it to PNG or JPG via canvas.
 * @param {{ targetUrl: string, targetFormat: string, width?: number, height?: number, rasterSizePx?: number, jpgQualityPercent?: number, symbolId?: string, requestId: string }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number }>}
 */
async function convertImageBlob(payload) {
  const targetUrl = typeof payload.targetUrl === 'string' ? payload.targetUrl : '';
  const targetFormat = String(payload.targetFormat || '').toLowerCase();
  if (!isHttpUrl(targetUrl) && !isSvgDataUrl(targetUrl) && !isRasterImageDataUrl(targetUrl)) {
    throw new Error('INVALID_URL');
  }
  if (targetFormat !== IMAGE_CONVERT_FORMATS.PNG && targetFormat !== IMAGE_CONVERT_FORMATS.JPG) {
    throw new Error('IMAGE_CONVERT_FAILED');
  }

  const requestId = payload.requestId || `img_${Date.now()}`;
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);

  try {
    const outBlob = await rasterizeImageToBlob(
      targetUrl,
      targetFormat,
      payload.width || 0,
      payload.height || 0,
      payload.rasterSizePx || 0,
      buildController.signal,
      payload.jpgQualityPercent,
      payload.symbolId || '',
      payload.maxImageResizePx || 0
    );

    const blobUrl = URL.createObjectURL(outBlob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension: targetFormat,
      byteLength: outBlob.size
    };
  } finally {
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

function isStreamTargetUrl(targetUrl, isStreamFlag = false, mimeType = '') {
  if (isStreamFlag) {
    return true;
  }
  const ext = extractUrlExtension(targetUrl);
  return ext === 'm3u8' || ext === 'mpd' || isDashDescriptor(targetUrl, mimeType);
}

/**
 * Resolves an HLS/DASH stream into an in-memory video Blob for animated conversion, then revokes the temp URL.
 * Picks the smallest variant that satisfies the preset size, skips audio, and for MPEG-TS playlists
 * only downloads the segments overlapping the requested window.
 * @param {string} targetUrl
 * @param {string} requestId
 * @param {AbortSignal} [parentSignal]
 * @param {{ spec: object, fitMode?: string, startSec?: number, durationSec?: number }} [animatedOptions]
 * @returns {Promise<{ blob: Blob, startSec: number }>}
 */
async function buildStreamSourceBlobForAnimated(targetUrl, requestId, parentSignal, animatedOptions = {}) {
  const tempReqId = `${requestId}_stream_${Math.random().toString(36).slice(2, 6)}`;
  const onParentAbort = () => {
    const childController = activeBuildControllers.get(tempReqId);
    if (childController) {
      childController.abort(parentSignal ? parentSignal.reason : CANCEL_REASON);
    }
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      throw new Error(parentSignal.reason === CANCEL_REASON ? CANCEL_REASON : 'BUILD_ABORTED');
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const spec = animatedOptions.spec || resolvePresetSpec('');
  const fitMode = animatedOptions.fitMode === ANIMATED_FIT_MODES.COVER
    ? ANIMATED_FIT_MODES.COVER
    : ANIMATED_FIT_MODES.CONTAIN;
  const startSec = Math.max(0, Number(animatedOptions.startSec) || 0);
  const requestedDurationSec = Number(animatedOptions.durationSec) > 0
    ? Number(animatedOptions.durationSec)
    : spec.maxDurationSec;
  const windowSec = Math.min(requestedDurationSec, spec.maxDurationSec);

  let streamResult;
  try {
    streamResult = await buildStreamBlob({
      playlistUrl: targetUrl,
      originalUrl: targetUrl,
      qualityPreference: QUALITY_PREFERENCES.BEST,
      concurrency: LIMITS.HLS_FETCH_CONCURRENCY,
      requestId: tempReqId,
      skipAudio: true,
      variantTarget: {
        targetPx: fitMode === ANIMATED_FIT_MODES.COVER
          ? Math.min(spec.maxWidthPx, spec.maxHeightPx)
          : Math.max(spec.maxWidthPx, spec.maxHeightPx),
        fitMode
      },
      segmentWindow: { startSec, durationSec: windowSec }
    });
  } finally {
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
  try {
    const res = await fetch(streamResult.blobUrl);
    return {
      blob: await res.blob(),
      startSec: Number.isFinite(streamResult.startOffsetSec) ? streamResult.startOffsetSec : startSec
    };
  } finally {
    if (streamResult && streamResult.blobUrl) {
      URL.revokeObjectURL(streamResult.blobUrl);
      activeBlobUrls.delete(streamResult.blobUrl);
      const cleanup = blobCleanupByUrl.get(streamResult.blobUrl);
      if (typeof cleanup === 'function') {
        blobCleanupByUrl.delete(streamResult.blobUrl);
        cleanup().catch(() => {});
      }
    }
  }
}

/**
 * Converts a single media URL (video, HLS/DASH stream, GIF, or image) into an animated GIF, WhatsApp WebP sticker, or Signal APNG sticker.
 * @param {{ targetUrl: string, mimeType?: string, isStream?: boolean, presetId: string, fitMode?: string, startSec?: number, durationSec?: number, requestId: string }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number, underLimit: boolean, presetId: string }>}
 */
async function convertAnimatedMediaBlob(payload) {
  const targetUrl = typeof payload.targetUrl === 'string' ? payload.targetUrl : '';
  const isDataImg = isRasterImageDataUrl(targetUrl) || isSvgDataUrl(targetUrl);
  if (!isHttpUrl(targetUrl) && !isDataImg) {
    throw new Error('INVALID_URL');
  }
  const requestId = payload.requestId || `anim_${Date.now()}`;
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  const byteTracker = { bytes: 0 };
  const fitMode = payload.fitMode === ANIMATED_FIT_MODES.COVER
    ? ANIMATED_FIT_MODES.COVER
    : ANIMATED_FIT_MODES.CONTAIN;

  try {
    const onProgress = (done, total) => notifyProgress(requestId, targetUrl, done, total);
    let result;
    if (isDataImg) {
      const sourceBlob = imageDataUrlToBlob(targetUrl);
      result = await convertSourceBlobToAnimated(sourceBlob, payload.presetId, {
        mimeType: sourceBlob.type || payload.mimeType || '',
        fitMode,
        startSec: payload.startSec,
        durationSec: payload.durationSec,
        cancelSignal: buildController.signal,
        onProgress
      });
    } else if (isStreamTargetUrl(targetUrl, Boolean(payload.isStream), payload.mimeType || '')) {
      const streamSource = await buildStreamSourceBlobForAnimated(
        targetUrl,
        requestId,
        buildController.signal,
        {
          spec: resolvePresetSpec(payload.presetId),
          fitMode,
          startSec: payload.startSec,
          durationSec: payload.durationSec
        }
      );
      const sourceBlob = streamSource.blob;
      result = await convertSourceBlobToAnimated(sourceBlob, payload.presetId, {
        mimeType: sourceBlob.type || 'video/mp4',
        fitMode,
        startSec: streamSource.startSec,
        durationSec: payload.durationSec,
        cancelSignal: buildController.signal,
        onProgress
      });
    } else {
      result = await convertUrlToAnimatedBlob({
        targetUrl,
        mimeType: payload.mimeType || '',
        presetId: payload.presetId,
        fitMode,
        startSec: payload.startSec,
        durationSec: payload.durationSec,
        cancelSignal: buildController.signal,
        byteTracker,
        onProgress
      });
    }

    const blobUrl = URL.createObjectURL(result.blob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension: result.ext,
      byteLength: result.bytes.length,
      underLimit: result.underLimit,
      presetId: result.presetId
    };
  } finally {
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

/**
 * Probes whether this runtime can decode a video codec MIME type, using a detached <video>.
 * @param {string} codecMime
 * @returns {boolean} False only when the probe ran and answered '' (cannot play); true when the
 *   codec may be playable or when no probe is available in this context.
 */
function canProbablyDecodeVideo(codecMime) {
  if (!codecMime || typeof document === 'undefined' || !document || typeof document.createElement !== 'function') {
    return true;
  }
  let probe = null;
  try {
    probe = document.createElement('video');
  } catch {
    return true;
  }
  if (!probe || typeof probe.canPlayType !== 'function') {
    return true;
  }
  return probe.canPlayType(codecMime) !== '';
}

/**
 * Converts a staged video-only MSE capture into an animated GIF, WhatsApp WebP sticker, or Signal
 * APNG sticker. The staged entry is consumed in every path.
 * With a valid `packPrepare`, the result is kept in preparedPackEntries for the pack build instead
 * of a Blob URL, and no progress is reported.
 * @param {{ mseSourceRequestId: string, mseSourceTabId: number | null, codecMime?: string, targetUrl: string, presetId: string, fitMode?: string, startSec?: number, durationSec?: number, requestId: string, packPrepare?: { packRequestId: string, index: number } | null }} payload
 *   targetUrl is the mse:// URL of the capture, used only to label progress messages
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number, underLimit: boolean, presetId: string } | { prepared: true, byteLength: number }>}
 */
async function convertMseCaptureToAnimated(payload) {
  const sourceId = payload.mseSourceRequestId;
  const requestId = payload.requestId || sourceId;
  const targetUrl = typeof payload.targetUrl === 'string' ? payload.targetUrl : '';
  const packPrepare = normalizePackPrepare(payload.packPrepare);
  pruneStaleMseAssemblies();
  const entry = mseAnimatedSources.get(sourceId);
  mseAnimatedSources.delete(sourceId);
  const cancelledAsRequest = consumeCancelledBuild(requestId);
  const cancelledAsSource = sourceId !== requestId && consumeCancelledBuild(sourceId);
  if (cancelledAsRequest || cancelledAsSource) {
    if (entry) {
      entry.chunks = null;
    }
    throw new Error(CANCEL_REASON);
  }
  if (!entry || !Array.isArray(entry.chunks)) {
    throw new Error('MSE_NOT_FOUND');
  }
  const expectedTabId = typeof payload.mseSourceTabId === 'number' ? payload.mseSourceTabId : null;
  if (entry.ownerTabId !== expectedTabId) {
    entry.chunks = null;
    throw new Error('FORBIDDEN_SENDER');
  }

  // The bytes left mseAnimatedSources but stay in memory until the conversion settles.
  const reservedBytes = Number.isFinite(entry.byteLength) && entry.byteLength > 0 ? entry.byteLength : 0;
  mseConvertReservedBytes += reservedBytes;
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  const fitMode = payload.fitMode === ANIMATED_FIT_MODES.COVER
    ? ANIMATED_FIT_MODES.COVER
    : ANIMATED_FIT_MODES.CONTAIN;

  try {
    const probe = extractVideoCodecMime(payload.codecMime || entry.videoMime);
    if (probe && !canProbablyDecodeVideo(probe)) {
      entry.chunks = null;
      throw new Error('ANIMATED_SOURCE_UNAVAILABLE');
    }
    const spec = resolvePresetSpec(payload.presetId);
    const requestedSec = Number(payload.durationSec);
    const windowSec = Math.min(requestedSec > 0 ? requestedSec : spec.maxDurationSec, spec.maxDurationSec);
    const source = buildMseSourceBlob(entry, {
      startSec: Math.max(0, Number(payload.startSec) || 0),
      windowSec
    });
    const spanSec = Number.isFinite(source.spanSec) && source.spanSec > 0 ? source.spanSec : windowSec;
    const result = await convertSourceBlobToAnimated(source.sourceBlob, payload.presetId, {
      mimeType: source.mimeType,
      fitMode,
      startSec: source.startOffsetSec,
      durationSec: Math.min(windowSec, spanSec),
      cancelSignal: buildController.signal,
      onProgress: packPrepare ? null : (done, total) => notifyProgress(requestId, targetUrl, done, total)
    });

    if (packPrepare) {
      let trayIconBytes = null;
      // The pack uses one tray icon: only the first prepared item that gets one renders it.
      if (spec.id === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER && !hasPreparedTrayIcon(packPrepare.packRequestId)) {
        try {
          trayIconBytes = await renderWhatsAppTrayIcon(source.sourceBlob, source.sourceBlob.type || '');
        } catch {
          // Tray icon is best-effort
        }
      }
      // A pack cancelled while this item converted must not get its group back.
      if (buildController.signal.aborted || isBuildCancelled(packPrepare.packRequestId)) {
        throw new Error(CANCEL_REASON);
      }
      storePreparedPackEntry(packPrepare, {
        bytes: result.bytes,
        ext: result.ext,
        width: result.width,
        height: result.height,
        frameCount: result.frameCount,
        underLimit: result.underLimit,
        trayIconBytes: trayIconBytes || null
      });
      return { prepared: true, byteLength: result.bytes.length };
    }

    const blobUrl = URL.createObjectURL(result.blob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension: result.ext,
      byteLength: result.bytes.length,
      underLimit: result.underLimit,
      presetId: result.presetId
    };
  } finally {
    mseConvertReservedBytes = Math.max(0, mseConvertReservedBytes - reservedBytes);
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

/**
 * Builds the source Blob of a staged MSE capture and releases the staged chunks. Only the Blob and
 * the scalar fields the encoder needs leave this scope, so neither the chunks nor the built parts
 * stay reachable during the long encode.
 * @param {{ chunks: Uint8Array[] | null }} entry staged source; its chunks are cleared in every path
 * @param {{ startSec: number, windowSec: number }} timeWindow
 * @returns {{ sourceBlob: Blob, mimeType: string, startOffsetSec: number, spanSec: number }}
 */
function buildMseSourceBlob(entry, timeWindow) {
  let built;
  try {
    built = buildMseAnimatedSource(entry.chunks, timeWindow);
  } finally {
    entry.chunks = null;
  }
  return {
    sourceBlob: new Blob(built.parts, { type: built.mimeType }),
    mimeType: built.mimeType,
    startOffsetSec: built.startOffsetSec,
    spanSec: built.spanSec
  };
}

/**
 * Converts a collection of pack items to a unified animated preset and packages them into a ZIP or .wastickers archive.
 * Adds a 96x96 PNG tray icon when targeting WhatsApp animated sticker packs.
 * An MSE item (`isMse: true`) is not converted here: it takes the result prepared for its index by
 * an earlier OFFSCREEN_CONVERT_ANIMATED with `packPrepare`, and counts as failed when there is none.
 * @param {{ items: Array<object>, presetId: string, fitMode?: string, exportWastickers?: boolean, packName?: string, packAuthor?: string, requestId: string }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number, entryCount: number, failedCount: number, overLimitCount: number }>}
 */
async function buildStickerPackArchive(payload) {
  const requestId = payload.requestId || `pack_${Date.now()}`;
  if (consumeCancelledBuild(requestId)) {
    preparedPackEntries.delete(requestId);
    throw new Error(CANCEL_REASON);
  }
  const spec = resolvePresetSpec(payload.presetId);
  const cap = resolveStickerPackItemCap(spec.id);
  const items = Array.isArray(payload.items) ? payload.items.slice(0, cap) : [];
  // The build owns its prepared results from here on, so an idle prune during the build cannot drop them.
  const preparedGroup = preparedPackEntries.get(requestId) || null;
  preparedPackEntries.delete(requestId);
  if (items.length === 0) {
    throw new Error('EMPTY_PLAYLIST');
  }

  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  const fitMode = payload.fitMode === ANIMATED_FIT_MODES.COVER
    ? ANIMATED_FIT_MODES.COVER
    : ANIMATED_FIT_MODES.CONTAIN;
  const useWastickers = spec.id === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER && Boolean(payload.exportWastickers);
  const packTitle = (typeof payload.packName === 'string' && payload.packName.trim())
    ? payload.packName.trim()
    : DEFAULT_FILENAMES.STICKER_PACK_BASE;
  const packAuthor = (typeof payload.packAuthor === 'string' && payload.packAuthor.trim())
    ? payload.packAuthor.trim()
    : DEFAULT_FILENAMES.WASTICKERS_DEFAULT_AUTHOR;

  notifyProgress(requestId, 'pack', 0, items.length);

  try {
    const entries = [];
    const manifestItems = [];
    let failedCount = 0;
    let overLimitCount = 0;
    let trayIconBytes = null;

    /**
     * Adds one converted item to the archive entries and the pack manifest.
     * @param {object} item pack item
     * @param {{ bytes: Uint8Array, ext: string, width: number, height: number, frameCount: number, underLimit: boolean }} converted
     */
    const addConvertedEntry = (item, converted) => {
      if (!converted.underLimit) {
        overLimitCount += 1;
      }

      const entryName = useWastickers
        ? `${entries.length + 1}.${converted.ext}`
        : resolveZipEntryFilename(
            item && item.filename,
            converted.ext,
            entries.length,
            items.length,
            ZIP_RENAME_MODES.SEQUENTIAL
          );
      entries.push({ name: entryName, data: converted.bytes });
      manifestItems.push({
        file: entryName,
        bytes: converted.bytes.length,
        width: converted.width,
        height: converted.height,
        frames: converted.frameCount,
        underLimit: converted.underLimit
      });
    };

    for (let index = 0; index < items.length; index += 1) {
      if (buildController.signal.aborted) {
        throw new Error(buildController.signal.reason === CANCEL_REASON ? CANCEL_REASON : 'BUILD_ABORTED');
      }
      const item = items[index];
      if (item && item.isMse === true) {
        const prepared = takePreparedPackEntry(preparedGroup, index);
        if (prepared) {
          addConvertedEntry(item, prepared);
          if (spec.id === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER && !trayIconBytes && prepared.trayIconBytes) {
            trayIconBytes = prepared.trayIconBytes;
          }
        } else {
          failedCount += 1;
        }
        notifyProgress(requestId, 'pack', index + 1, items.length);
        continue;
      }
      const targetUrl = item && typeof item.url === 'string' ? item.url : '';
      const isDataImg = isRasterImageDataUrl(targetUrl) || isSvgDataUrl(targetUrl);
      if (!isHttpUrl(targetUrl) && !isDataImg) {
        failedCount += 1;
        notifyProgress(requestId, 'pack', index + 1, items.length);
        continue;
      }

      const itemStartSec = item && Number.isFinite(Number(item.startSec)) && Number(item.startSec) > 0
        ? Number(item.startSec)
        : undefined;
      const itemDurationSec = item && Number.isFinite(Number(item.durationSec)) && Number(item.durationSec) > 0
        ? Number(item.durationSec)
        : undefined;

      // Fresh tracker per item: the cap bounds one source download, not the whole pack
      const byteTracker = { bytes: 0 };
      try {
        let converted;
        let sourceBlob;
        if (isDataImg) {
          sourceBlob = imageDataUrlToBlob(targetUrl);
          converted = await convertSourceBlobToAnimated(sourceBlob, spec.id, {
            mimeType: sourceBlob.type || (item && item.mimeType) || '',
            fitMode,
            startSec: itemStartSec,
            durationSec: itemDurationSec,
            cancelSignal: buildController.signal
          });
        } else if (isStreamTargetUrl(targetUrl, Boolean(item && item.isStream), (item && item.mimeType) || '')) {
          const streamSource = await buildStreamSourceBlobForAnimated(
            targetUrl,
            `${requestId}_${index}`,
            buildController.signal,
            { spec, fitMode, startSec: itemStartSec, durationSec: itemDurationSec }
          );
          sourceBlob = streamSource.blob;
          converted = await convertSourceBlobToAnimated(sourceBlob, spec.id, {
            mimeType: sourceBlob.type || 'video/mp4',
            fitMode,
            startSec: streamSource.startSec,
            durationSec: itemDurationSec,
            cancelSignal: buildController.signal
          });
        } else {
          converted = await convertUrlToAnimatedBlob({
            targetUrl,
            mimeType: (item && item.mimeType) || '',
            presetId: spec.id,
            fitMode,
            startSec: itemStartSec,
            durationSec: itemDurationSec,
            cancelSignal: buildController.signal,
            byteTracker
          });
          sourceBlob = converted.sourceBlob;
        }

        addConvertedEntry(item, converted);

        if (spec.id === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER && !trayIconBytes && sourceBlob) {
          try {
            trayIconBytes = await renderWhatsAppTrayIcon(sourceBlob, sourceBlob.type || '');
          } catch {
            // Tray icon is best-effort
          }
        }
      } catch (err) {
        if (err && (err.message === CANCEL_REASON || err.message === 'BUILD_ABORTED')) {
          throw err;
        }
        failedCount += 1;
      }

      notifyProgress(requestId, 'pack', index + 1, items.length);
    }

    if (entries.length === 0) {
      throw new Error('ANIMATED_CONVERT_FAILED');
    }

    const encoder = new TextEncoder();
    if (useWastickers) {
      entries.push({ name: DEFAULT_FILENAMES.WASTICKERS_TITLE_FILE, data: encoder.encode(packTitle) });
      entries.push({ name: DEFAULT_FILENAMES.WASTICKERS_AUTHOR_FILE, data: encoder.encode(packAuthor) });
      if (trayIconBytes) {
        entries.push({ name: DEFAULT_FILENAMES.WASTICKERS_TRAY_ICON, data: trayIconBytes });
      }
    } else {
      if (trayIconBytes) {
        entries.push({ name: DEFAULT_FILENAMES.WHATSAPP_TRAY_ICON, data: trayIconBytes });
      }
      const packInfoJson = JSON.stringify(
        {
          name: packTitle,
          preset: spec.id,
          fitMode,
          stickerCount: manifestItems.length,
          maxBytesPerSticker: spec.maxBytes,
          maxDurationSec: spec.maxDurationSec,
          hasTrayIcon: Boolean(trayIconBytes),
          stickers: manifestItems
        },
        null,
        2
      );
      entries.push({
        name: DEFAULT_FILENAMES.STICKER_PACK_INFO,
        data: encoder.encode(packInfoJson)
      });
    }

    const zipBlob = await buildZipBlobAsync(entries);
    const blobUrl = URL.createObjectURL(zipBlob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension: useWastickers ? DEFAULT_FILENAMES.WASTICKERS_EXT : DEFAULT_FILENAMES.ZIP_EXT,
      byteLength: zipBlob.size,
      entryCount: manifestItems.length,
      failedCount,
      overLimitCount
    };
  } finally {
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
    preparedPackEntries.delete(requestId);
  }
}

/**
 * Fetches and optionally converts selected image/media items into a downloadable ZIP Blob archive.
 * @param {{ items: Array<object>, requestId: string, concurrency?: number }} payload
 * @returns {Promise<{ blobUrl: string, outputExtension: string, byteLength: number, entryCount: number }>}
 */
async function buildZipBlobArchive(payload) {
  const items = Array.isArray(payload.items) ? payload.items.slice(0, LIMITS.MAX_ZIP_ITEMS) : [];
  if (items.length === 0) {
    throw new Error('EMPTY_PLAYLIST');
  }
  const requestId = payload.requestId || `zip_${Date.now()}`;
  const buildController = new AbortController();
  activeBuildControllers.set(requestId, buildController);
  const byteTracker = { bytes: 0 };
  const concurrency = clampInteger(
    payload.concurrency,
    LIMITS.HLS_FETCH_CONCURRENCY,
    LIMITS.MIN_HLS_CONCURRENCY,
    LIMITS.MAX_HLS_CONCURRENCY
  );
  const jpgQualityPercent = clampInteger(
    payload.jpgQualityPercent,
    LIMITS.DEFAULT_JPG_QUALITY_PERCENT,
    LIMITS.JPG_QUALITY_MIN_PERCENT,
    LIMITS.JPG_QUALITY_MAX_PERCENT
  );
  const maxImageResizePx = clampInteger(
    payload.maxImageResizePx,
    LIMITS.DEFAULT_MAX_IMAGE_RESIZE_PX,
    0,
    LIMITS.MAX_IMAGE_RESIZE_MAX_PX
  );
  const renameMode = payload.renameMode === ZIP_RENAME_MODES.SEQUENTIAL
    ? ZIP_RENAME_MODES.SEQUENTIAL
    : ZIP_RENAME_MODES.ORIGINAL;

  notifyProgress(requestId, 'zip', 0, items.length);

  try {
    let completed = 0;
    let lastError = null;
    const entries = new Array(items.length).fill(null);

    await runWithConcurrency(items, concurrency, async (item, index) => {
      if (buildController.signal.aborted) {
        throw new Error(buildController.signal.reason === CANCEL_REASON ? CANCEL_REASON : 'BUILD_ABORTED');
      }
      const targetUrl = item && typeof item.url === 'string' ? item.url : '';
      const rawExt = item && typeof item.ext === 'string' ? item.ext.toLowerCase() : extractUrlExtension(targetUrl);
      const { symbolId: urlSymbolId } = splitSvgSpriteUrl(targetUrl);
      const effectiveSymbolId = (item && item.symbolId) || urlSymbolId || '';
      const isSvgEntry = isSvgDataUrl(targetUrl)
        || rawExt === DEFAULT_FILENAMES.SVG_EXT
        || Boolean(effectiveSymbolId);
      const requestedFormat = item && typeof item.convertTo === 'string' ? item.convertTo.toLowerCase() : '';
      const needsConversion = (
        (requestedFormat === IMAGE_CONVERT_FORMATS.PNG || requestedFormat === IMAGE_CONVERT_FORMATS.JPG)
        && rawExt !== requestedFormat
        && !(requestedFormat === IMAGE_CONVERT_FORMATS.JPG && rawExt === 'jpeg')
      );

      try {
        let entryData;
        const outputExt = needsConversion
          ? requestedFormat
          : (isSvgEntry ? DEFAULT_FILENAMES.SVG_EXT : (rawExt || DEFAULT_FILENAMES.FALLBACK_EXT));
        const entryName = resolveZipEntryFilename(
          item && item.filename,
          outputExt,
          index,
          items.length,
          renameMode
        );
        if (needsConversion) {
          const convertedBlob = await rasterizeImageToBlob(
            targetUrl,
            requestedFormat,
            item.width || 0,
            item.height || 0,
            item.rasterSizePx || 0,
            buildController.signal,
            jpgQualityPercent,
            effectiveSymbolId,
            maxImageResizePx
          );
          const buf = await convertedBlob.arrayBuffer();
          if (byteTracker.bytes + buf.byteLength > LIMITS.MAX_HLS_BUFFER_BYTES) {
            throw new Error('STREAM_TOO_LARGE');
          }
          byteTracker.bytes += buf.byteLength;
          entryData = new Uint8Array(buf);
        } else if (isSvgEntry && (isSvgDataUrl(targetUrl) || isHttpUrl(targetUrl))) {
          const svgText = await resolveSvgSourceText(targetUrl, effectiveSymbolId, buildController.signal);
          const svgBytes = new TextEncoder().encode(svgText);
          if (byteTracker.bytes + svgBytes.byteLength > LIMITS.MAX_HLS_BUFFER_BYTES) {
            throw new Error('STREAM_TOO_LARGE');
          }
          byteTracker.bytes += svgBytes.byteLength;
          entryData = svgBytes;
        } else if (isRasterImageDataUrl(targetUrl)) {
          const rasterBlob = imageDataUrlToBlob(targetUrl, 'image/png');
          const buf = await rasterBlob.arrayBuffer();
          if (byteTracker.bytes + buf.byteLength > LIMITS.MAX_HLS_BUFFER_BYTES) {
            throw new Error('STREAM_TOO_LARGE');
          }
          byteTracker.bytes += buf.byteLength;
          entryData = new Uint8Array(buf);
        } else if (isHttpUrl(targetUrl)) {
          const buf = await fetchWithManagedTimeout(targetUrl, {
            responseMode: 'buffer',
            cancelSignal: buildController.signal,
            byteTracker,
            retries: LIMITS.SEGMENT_FETCH_RETRIES
          });
          entryData = new Uint8Array(buf);
        } else {
          throw new Error('INVALID_URL');
        }
        entries[index] = { name: entryName, data: entryData };
      } catch (err) {
        if (err && (err.message === CANCEL_REASON || err.message === 'BUILD_ABORTED' || err.message === 'STREAM_TOO_LARGE')) {
          throw err;
        }
        lastError = err;
      } finally {
        completed += 1;
        notifyProgress(requestId, 'zip', completed, items.length);
      }
    });

    if (buildController.signal.aborted && buildController.signal.reason === CANCEL_REASON) {
      throw new Error(CANCEL_REASON);
    }

    const validEntries = entries.filter(Boolean);
    if (validEntries.length === 0) {
      throw lastError || new Error('DOWNLOAD_FAILED');
    }

    const zipBlob = await buildZipBlobAsync(validEntries);
    const blobUrl = URL.createObjectURL(zipBlob);
    activeBlobUrls.add(blobUrl);
    return {
      blobUrl,
      outputExtension: DEFAULT_FILENAMES.ZIP_EXT,
      byteLength: zipBlob.size,
      entryCount: validEntries.length
    };
  } finally {
    buildController.abort(BUILD_FINISHED_REASON);
    activeBuildControllers.delete(requestId);
  }
}

function startTabCaptureRecording(payload) {
  return runTabCaptureRecording(payload, {
    activeTabCaptures,
    activeBuildControllers,
    activeBlobUrls,
    blobCleanupByUrl,
    notifyProgress
  });
}

function stopTabCaptureSessions(requestId = '') {
  runStopTabCaptureSessions(activeTabCaptures, requestId);
}

function isOffscreenExtensionSender(sender) {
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
 * Handles one message addressed to the offscreen runtime. Registered as a
 * runtime.onMessage listener by offscreen_entry.js (Chrome offscreen document)
 * or called directly by the in-process transport (Firefox background page).
 * @param {object} message
 * @param {object} sender
 * @param {(response?: any) => void} sendResponse
 * @returns {boolean} True when sendResponse will be called asynchronously.
 */
export function dispatchOffscreenMessage(message, sender, sendResponse) {
  if (!message || message.target !== OFFSCREEN_MESSAGE_TARGET) {
    return false;
  }

  const fromExtension = isOffscreenExtensionSender(sender);
  if (!fromExtension && message.type !== MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB) {
    sendResponse({ ok: false, error: 'FORBIDDEN_SENDER' });
    return false;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS) {
    pruneStaleMseAssemblies();
    const builds = [];
    for (const requestId of activeLiveRecorders.keys()) {
      builds.push({ requestId, url: '', done: 0, total: 0, isLiveRecord: true, isTabCapture: false, bytes: 0 });
    }
    for (const requestId of activeTabCaptures.keys()) {
      builds.push({ requestId, url: '', done: 0, total: 0, isLiveRecord: false, isTabCapture: true, bytes: 0 });
    }
    const uniqueActiveIds = new Set([
      ...activeBuildControllers.keys(),
      ...activeLiveRecorders.keys(),
      ...activeTabCaptures.keys(),
      ...mseAnimatedSources.keys()
    ]);
    const activeCount = uniqueActiveIds.size + activeMseAssemblies.size;
    sendResponse({
      ok: true,
      activeCount,
      activeBlobCount: activeBlobUrls.size,
      builds
    });
    return false;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB) {
    const requestId = message.requestId || `build_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    buildStreamBlob({
      playlistUrl: message.playlistUrl,
      originalUrl: message.originalUrl || message.playlistUrl,
      audioUrl: message.audioUrl || '',
      audioOnly: Boolean(message.audioOnly),
      audioFormat: message.audioFormat || AUDIO_EXPORT_FORMATS.M4A,
      progressiveMux: Boolean(message.progressiveMux),
      requestId,
      concurrency: message.concurrency,
      qualityPreference: message.qualityPreference
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'HLS_ERROR') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE) {
    const requestId = message.requestId || `live_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    recordLiveHlsBlob({
      playlistUrl: message.playlistUrl,
      originalUrl: message.originalUrl || message.playlistUrl,
      audioUrl: message.audioUrl || '',
      requestId,
      concurrency: message.concurrency,
      qualityPreference: message.qualityPreference,
      pollIntervalMs: message.pollIntervalMs,
      maxBufferBytes: message.maxBufferBytes
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'HLS_ERROR') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD) {
    if (message.requestId) {
      const recorder = activeLiveRecorders.get(message.requestId);
      if (recorder) {
        requestLiveRecorderStop(recorder);
      }
    } else {
      for (const recorder of activeLiveRecorders.values()) {
        requestLiveRecorderStop(recorder);
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB) {
    const requestId = message.requestId || `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    buildSubtitleBlob({
      subtitleUrl: message.subtitleUrl,
      subtitleFormat: message.subtitleFormat,
      requestId,
      concurrency: message.concurrency
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'HLS_ERROR') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB) {
    const mseResult = handleMseBlobMessage(message, sender);
    if (
      mseResult
      && mseResult.ok
      && mseResult.blobUrl
      && message.action === 'finalize'
      && message.audioOnly
      && (message.audioFormat === AUDIO_EXPORT_FORMATS.WAV || message.audioFormat === AUDIO_EXPORT_FORMATS.OPUS)
    ) {
      fetch(mseResult.blobUrl)
        .then((res) => res.arrayBuffer())
        .then((buf) => decodeMediaPartsToAudioBlob([buf], message.audioFormat, {
          durationHintSec: readMp4DurationSec(buf)
        }))
        .then(({ blob: outAudioBlob, extension }) => {
          URL.revokeObjectURL(mseResult.blobUrl);
          activeBlobUrls.delete(mseResult.blobUrl);
          const audioBlobUrl = URL.createObjectURL(outAudioBlob);
          activeBlobUrls.add(audioBlobUrl);
          sendResponse({
            ok: true,
            blobUrl: audioBlobUrl,
            outputExtension: extension,
            byteLength: outAudioBlob.size
          });
        })
        .catch((err) => {
          URL.revokeObjectURL(mseResult.blobUrl);
          activeBlobUrls.delete(mseResult.blobUrl);
          sendResponse({ ok: false, error: toErrorCode(err, 'NO_AUDIO_TRACK') });
        });
      return true;
    }
    sendResponse(mseResult);
    return false;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_CONVERT_IMAGE) {
    const requestId = message.requestId || `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    convertImageBlob({
      targetUrl: message.targetUrl,
      targetFormat: message.targetFormat,
      width: message.width,
      height: message.height,
      rasterSizePx: message.rasterSizePx,
      jpgQualityPercent: message.jpgQualityPercent,
      maxImageResizePx: message.maxImageResizePx,
      symbolId: message.symbolId || '',
      requestId
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'IMAGE_CONVERT_FAILED') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_EXTRACT_SVG_SYMBOL) {
    const requestId = message.requestId || `svg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    extractSvgSymbolBlob({
      targetUrl: message.targetUrl,
      symbolId: message.symbolId || '',
      requestId
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'DOWNLOAD_FAILED') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_DECODE_WAV) {
    const requestId = message.requestId || `aud_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    decodeDirectMediaToWav({
      targetUrl: message.targetUrl,
      audioFormat: message.audioFormat,
      requestId
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'NO_AUDIO_TRACK') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_BUILD_FILE_BLOB) {
    buildFileBlob({ requestId: message.requestId, url: message.url })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, DOWNLOAD_ERROR_CODES.GENERIC) }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_BUILD_ZIP_BLOB) {
    const requestId = message.requestId || `zip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    buildZipBlobArchive({
      items: message.items,
      concurrency: message.concurrency,
      jpgQualityPercent: message.jpgQualityPercent,
      maxImageResizePx: message.maxImageResizePx,
      renameMode: message.renameMode,
      requestId
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'DOWNLOAD_FAILED') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED) {
    const requestId = message.requestId || `anim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    if (typeof message.mseSourceRequestId === 'string' && message.mseSourceRequestId) {
      convertMseCaptureToAnimated({
        mseSourceRequestId: message.mseSourceRequestId,
        mseSourceTabId: message.mseSourceTabId,
        codecMime: typeof message.codecMime === 'string' ? message.codecMime : '',
        targetUrl: message.targetUrl,
        presetId: message.presetId || ANIMATED_EXPORT_PRESETS.GIF,
        fitMode: message.fitMode || ANIMATED_FIT_MODES.CONTAIN,
        startSec: message.startSec,
        durationSec: message.durationSec,
        packPrepare: message.packPrepare,
        requestId
      })
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'ANIMATED_CONVERT_FAILED') }));
      return true;
    }
    convertAnimatedMediaBlob({
      targetUrl: message.targetUrl,
      mimeType: message.mimeType || '',
      isStream: Boolean(message.isStream),
      presetId: message.presetId || ANIMATED_EXPORT_PRESETS.GIF,
      fitMode: message.fitMode || ANIMATED_FIT_MODES.CONTAIN,
      startSec: message.startSec,
      durationSec: message.durationSec,
      requestId
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'ANIMATED_CONVERT_FAILED') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK) {
    const requestId = message.requestId || `pack_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    buildStickerPackArchive({
      items: message.items,
      presetId: message.presetId || ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER,
      fitMode: message.fitMode || ANIMATED_FIT_MODES.CONTAIN,
      exportWastickers: Boolean(message.exportWastickers),
      packName: message.packName || DEFAULT_FILENAMES.STICKER_PACK_BASE,
      packAuthor: message.packAuthor || DEFAULT_FILENAMES.WASTICKERS_DEFAULT_AUTHOR,
      requestId
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'ANIMATED_CONVERT_FAILED') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_START_TAB_CAPTURE) {
    const requestId = message.requestId || `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    startTabCaptureRecording({
      streamId: message.streamId,
      originalUrl: message.originalUrl || '',
      tabCaptureBitrateMbps: message.tabCaptureBitrateMbps,
      requestId
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((err) => sendResponse({ ok: false, error: toErrorCode(err, 'TAB_CAPTURE_FAILED') }));
    return true;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_STOP_TAB_CAPTURE) {
    stopTabCaptureSessions(message.requestId || '');
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD) {
    if (message.requestId) {
      activeMseAssemblies.delete(message.requestId);
      mseAnimatedSources.delete(message.requestId);
      preparedPackEntries.delete(message.requestId);
      recordCancelledBuild(message.requestId);
      const controller = activeBuildControllers.get(message.requestId);
      if (controller) {
        controller.abort(CANCEL_REASON);
      }
    } else {
      activeMseAssemblies.clear();
      mseAnimatedSources.clear();
      preparedPackEntries.clear();
      for (const controller of activeBuildControllers.values()) {
        controller.abort(CANCEL_REASON);
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB) {
    if (message.blobUrl && activeBlobUrls.has(message.blobUrl)) {
      URL.revokeObjectURL(message.blobUrl);
      activeBlobUrls.delete(message.blobUrl);
      const cleanup = blobCleanupByUrl.get(message.blobUrl);
      if (typeof cleanup === 'function') {
        blobCleanupByUrl.delete(message.blobUrl);
        cleanup().catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
}
