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
  LIMITS,
  QUALITY_PREFERENCES,
  RETRYABLE_HTTP_STATUSES,
  STORAGE_KEYS
} from '../config/constants.js';
import { describeErrorReason, formatBytes } from '../popup/popup_helpers.js';
import {
  decodeBase64DataUri,
  decryptAes128Segment,
  importAes128Key,
  isBase64DataUri,
  resolveSegmentIv
} from '../shared/hls_crypto.js';
import {
  createDualFmp4StreamMuxer,
  createDualWebmStreamMuxer,
  createIncrementalTsTransmuxer
} from '../shared/streaming_mux.js';
import { computeInitSignature, sameInitSignature } from '../shared/fmp4_init_signature.js';
import { createPeriodRetimeGroup, createPeriodRetimer, readSingleTrack } from '../shared/fmp4_timeline.js';
import { resolveStreamPlan } from '../shared/stream_planner.js';
import { applyTranslations, getUiLanguage, t } from '../shared/i18n.js';
import { CANCEL_REASON } from '../shared/fetch_utils.js';
import { isHttpUrl } from '../shared/media_classifier.js';
import { clampInteger } from '../shared/settings.js';
import { toErrorCode } from '../shared/error_codes.js';

const RETRYABLE_HTTP_STATUS = new Set(RETRYABLE_HTTP_STATUSES);
const STREAM_ERROR_FALLBACK = 'STREAM_ERROR';

async function waitRetryBackoff(attempt, signal) {
  const baseMs = LIMITS.SEGMENT_RETRY_DELAY_MS;
  const delayMs = baseMs * (2 ** attempt);
  await new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error(CANCEL_REASON));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(CANCEL_REASON));
    };
    const timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, delayMs);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Creates an error that must never be retried by fetchWithRetry.
 * @param {string} message
 * @returns {Error}
 */
function createFatalError(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

function createAbortError() {
  return new DOMException('Aborted', 'AbortError');
}

/**
 * Races a pending read against an abort signal so a stalled body can be interrupted.
 * @param {Promise<any>} promise
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<any>}
 */
function abortable(promise, signal) {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Fetches a URL with retries, an idle timeout and an abort link that stay active
 * until the optional `consume` callback has fully read the body.
 * @param {Function} fetchFn
 * @param {string} url
 * @param {{ headers?: object, signal?: AbortSignal }} [options={}]
 * @param {((response: Response, touch: Function, ctl: { signal?: AbortSignal, pause: Function }) => Promise<any>) | null} [consume=null]
 *   Reads the body. `touch()` resets the idle timer, `ctl.pause()` suspends it (for slow sinks).
 *   Errors flagged `fatal` are never retried.
 * @returns {Promise<any>} The consume result, or the Response when no consume callback is given.
 */
async function fetchWithRetry(fetchFn, url, options = {}, consume = null) {
  const maxRetries = LIMITS.SEGMENT_FETCH_RETRIES;
  const timeoutMs = LIMITS.FETCH_TIMEOUT_MS;
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (options.signal && options.signal.aborted) {
      throw new Error(CANCEL_REASON);
    }
    if (attempt > 0) {
      await waitRetryBackoff(attempt - 1, options.signal);
    }
    const attemptController = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    let timer = null;
    const clearIdleTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const touch = () => {
      if (!attemptController) {
        return;
      }
      clearIdleTimer();
      timer = setTimeout(() => {
        timedOut = true;
        attemptController.abort();
      }, timeoutMs);
    };
    const onOuterAbort = () => {
      if (attemptController) {
        attemptController.abort();
      }
    };
    if (attemptController) {
      if (options.signal && typeof options.signal.addEventListener === 'function') {
        options.signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      touch();
    }
    try {
      const fetchOpts = attemptController
        ? { ...options, signal: attemptController.signal }
        : options;
      const response = await fetchFn(url, fetchOpts);
      if (response.ok) {
        if (!consume) {
          return response;
        }
        touch();
        return await consume(response, touch, {
          signal: attemptController ? attemptController.signal : undefined,
          pause: clearIdleTimer
        });
      }
      if (!RETRYABLE_HTTP_STATUS.has(response.status) && response.status < 500) {
        throw new Error(`HTTP_${response.status}`);
      }
      lastError = new Error(`HTTP_${response.status}`);
    } catch (err) {
      if (options.signal && options.signal.aborted) {
        throw new Error(CANCEL_REASON);
      }
      if (err && err.fatal) {
        throw (timedOut && err.name === 'AbortError') ? new Error('FETCH_TIMEOUT') : err;
      }
      if (timedOut) {
        lastError = new Error('FETCH_TIMEOUT');
      } else if (err && (err.name === 'AbortError' || err.message === CANCEL_REASON)) {
        throw new Error(CANCEL_REASON);
      } else if (err && typeof err.message === 'string' && /^HTTP_4\d\d$/.test(err.message)) {
        throw err;
      } else {
        lastError = err;
      }
    } finally {
      clearIdleTimer();
      if (options.signal && typeof options.signal.removeEventListener === 'function') {
        options.signal.removeEventListener('abort', onOuterAbort);
      }
    }
  }
  throw lastError || new Error('DOWNLOAD_FAILED');
}

/**
 * Normalizes a parsed `{ offset, length }` byte range; returns null for anything unusable.
 * @param {any} byteRange
 * @returns {{ offset: number, length: number } | null}
 */
function normalizeByteRange(byteRange) {
  if (
    byteRange &&
    typeof byteRange === 'object' &&
    Number.isFinite(byteRange.offset) &&
    Number.isFinite(byteRange.length) &&
    byteRange.offset >= 0 &&
    byteRange.length > 0
  ) {
    return { offset: byteRange.offset, length: byteRange.length };
  }
  return null;
}

/**
 * Builds the HTTP Range header value for a parsed byte range.
 * @param {{ offset: number, length: number } | null | undefined | ''} byteRange
 * @returns {string} Empty string when there is no usable range.
 */
export function formatRangeHeader(byteRange) {
  const range = normalizeByteRange(byteRange);
  return range ? `bytes=${range.offset}-${range.offset + range.length - 1}` : '';
}

function concatChunks(chunks, totalBytes) {
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/**
 * Reads a response body into memory with a hard size cap, an optional byte window
 * (skip/take, for servers that ignore Range) and idle-timer / abort integration.
 * @param {Response} response
 * @param {{ maxBytes: number, skipBytes?: number, takeBytes?: number, touch?: Function, ctl?: { signal?: AbortSignal } }} opts
 * @returns {Promise<Uint8Array>}
 */
async function readResponseBytes(response, opts) {
  const { maxBytes, skipBytes = 0, takeBytes = Infinity, touch = () => {}, ctl = {} } = opts;
  if (!response.body || typeof response.body.getReader !== 'function') {
    const whole = new Uint8Array(await abortable(response.arrayBuffer(), ctl.signal));
    const windowed = whole.subarray(skipBytes, Number.isFinite(takeBytes) ? skipBytes + takeBytes : undefined);
    if (windowed.byteLength > maxBytes) {
      throw createFatalError('STREAM_TOO_LARGE');
    }
    return windowed;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let seen = 0;
  let kept = 0;
  let finished = false;
  try {
    while (true) {
      const { value, done } = await abortable(reader.read(), ctl.signal);
      touch();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const start = Math.max(0, skipBytes - seen);
      seen += value.byteLength;
      if (start >= value.byteLength) {
        continue;
      }
      const slice = value.subarray(start, start + Math.min(value.byteLength - start, takeBytes - kept));
      kept += slice.byteLength;
      if (kept > maxBytes) {
        throw createFatalError('STREAM_TOO_LARGE');
      }
      chunks.push(slice);
      if (kept >= takeBytes) {
        break;
      }
    }
  } finally {
    if (!finished) {
      await Promise.resolve(reader.cancel()).catch(() => {});
    }
  }
  return concatChunks(chunks, kept);
}

/**
 * Creates the per-job store of full bodies fetched from servers that ignore Range.
 * `entries` maps a URL to `{ promise }` resolving to the full body, or null when it is not cacheable;
 * `bytes` is the total currently held, never above the cap.
 * `rangedUses` counts the byte-range requests per URL: a body is only worth buffering when it is requested at least twice.
 * @returns {{ entries: Map<string, { promise: Promise<Uint8Array | null> }>, bytes: number, released: boolean, rangedUses: Map<string, number> }}
 */
function createFullBodyCache() {
  return { entries: new Map(), bytes: 0, released: false, rangedUses: new Map() };
}

/**
 * The byte cap of a cache: `maxBytes` when the store sets one (tests), else the global limit.
 * @param {{ maxBytes?: number }} cache
 * @returns {number}
 */
function fullBodyCacheCap(cache) {
  return Number.isFinite(cache.maxBytes) ? cache.maxBytes : LIMITS.SAVER_FULL_BODY_CACHE_MAX_BYTES;
}

/**
 * Counts the byte-range segment requests of the given playlists per URL.
 * @param {{ rangedUses: Map<string, number> }} cache
 * @param {Array<object | null>} playlists
 */
function registerRangedUses(cache, playlists) {
  for (const playlist of playlists) {
    for (const seg of (playlist && playlist.segments) || []) {
      if (seg && seg.url && normalizeByteRange(seg.byteRange)) {
        cache.rangedUses.set(seg.url, (cache.rangedUses.get(seg.url) || 0) + 1);
      }
    }
  }
}

function releaseFullBodyCache(cache) {
  cache.released = true;
  cache.entries.clear();
  cache.bytes = 0;
}

// The cache of a job is found through its key cache, which every segment fetch already receives.
const fullBodyCaches = new WeakMap();

function parseContentLength(response) {
  const raw = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length')
    : null;
  const value = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : NaN;
}

/**
 * Reads a 200 answer to a ranged request: returns the requested window and, when the whole body
 * fits the remaining cache budget, the full body too (so later segments of the same URL can reuse it).
 * Past the budget it behaves like a plain windowed read and stops as soon as the window is complete.
 * @param {Response} response
 * @param {{ offset: number, length: number }} range
 * @param {{ maxBytes: number, budgetBytes: number, touch: Function, ctl: { signal?: AbortSignal } }} opts
 * @returns {Promise<{ window: Uint8Array, full: Uint8Array | null }>}
 */
async function readIgnoredRangeBody(response, range, opts) {
  const { maxBytes, budgetBytes, touch, ctl } = opts;
  const declaredLength = parseContentLength(response);
  let cacheable = !(declaredLength > budgetBytes);
  if (!response.body || typeof response.body.getReader !== 'function') {
    const whole = new Uint8Array(await abortable(response.arrayBuffer(), ctl.signal));
    const window = whole.subarray(range.offset, range.offset + range.length);
    if (window.byteLength > maxBytes) {
      throw createFatalError('STREAM_TOO_LARGE');
    }
    return { window, full: cacheable && whole.byteLength <= budgetBytes ? whole : null };
  }
  const reader = response.body.getReader();
  const windowChunks = [];
  let fullChunks = cacheable ? [] : null;
  let seen = 0;
  let windowKept = 0;
  let finished = false;
  try {
    while (true) {
      const { value, done } = await abortable(reader.read(), ctl.signal);
      touch();
      if (done) {
        finished = true;
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const start = Math.max(0, range.offset - seen);
      if (windowKept < range.length && start < value.byteLength) {
        const slice = value.subarray(start, start + Math.min(value.byteLength - start, range.length - windowKept));
        windowKept += slice.byteLength;
        if (windowKept > maxBytes) {
          throw createFatalError('STREAM_TOO_LARGE');
        }
        windowChunks.push(slice);
      }
      seen += value.byteLength;
      if (fullChunks) {
        if (seen > budgetBytes) {
          fullChunks = null;
        } else {
          fullChunks.push(value);
        }
      }
      if (!fullChunks && windowKept >= range.length) {
        break;
      }
    }
  } finally {
    if (!finished) {
      await Promise.resolve(reader.cancel()).catch(() => {});
    }
  }
  return {
    window: concatChunks(windowChunks, windowKept),
    full: fullChunks && finished ? concatChunks(fullChunks, seen) : null
  };
}

async function readResponseText(response, maxBytes, touch, ctl) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await abortable(response.text(), ctl.signal);
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw createFatalError('STREAM_TOO_LARGE');
    }
    return text;
  }
  const bytes = await readResponseBytes(response, { maxBytes, touch, ctl });
  return new TextDecoder().decode(bytes);
}

/**
 * Resolves a single segment fetch request into decrypted ArrayBuffer bytes.
 * @param {object} req
 * @param {AbortSignal} signal
 * @param {Function} fetchFn
 * @param {Map<string, Promise<CryptoKey>>} keyCache
 * @returns {Promise<ArrayBuffer>}
 */
async function fetchAndDecryptSegment(req, signal, fetchFn, keyCache) {
  const range = normalizeByteRange(req.byteRange);
  const headers = range ? { Range: formatRangeHeader(range) } : undefined;
  const bodyCache = range ? fullBodyCaches.get(keyCache) : null;
  let rawBytes = null;

  // A URL whose server ignored Range is fetched once: later segments slice the cached full body.
  let pending = null;
  if (bodyCache && !bodyCache.released) {
    const existing = bodyCache.entries.get(req.url);
    if (existing) {
      let full = null;
      try {
        full = await abortable(existing.promise, signal);
      } catch (err) {
        if (signal && signal.aborted) {
          throw new Error(CANCEL_REASON);
        }
        throw err;
      }
      if (full) {
        rawBytes = full.subarray(range.offset, range.offset + range.length);
        if (rawBytes.byteLength > LIMITS.MAX_HLS_BUFFER_BYTES) {
          throw createFatalError('STREAM_TOO_LARGE');
        }
      }
    } else if ((bodyCache.rangedUses.get(req.url) || 0) >= LIMITS.SAVER_FULL_BODY_CACHE_MIN_RANGED_USES) {
      let settle = () => {};
      const promise = new Promise((resolve) => { settle = resolve; });
      pending = { settle };
      bodyCache.entries.set(req.url, { promise });
    }
  }

  if (!rawBytes) {
    try {
      rawBytes = await fetchWithRetry(fetchFn, req.url, { headers, signal }, async (response, touch, ctl) => {
        // A 200 answer to a ranged request means the server ignored Range: slice the window out of the stream.
        const sliceFromFullBody = Boolean(range) && response.status !== 206;
        if (!sliceFromFullBody) {
          if (pending) {
            pending.settle(null);
          }
          return readResponseBytes(response, {
            maxBytes: LIMITS.MAX_HLS_BUFFER_BYTES,
            touch,
            ctl
          });
        }
        if (!pending) {
          return readResponseBytes(response, {
            maxBytes: LIMITS.MAX_HLS_BUFFER_BYTES,
            skipBytes: range.offset,
            takeBytes: range.length,
            touch,
            ctl
          });
        }
        const { window, full } = await readIgnoredRangeBody(response, range, {
          maxBytes: LIMITS.MAX_HLS_BUFFER_BYTES,
          budgetBytes: Math.max(0, fullBodyCacheCap(bodyCache) - bodyCache.bytes),
          touch,
          ctl
        });
        // Concurrent URLs each start with the whole budget: re-check against what is held now.
        if (full && !bodyCache.released && bodyCache.bytes + full.byteLength <= fullBodyCacheCap(bodyCache)) {
          bodyCache.bytes += full.byteLength;
          pending.settle(full);
        } else {
          pending.settle(null);
        }
        return window;
      });
    } finally {
      if (pending) {
        pending.settle(null);
      }
    }
  }
  const rawBuf = rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
  const keyUri = req.key && (req.key.keyUrl || req.key.uri);
  if (!keyUri) {
    return rawBuf;
  }

  let keyPromise = keyCache.get(keyUri);
  if (!keyPromise) {
    keyPromise = (async () => {
      if (isBase64DataUri(keyUri)) {
        return importAes128Key(decodeBase64DataUri(keyUri));
      }
      const keyBytes = await fetchWithRetry(fetchFn, keyUri, { signal }, (response, touch, ctl) => readResponseBytes(response, {
        maxBytes: LIMITS.MAX_KEY_FETCH_BYTES,
        touch,
        ctl
      }));
      return importAes128Key(keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength));
    })();
    keyCache.set(keyUri, keyPromise);
  }
  const cryptoKey = await keyPromise;
  const iv = resolveSegmentIv(req.key.ivHex, req.sequenceNumber);
  return decryptAes128Segment(rawBuf, cryptoKey, iv);
}

/**
 * Streams a direct progressive HTTP body reader directly to a FileSystemWritableFileStream.
 * A stall after bytes reached the disk fails with FETCH_TIMEOUT instead of retrying (a retry would duplicate data).
 * @param {string} targetUrl
 * @param {FileSystemWritableFileStream} writable
 * @param {{ fetchFn?: Function, signal?: AbortSignal, onProgress?: Function }} [options={}]
 * @returns {Promise<number>}
 */
export async function streamProgressiveResponseToWritable(targetUrl, writable, options = {}) {
  const fetchFn = options.fetchFn || fetch;
  const signal = options.signal;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  return fetchWithRetry(fetchFn, targetUrl, { signal }, async (response, touch, ctl) => {
    let totalWritten = 0;
    try {
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        let finished = false;
        try {
          while (true) {
            if (signal && signal.aborted) {
              throw new Error(CANCEL_REASON);
            }
            const { value, done } = await abortable(reader.read(), ctl.signal);
            touch();
            if (done) {
              finished = true;
              break;
            }
            if (value && value.byteLength > 0) {
              ctl.pause();
              await writable.write(value);
              totalWritten += value.byteLength;
              touch();
              onProgress(1, 1, totalWritten);
            }
          }
        } finally {
          if (!finished) {
            await Promise.resolve(reader.cancel()).catch(() => {});
          }
        }
        return totalWritten;
      }

      const fallbackBuf = await abortable(response.arrayBuffer(), ctl.signal);
      ctl.pause();
      await writable.write(fallbackBuf);
      totalWritten = fallbackBuf.byteLength;
      onProgress(1, 1, totalWritten);
      return totalWritten;
    } catch (err) {
      if (totalWritten > 0 && err && typeof err === 'object') {
        err.fatal = true;
      }
      throw err;
    }
  });
}

/**
 * Collects the indices of segments that start a new timeline (EXT-X-DISCONTINUITY).
 * Indices match the segment request list built by buildPlaylistSegmentRequests.
 * @param {object | null} playlist
 * @returns {Set<number>}
 */
function collectDiscontinuityIndices(playlist) {
  const indices = new Set();
  if (!playlist || !Array.isArray(playlist.segments)) {
    return indices;
  }
  for (let i = 0; i < playlist.segments.length; i += 1) {
    if (playlist.segments[i] && playlist.segments[i].discontinuity) {
      indices.add(i);
    }
  }
  return indices;
}

function buildPlaylistSegmentRequests(playlist) {
  const reqs = [];
  for (let i = 0; i < (playlist.segments || []).length; i += 1) {
    const seg = playlist.segments[i];
    reqs.push({
      url: seg.url,
      byteRange: seg.byteRange || '',
      key: seg.key || null,
      sequenceNumber: Number.isFinite(seg.sequenceNumber) ? seg.sequenceNumber : i,
      ...(Number.isInteger(seg.periodIndex) ? { periodIndex: seg.periodIndex } : {})
    });
  }
  return reqs;
}

/**
 * @param {Array<{ periodIndex?: number }>} reqs Segment requests of one track.
 * @returns {number[] | null} The period indices in order, without repeats; null when a request has none.
 */
function listPeriodSequence(reqs) {
  const sequence = [];
  for (const req of reqs) {
    if (!Number.isInteger(req.periodIndex)) {
      return null;
    }
    if (sequence[sequence.length - 1] !== req.periodIndex) {
      sequence.push(req.periodIndex);
    }
  }
  return sequence;
}

/**
 * Builds the re-timers that keep fMP4 decode times increasing across the periods of a static DASH
 * download, one per track and sharing one offset per period. Every track gets one or none: a track
 * without an fMP4 init of exactly one track (WebM, TS, ADTS, a muxed init, which the standard download
 * leaves alone too), a dynamic (live) manifest, a zero track id or timescale, a single period, or tracks that do not list the same
 * periods in the same order all mean no re-timing at all, so audio and video never end up shifted
 * differently.
 * @param {object | null} mediaPlaylist The playlist that carries isDynamic for the whole download.
 * @param {Array<{ init: Uint8Array | null, reqs: Array<{ periodIndex?: number }> }>} tracks
 * @returns {Array<ReturnType<typeof createPeriodRetimer> | null>} One entry per track.
 */
function createPeriodRetimers(mediaPlaylist, tracks) {
  const none = tracks.map(() => null);
  if (!mediaPlaylist || mediaPlaylist.isDynamic) {
    return none;
  }
  if (tracks.some((track) => !track.init || !readSingleTrack(track.init))) {
    return none;
  }
  const sequences = tracks.map((track) => listPeriodSequence(track.reqs));
  const [first] = sequences;
  if (!first || first.length < 2 || sequences.some((sequence) => !sequence || sequence.join() !== first.join())) {
    return none;
  }
  const group = createPeriodRetimeGroup();
  return tracks.map((track) => createPeriodRetimer({ init: track.init, group }));
}

/**
 * Re-times one fetched fMP4 segment to its period. The fetched buffer is returned as is when nothing
 * has to change (single period, no period index, re-timer stopped).
 * @param {ReturnType<typeof createPeriodRetimer> | null} retimer
 * @param {ArrayBuffer | Uint8Array | null} buf
 * @param {{ periodIndex?: number }} req
 * @returns {ArrayBuffer | Uint8Array | null}
 */
function retimeSegment(retimer, buf, req) {
  if (!retimer || !buf || !req || !Number.isInteger(req.periodIndex)) {
    return buf;
  }
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const out = retimer.retime(view, req.periodIndex);
  return out === view ? buf : out;
}

/**
 * Streams dual-track segmented fMP4 (video + separate audio init + segment pairs) directly to disk.
 * Merges `[ftyp?, combinedMoov]` upfront and rewrites audio fragment track IDs on the fly.
 * @param {object} mediaPlaylist
 * @param {object} audioPlaylist
 * @param {FileSystemWritableFileStream} writable
 * @param {object} ctx
 * @returns {Promise<number>}
 */
async function streamDualFmp4ToWritable(mediaPlaylist, audioPlaylist, writable, ctx) {
  const { concurrency, signal, fetchFn, keyCache, onProgress } = ctx;
  const videoSegReqs = buildPlaylistSegmentRequests(mediaPlaylist);
  const audioSegReqs = buildPlaylistSegmentRequests(audioPlaylist);
  if (videoSegReqs.length === 0) {
    throw new Error('EMPTY_PLAYLIST');
  }

  const totalUnits = 2 + videoSegReqs.length + audioSegReqs.length;
  const [videoInitBuf, audioInitBuf] = await Promise.all([
    fetchAndDecryptSegment(
      { url: mediaPlaylist.initSegmentUrl, byteRange: mediaPlaylist.initSegmentByteRange || '', key: null, sequenceNumber: 0 },
      signal,
      fetchFn,
      keyCache
    ),
    fetchAndDecryptSegment(
      { url: audioPlaylist.initSegmentUrl, byteRange: audioPlaylist.initSegmentByteRange || '', key: null, sequenceNumber: 0 },
      signal,
      fetchFn,
      keyCache
    )
  ]);

  const [videoRetimer, audioRetimer] = createPeriodRetimers(mediaPlaylist, [
    { init: new Uint8Array(videoInitBuf), reqs: videoSegReqs },
    { init: new Uint8Array(audioInitBuf), reqs: audioSegReqs }
  ]);
  const muxer = createDualFmp4StreamMuxer({
    videoInit: new Uint8Array(videoInitBuf),
    audioInit: new Uint8Array(audioInitBuf)
  });
  let totalBytesWritten = await writeParts(writable, muxer.start());
  let completedCount = 2;
  onProgress(completedCount, totalUnits, totalBytesWritten, true);

  const pairCount = Math.max(videoSegReqs.length, audioSegReqs.length);
  const stepWindow = Math.max(1, Math.floor(concurrency / 2));

  for (let start = 0; start < pairCount; start += stepWindow) {
    if (signal && signal.aborted) {
      throw new Error(CANCEL_REASON);
    }
    const end = Math.min(start + stepWindow, pairCount);
    const pairIndices = [];
    for (let idx = start; idx < end; idx += 1) {
      pairIndices.push(idx);
    }

    const pairBuffers = await Promise.all(
      pairIndices.map(async (idx) => {
        const vPromise = idx < videoSegReqs.length
          ? fetchAndDecryptSegment(videoSegReqs[idx], signal, fetchFn, keyCache)
          : Promise.resolve(null);
        const aPromise = idx < audioSegReqs.length
          ? fetchAndDecryptSegment(audioSegReqs[idx], signal, fetchFn, keyCache)
          : Promise.resolve(null);
        return Promise.all([vPromise, aPromise]);
      })
    );

    for (let i = 0; i < pairBuffers.length; i += 1) {
      if (signal && signal.aborted) {
        throw new Error(CANCEL_REASON);
      }
      const [vBuf, aBuf] = pairBuffers[i];
      const pairIdx = start + i;
      totalBytesWritten += await writeParts(writable, muxer.pushPair(
        pairIdx,
        retimeSegment(videoRetimer, vBuf, videoSegReqs[pairIdx]),
        retimeSegment(audioRetimer, aBuf, audioSegReqs[pairIdx])
      ));
      if (vBuf) {
        completedCount += 1;
      }
      if (aBuf) {
        completedCount += 1;
      }
      pairBuffers[i] = null;
      onProgress(completedCount, totalUnits, totalBytesWritten, true);
    }
  }

  return totalBytesWritten;
}

/**
 * Writes muxer output parts in order.
 * @param {FileSystemWritableFileStream} writable
 * @param {Array<Uint8Array>} parts
 * @returns {Promise<number>} bytes written
 */
async function writeParts(writable, parts) {
  let bytes = 0;
  for (const part of parts) {
    await writable.write(part);
    bytes += part.byteLength;
  }
  return bytes;
}

/**
 * Streams dual-track DASH WebM (video + audio init + cluster pairs) directly to disk.
 * @param {object} mediaPlaylist
 * @param {object} audioPlaylist
 * @param {FileSystemWritableFileStream} writable
 * @param {object} ctx
 * @returns {Promise<number>}
 */
async function streamDualWebmToWritable(mediaPlaylist, audioPlaylist, writable, ctx) {
  const { concurrency, signal, fetchFn, keyCache, onProgress } = ctx;
  const videoSegReqs = buildPlaylistSegmentRequests(mediaPlaylist);
  const audioSegReqs = buildPlaylistSegmentRequests(audioPlaylist);
  const videoInitReq = mediaPlaylist.initSegmentUrl
    ? { url: mediaPlaylist.initSegmentUrl, byteRange: mediaPlaylist.initSegmentByteRange || '', key: null, sequenceNumber: 0 }
    : videoSegReqs.shift();
  const audioInitReq = audioPlaylist.initSegmentUrl
    ? { url: audioPlaylist.initSegmentUrl, byteRange: audioPlaylist.initSegmentByteRange || '', key: null, sequenceNumber: 0 }
    : audioSegReqs.shift();
  if (!videoInitReq || !audioInitReq) {
    throw new Error('EMPTY_PLAYLIST');
  }
  const totalUnits = 2 + videoSegReqs.length + audioSegReqs.length;
  const [videoInitBuf, audioInitBuf] = await Promise.all([
    fetchAndDecryptSegment(videoInitReq, signal, fetchFn, keyCache),
    fetchAndDecryptSegment(audioInitReq, signal, fetchFn, keyCache)
  ]);
  const muxer = createDualWebmStreamMuxer({
    videoInit: videoInitBuf,
    audioInit: audioInitBuf,
    emitVideoInitClusters: !mediaPlaylist.initSegmentUrl,
    emitAudioInitClusters: !audioPlaylist.initSegmentUrl
  });
  let totalBytesWritten = await writeParts(writable, muxer.start());
  let completedCount = 2;
  onProgress(completedCount, totalUnits, totalBytesWritten, true);

  const pairCount = Math.max(videoSegReqs.length, audioSegReqs.length);
  const stepWindow = Math.max(1, Math.floor(concurrency / 2));
  for (let start = 0; start < pairCount; start += stepWindow) {
    if (signal && signal.aborted) {
      throw new Error(CANCEL_REASON);
    }
    const end = Math.min(start + stepWindow, pairCount);
    const pairIndices = Array.from({ length: end - start }, (_, k) => start + k);
    const pairBuffers = await Promise.all(
      pairIndices.map((idx) => Promise.all([
        idx < videoSegReqs.length ? fetchAndDecryptSegment(videoSegReqs[idx], signal, fetchFn, keyCache) : null,
        idx < audioSegReqs.length ? fetchAndDecryptSegment(audioSegReqs[idx], signal, fetchFn, keyCache) : null
      ]))
    );
    for (let i = 0; i < pairBuffers.length; i += 1) {
      const [vBuf, aBuf] = pairBuffers[i];
      totalBytesWritten += await writeParts(writable, muxer.pushPair(start + i, vBuf, aBuf));
      if (vBuf) {
        completedCount += 1;
      }
      if (aBuf) {
        completedCount += 1;
      }
      pairBuffers[i] = null;
      onProgress(completedCount, totalUnits, totalBytesWritten, true);
    }
  }
  return totalBytesWritten;
}

/**
 * Streams dual-track playlists requiring incremental transmuxing (HLS TS video + separate audio,
 * or fMP4 video + ADTS AAC / TS / WebM Opus audio) directly to disk in bounded windows.
 * @param {object} mediaPlaylist
 * @param {object} audioPlaylist
 * @param {FileSystemWritableFileStream} writable
 * @param {object} ctx
 * @returns {Promise<number>}
 */
async function streamDualMixedToWritable(mediaPlaylist, audioPlaylist, writable, ctx) {
  const { concurrency, signal, fetchFn, keyCache, onProgress, TransmuxerCtor } = ctx;
  const videoSegReqs = buildPlaylistSegmentRequests(mediaPlaylist);
  const audioSegReqs = buildPlaylistSegmentRequests(audioPlaylist);
  if (videoSegReqs.length === 0) {
    throw new Error('EMPTY_PLAYLIST');
  }
  const hasVideoInit = Boolean(mediaPlaylist.initSegmentUrl);
  const hasAudioInit = Boolean(audioPlaylist.initSegmentUrl);
  const videoInitBytes = hasVideoInit
    ? new Uint8Array(await fetchAndDecryptSegment({ url: mediaPlaylist.initSegmentUrl, byteRange: mediaPlaylist.initSegmentByteRange || '', key: null, sequenceNumber: 0 }, signal, fetchFn, keyCache))
    : null;
  const audioInitBytes = hasAudioInit
    ? new Uint8Array(await fetchAndDecryptSegment({ url: audioPlaylist.initSegmentUrl, byteRange: audioPlaylist.initSegmentByteRange || '', key: null, sequenceNumber: 0 }, signal, fetchFn, keyCache))
    : null;
  // Not re-timed across DASH periods: re-timing needs two fMP4 inits, and that case takes the dual fMP4
  // path. TS and ADTS tracks have their own timeline handling.
  const muxer = createDualFmp4StreamMuxer({
    TransmuxerCtor,
    videoInit: videoInitBytes,
    audioInit: audioInitBytes,
    audioMimeType: audioPlaylist.mimeType,
    videoDiscontinuities: collectDiscontinuityIndices(mediaPlaylist),
    audioDiscontinuities: collectDiscontinuityIndices(audioPlaylist),
    videoSegmentCount: videoSegReqs.length,
    audioSegmentCount: audioSegReqs.length
  });

  let totalBytesWritten = 0;
  let completedCount = (hasVideoInit ? 1 : 0) + (hasAudioInit ? 1 : 0);
  const totalUnits = completedCount + videoSegReqs.length + audioSegReqs.length;
  const pairCount = Math.max(videoSegReqs.length, audioSegReqs.length);
  const stepWindow = Math.max(1, Math.floor(concurrency / 2));
  for (let start = 0; start < pairCount; start += stepWindow) {
    if (signal && signal.aborted) {
      throw new Error(CANCEL_REASON);
    }
    const end = Math.min(start + stepWindow, pairCount);
    const pairIndices = Array.from({ length: end - start }, (_, k) => start + k);
    const pairBuffers = await Promise.all(
      pairIndices.map((idx) => Promise.all([
        idx < videoSegReqs.length ? fetchAndDecryptSegment(videoSegReqs[idx], signal, fetchFn, keyCache) : null,
        idx < audioSegReqs.length ? fetchAndDecryptSegment(audioSegReqs[idx], signal, fetchFn, keyCache) : null
      ]))
    );

    for (let i = 0; i < pairBuffers.length; i += 1) {
      const [vBuf, aBuf] = pairBuffers[i];
      totalBytesWritten += await writeParts(writable, muxer.pushPair(pairIndices[i], vBuf, aBuf));
      if (vBuf) {
        completedCount += 1;
      }
      if (aBuf) {
        completedCount += 1;
      }
      pairBuffers[i] = null;
      onProgress(completedCount, totalUnits, totalBytesWritten, true);
    }
  }
  totalBytesWritten += await writeParts(writable, muxer.finish());
  return totalBytesWritten;
}

/**
 * Streams an HLS or DASH manifest directly to disk chunk-by-chunk without exceeding RAM caps.
 * Processes segment batches in bounded sliding windows and immediately flushes ordered chunks.
 * @param {object} job
 * @param {FileSystemWritableFileStream} writable
 * @param {{ fetchFn?: Function, signal?: AbortSignal, onProgress?: Function, onPlan?: (plan: { segmentsTruncated: boolean }) => void, bodyCache?: object }} [options={}]
 *   `onPlan` is called once, after the plan and the audio track are resolved, with whether the stream
 *   was planned only in part (segment limit reached).
 *   `bodyCache` is an optional store for full bodies of servers that ignore Range (inspectable in tests);
 *   it is always emptied when the job ends or is cancelled.
 * @returns {Promise<number>}
 */
export async function streamPlaylistToWritable(job, writable, options = {}) {
  const keyCache = new Map();
  const bodyCache = options.bodyCache || createFullBodyCache();
  if (!(bodyCache.rangedUses instanceof Map)) {
    bodyCache.rangedUses = new Map();
  }
  fullBodyCaches.set(keyCache, bodyCache);
  try {
    return await runPlaylistStream(job, writable, options, keyCache);
  } finally {
    releaseFullBodyCache(bodyCache);
  }
}

/**
 * Tells whether the periods of a static DASH track use init segments that are really incompatible. One
 * output file can carry a single init, so such a track cannot be streamed to disk as is. Each distinct
 * init (URL plus byte range) is fetched once, at most LIMITS.MAX_DASH_PERIOD_INIT_FETCHES, and compared
 * with the first one by signature: different URLs with identical content (common with ad insertion) are
 * compatible. Any doubt answers false (no refusal): an init without URL, a period declaring several
 * inits, too many distinct inits, a failed fetch (an abort still propagates), or an init whose
 * signature cannot be read.
 * @param {{ periodInits?: Array<{ periodIndex?: number, initSegmentUrl?: string | null, initSegmentByteRange?: { offset: number, length: number } | null }> } | null} playlist
 * @param {(init: { url: string, byteRange: { offset: number, length: number } | null }) => Promise<ArrayBuffer>} fetchInit
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<boolean>}
 */
async function hasIncompatiblePeriodInits(playlist, fetchInit, signal) {
  if (!playlist || !Array.isArray(playlist.periodInits)) {
    return false;
  }
  const distinct = new Map();
  const periods = new Set();
  for (const entry of playlist.periodInits) {
    if (!entry || !entry.initSegmentUrl || !Number.isInteger(entry.periodIndex) || periods.has(entry.periodIndex)) {
      return false;
    }
    periods.add(entry.periodIndex);
    const range = entry.initSegmentByteRange || null;
    const key = `${entry.initSegmentUrl}#${range ? `${range.offset}-${range.length}` : ''}`;
    if (!distinct.has(key)) {
      distinct.set(key, { url: entry.initSegmentUrl, byteRange: range });
    }
  }
  if (distinct.size < 2 || distinct.size > LIMITS.MAX_DASH_PERIOD_INIT_FETCHES) {
    return false;
  }
  const loaded = [];
  for (const init of distinct.values()) {
    try {
      const bytes = new Uint8Array(await fetchInit(init));
      loaded.push({ bytes, signature: computeInitSignature(bytes) });
    } catch (err) {
      if (signal && signal.aborted) {
        throw err;
      }
      return false;
    }
  }
  const first = loaded[0];
  return loaded.slice(1).some((other) => (
    Boolean(first.signature)
    && Boolean(other.signature)
    && !sameInitSignature(first.signature, other.signature, first.bytes, other.bytes)
  ));
}

async function runPlaylistStream(job, writable, options, keyCache) {
  const fetchFn = options.fetchFn || fetch;
  const signal = options.signal;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

  const rootUrl = job.url || job.playlistUrl;
  const preferredVariantUrl = job.playlistUrl || job.url;
  const preferredAudioUrl = typeof job.audioUrl === 'string' ? job.audioUrl : '';
  if (!isHttpUrl(rootUrl)) {
    throw new Error('INVALID_URL');
  }

  if (!job.isStream) {
    return streamProgressiveResponseToWritable(preferredVariantUrl, writable, options);
  }

  const qualityPref = job.qualityPreference || QUALITY_PREFERENCES.BEST;
  const plan = await resolveStreamPlan({
    masterOrMediaUrl: rootUrl,
    preferredVariantUrl,
    qualityPreference: qualityPref,
    preferredAudioUrl,
    allowLiveHls: true,
    allowLiveDash: true,
    encryptedErrorCode: 'DRM_PROTECTED',
    fetchText: async (url) => {
      return fetchWithRetry(
        fetchFn,
        url,
        { signal },
        (response, touch, ctl) => readResponseText(response, LIMITS.MAX_TEXT_FETCH_BYTES, touch, ctl)
      );
    }
  });
  const mediaPlaylist = plan.mediaPlaylist;
  let audioPlaylist = plan.audioPlaylist;
  if (
    mediaPlaylist.mimeType === 'video/webm' &&
    audioPlaylist &&
    (audioPlaylist.mimeType || '').toLowerCase() !== 'audio/webm'
  ) {
    audioPlaylist = null;
  }

  if (typeof options.onPlan === 'function') {
    options.onPlan({
      segmentsTruncated: mediaPlaylist.segmentsTruncated === true
        || Boolean(audioPlaylist && audioPlaylist.segmentsTruncated === true)
    });
  }

  registerRangedUses(fullBodyCaches.get(keyCache), [mediaPlaylist, audioPlaylist]);

  if (mediaPlaylist.drmEncrypted || (mediaPlaylist.encrypted && !mediaPlaylist.decryptableAes128)) {
    throw new Error('DRM_PROTECTED');
  }

  // The stream is written once and cannot be re-planned: periods with another init would corrupt the file.
  // A dynamic (live) manifest is out of scope of period handling: the refusal would be false for it.
  if (!mediaPlaylist.isDynamic) {
    const fetchInit = (init) => fetchAndDecryptSegment(
      { url: init.url, byteRange: init.byteRange, key: null },
      signal,
      fetchFn,
      keyCache
    );
    if (
      (await hasIncompatiblePeriodInits(mediaPlaylist, fetchInit, signal))
      || (await hasIncompatiblePeriodInits(audioPlaylist, fetchInit, signal))
    ) {
      throw new Error('MIXED_PERIOD_INITS');
    }
  }

  // Whole-file WebM video + WebM audio is muxed by the dual WebM path below (each file is split into init + clusters).
  const isProgressiveWebmPair = Boolean(
    mediaPlaylist.isProgressive &&
    audioPlaylist &&
    mediaPlaylist.mimeType === 'video/webm' &&
    audioPlaylist.mimeType === 'audio/webm'
  );
  if (mediaPlaylist.isProgressive && !isProgressiveWebmPair) {
    if (audioPlaylist) {
      throw new Error('PROGRESSIVE_AUDIO_UNSUPPORTED');
    }
    const progressiveUrl = Array.isArray(mediaPlaylist.segments) && mediaPlaylist.segments[0]
      ? mediaPlaylist.segments[0].url
      : '';
    if (!progressiveUrl) {
      throw new Error('EMPTY_PLAYLIST');
    }
    return streamProgressiveResponseToWritable(progressiveUrl, writable, options);
  }

  const concurrency = clampInteger(
    job.concurrency,
    LIMITS.HLS_FETCH_CONCURRENCY,
    LIMITS.MIN_HLS_CONCURRENCY,
    LIMITS.MAX_HLS_CONCURRENCY
  );
  const TransmuxerCtor = options.TransmuxerCtor
    || (globalThis.muxjs && globalThis.muxjs.Transmuxer);

  if (
    mediaPlaylist.mimeType === 'video/webm' &&
    audioPlaylist &&
    audioPlaylist.mimeType === 'audio/webm'
  ) {
    return streamDualWebmToWritable(mediaPlaylist, audioPlaylist, writable, {
      concurrency,
      signal,
      fetchFn,
      keyCache,
      onProgress
    });
  }

  if (
    mediaPlaylist.initSegmentUrl &&
    audioPlaylist &&
    audioPlaylist.initSegmentUrl &&
    mediaPlaylist.mimeType !== 'video/webm' &&
    audioPlaylist.mimeType !== 'audio/webm'
  ) {
    return streamDualFmp4ToWritable(mediaPlaylist, audioPlaylist, writable, {
      concurrency,
      signal,
      fetchFn,
      keyCache,
      onProgress
    });
  }

  if (
    audioPlaylist &&
    Array.isArray(audioPlaylist.segments) &&
    audioPlaylist.segments.length > 0 &&
    mediaPlaylist.mimeType !== 'video/webm' &&
    (mediaPlaylist.initSegmentUrl || typeof TransmuxerCtor === 'function')
  ) {
    return streamDualMixedToWritable(mediaPlaylist, audioPlaylist, writable, {
      concurrency,
      signal,
      fetchFn,
      keyCache,
      onProgress,
      TransmuxerCtor
    });
  }

  const requests = [];
  if (mediaPlaylist.initSegmentUrl) {
    requests.push({
      url: mediaPlaylist.initSegmentUrl,
      byteRange: mediaPlaylist.initSegmentByteRange || '',
      key: null,
      sequenceNumber: 0
    });
  }
  requests.push(...buildPlaylistSegmentRequests(mediaPlaylist));
  if (requests.length === 0) {
    throw new Error('EMPTY_PLAYLIST');
  }
  const shouldTransmuxTs = Boolean(
    typeof TransmuxerCtor === 'function'
    && !mediaPlaylist.initSegmentUrl
    && mediaPlaylist.outputExtension === DEFAULT_FILENAMES.HLS_TS_EXT
  );
  // Transmuxing only happens without an init entry, so request indices equal segment indices here.
  const discontinuitySet = collectDiscontinuityIndices(mediaPlaylist);

  const transmuxer = shouldTransmuxTs ? createIncrementalTsTransmuxer(TransmuxerCtor) : null;
  // The init request is first (and carries no period index): the re-timer is built from it once it is fetched.
  let periodRetimer = null;
  let wroteInitSegment = false;

  let totalBytesWritten = 0;
  let completedCount = 0;

  // Fetch in ordered windows of `concurrency` size so memory stays bounded to one window.
  for (let start = 0; start < requests.length; start += concurrency) {
    if (signal && signal.aborted) {
      throw new Error(CANCEL_REASON);
    }
    const batch = requests.slice(start, start + concurrency);
    const buffers = await Promise.all(
      batch.map((req) => fetchAndDecryptSegment(req, signal, fetchFn, keyCache))
    );
    for (let i = 0; i < buffers.length; i += 1) {
      if (signal && signal.aborted) {
        throw new Error(CANCEL_REASON);
      }
      const chunk = buffers[i];
      if (transmuxer) {
        const segIdx = start + i;
        transmuxer.push(chunk, { discontinuity: segIdx > 0 && discontinuitySet.has(segIdx) });
        if (segIdx === requests.length - 1 || i === buffers.length - 1) {
          const flushed = transmuxer.flush();
          const outParts = !wroteInitSegment && flushed.initSegment
            ? [flushed.initSegment, ...flushed.fragments]
            : flushed.fragments;
          if (flushed.initSegment) {
            wroteInitSegment = true;
          }
          totalBytesWritten += await writeParts(writable, outParts);
        }
      } else {
        if (!transmuxer && mediaPlaylist.initSegmentUrl && start + i === 0) {
          [periodRetimer] = createPeriodRetimers(mediaPlaylist, [
            { init: new Uint8Array(chunk), reqs: requests.slice(1) }
          ]);
        }
        const toWrite = retimeSegment(periodRetimer, chunk, requests[start + i]);
        await writable.write(toWrite);
        totalBytesWritten += toWrite.byteLength;
      }
      completedCount += 1;
      buffers[i] = null;
      onProgress(completedCount, requests.length, totalBytesWritten, shouldTransmuxTs);
    }
  }

  return totalBytesWritten;
}

/**
 * Controller managing the direct-to-disk streaming page UI and File System Access workflow.
 * @param {object} [deps={}]
 * @returns {object}
 */
export function createStreamSaverController(deps = {}) {
  const doc = deps.documentRef || document;
  const win = deps.windowRef || window;
  const chromeApi = deps.chromeApi || chrome;
  const translateFn = deps.translateFn || t;
  const getLangFn = deps.getUiLanguageFn || getUiLanguage;
  const applyI18nFn = deps.applyTranslationsFn || applyTranslations;
  const fetchFn = deps.fetchFn || fetch;

  const els = {
    sourceUrl: doc.getElementById('sourceUrl'),
    startBtn: doc.getElementById('startBtn'),
    cancelBtn: doc.getElementById('cancelBtn'),
    progressTrack: doc.getElementById('progressTrack'),
    progressBar: doc.getElementById('progressBar'),
    statusText: doc.getElementById('statusText'),
    statusAnnouncer: doc.getElementById('statusAnnouncer')
  };

  let activeJob = null;
  let activeAbortController = null;
  let announcedBucket = -1;
  let cancelHadFocus = false;

  /**
   * Updates status line text and visual tone. The visible line is not a live region: what screen
   * readers hear goes through the separate announcer, so per-segment ticks stay silent.
   * @param {string} message
   * @param {'neutral' | 'error' | 'done'} [tone='neutral']
   * @param {{ announce?: boolean }} [options={}] announce=false updates the visible text only.
   */
  function setStatus(message, tone = 'neutral', options = {}) {
    if (els.statusText) {
      els.statusText.textContent = message;
      els.statusText.classList.toggle('is-error', tone === 'error');
      els.statusText.classList.toggle('is-done', tone === 'done');
    }
    if (options.announce !== false && els.statusAnnouncer) {
      els.statusAnnouncer.textContent = message;
    }
  }

  /**
   * Announces progress only when it enters a new milestone bucket
   * (every LIMITS.PROGRESS_ANNOUNCE_STEP_PERCENT percent, 0 percent excluded).
   * @param {number} done
   * @param {number} total
   */
  function announceProgress(done, total) {
    if (!els.statusAnnouncer || !(total > 0)) {
      return;
    }
    const percent = Math.max(0, Math.min(100, (done / total) * 100));
    const bucket = Math.floor(percent / LIMITS.PROGRESS_ANNOUNCE_STEP_PERCENT);
    if (bucket < 1 || bucket <= announcedBucket) {
      return;
    }
    announcedBucket = bucket;
    els.statusAnnouncer.textContent = translateFn(
      'saver_status_milestone',
      [String(bucket * LIMITS.PROGRESS_ANNOUNCE_STEP_PERCENT)]
    );
  }

  /**
   * Updates progress bar percentage.
   * @param {number} done
   * @param {number} total
   */
  function setProgress(done, total) {
    if (!els.progressBar) {
      return;
    }
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    els.progressBar.style.width = `${pct}%`;
    if (els.progressTrack && typeof els.progressTrack.setAttribute === 'function') {
      els.progressTrack.setAttribute('aria-valuenow', String(pct));
    }
  }

  /**
   * Validates picker options read from session storage (untrusted shape).
   * @param {unknown} raw
   * @returns {{startIn: string, id: string}|{}} Safe options to spread, or an empty object.
   */
  function sanitizePickerOptions(raw) {
    if (
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      typeof raw.startIn === 'string' &&
      raw.startIn &&
      typeof raw.id === 'string' &&
      raw.id
    ) {
      return { startIn: raw.startIn, id: raw.id };
    }
    return {};
  }

  /**
   * Opens the native save file picker (under user click gesture) and streams segments directly to disk.
   */
  async function handleStartClick() {
    if (!activeJob) {
      setStatus(translateFn('saver_error_missing_job'), 'error');
      return;
    }
    if (typeof win.showSaveFilePicker !== 'function') {
      setStatus(translateFn('saver_error_unsupported'), 'error');
      return;
    }

    let fileHandle;
    try {
      fileHandle = await win.showSaveFilePicker({
        suggestedName: activeJob.suggestedFilename || `${DEFAULT_FILENAMES.BASE}.${DEFAULT_FILENAMES.HLS_FMP4_EXT}`,
        ...sanitizePickerOptions(activeJob.pickerOptions)
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        setStatus(translateFn('saver_status_cancelled'));
        return;
      }
      setStatus(translateFn('saver_error_failed', [describeErrorReason('PICKER_FAILED', translateFn)]), 'error');
      return;
    }

    activeAbortController = new AbortController();
    announcedBucket = -1;
    cancelHadFocus = false;
    if (els.startBtn) {
      els.startBtn.disabled = true;
    }
    if (els.cancelBtn) {
      els.cancelBtn.classList.remove('hidden');
      els.cancelBtn.disabled = false;
    }
    setStatus(translateFn('saver_status_preparing'));
    setProgress(0, 1);

    let writable = null;
    let planTruncated = false;
    try {
      writable = await fileHandle.createWritable();
      const totalBytes = await streamPlaylistToWritable(activeJob, writable, {
        fetchFn,
        signal: activeAbortController.signal,
        onPlan: (plan) => {
          planTruncated = plan.segmentsTruncated === true;
        },
        onProgress: (done, total, bytes, transmuxing) => {
          setProgress(done, total);
          setStatus(translateFn(
            transmuxing ? 'saver_status_transmuxing' : 'saver_status_streaming',
            [String(done), String(total), formatBytes(bytes)]
          ), 'neutral', { announce: false });
          announceProgress(done, total);
        }
      });
      await writable.close();
      writable = null;
      setProgress(1, 1);
      setStatus(
        planTruncated
          ? translateFn('saver_status_done_truncated', [formatBytes(totalBytes), String(LIMITS.MAX_DASH_TIMELINE_SEGMENTS)])
          : translateFn('saver_status_done', [formatBytes(totalBytes)]),
        'done'
      );
    } catch (err) {
      if (writable && typeof writable.abort === 'function') {
        await writable.abort().catch(() => {});
      }
      if (err && (err.name === 'AbortError' || err.message === CANCEL_REASON)) {
        setStatus(translateFn('saver_status_cancelled'));
      } else {
        setStatus(translateFn('saver_error_failed', [describeErrorReason(toErrorCode(err, STREAM_ERROR_FALLBACK), translateFn)]), 'error');
      }
    } finally {
      // Stop in-flight sibling fetches of a failed run; a no-op when the run ended or was cancelled
      if (activeAbortController) {
        activeAbortController.abort();
      }
      activeAbortController = null;
      if (els.startBtn) {
        els.startBtn.disabled = false;
      }
      if (els.cancelBtn) {
        // Hiding the focused Cancel button would drop keyboard focus to the page: hand it to Start first.
        if (
          (cancelHadFocus || doc.activeElement === els.cancelBtn)
          && els.startBtn
          && typeof els.startBtn.focus === 'function'
        ) {
          els.startBtn.focus();
        }
        els.cancelBtn.classList.add('hidden');
      }
      cancelHadFocus = false;
    }
  }

  /**
   * Aborts an active disk streaming transfer.
   */
  function handleCancelClick() {
    cancelHadFocus = Boolean(els.cancelBtn) && doc.activeElement === els.cancelBtn;
    if (activeAbortController) {
      activeAbortController.abort();
    }
    if (els.cancelBtn) {
      els.cancelBtn.disabled = true;
    }
  }

  /**
   * Initializes page i18n labels, loads the session job payload, and attaches button handlers.
   * @returns {Promise<void>}
   */
  async function init() {
    doc.documentElement.lang = getLangFn();
    applyI18nFn(doc);

    if (els.startBtn) {
      els.startBtn.addEventListener('click', handleStartClick);
    }
    if (els.cancelBtn) {
      els.cancelBtn.addEventListener('click', handleCancelClick);
    }

    const search = win.location && typeof win.location.search === 'string' ? win.location.search : '';
    const params = new URLSearchParams(search);
    const jobId = params.get('jobId') || '';
    const sessionApi = chromeApi && chromeApi.storage && chromeApi.storage.session;
    if (!jobId || !sessionApi || typeof sessionApi.get !== 'function') {
      if (els.startBtn) {
        els.startBtn.disabled = true;
      }
      setStatus(translateFn('saver_error_missing_job'), 'error');
      return;
    }

    const key = `${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}${jobId}`;
    let stored = null;
    try {
      stored = await sessionApi.get(key);
    } catch {
      stored = null;
    }
    activeJob = (stored && stored[key]) || null;
    if (!activeJob) {
      if (els.startBtn) {
        els.startBtn.disabled = true;
      }
      setStatus(translateFn('saver_error_missing_job'), 'error');
      return;
    }
    if (els.sourceUrl) {
      els.sourceUrl.textContent = activeJob.playlistUrl || activeJob.url || '-';
    }
    if (typeof win.showSaveFilePicker !== 'function') {
      if (els.startBtn) {
        els.startBtn.disabled = true;
      }
      setStatus(translateFn('saver_error_unsupported'), 'error');
      return;
    }
    setStatus(translateFn('saver_status_ready'));
  }

  return {
    els,
    init,
    handleStartClick,
    handleCancelClick
  };
}

if (typeof document !== 'undefined') {
  createStreamSaverController().init();
}
