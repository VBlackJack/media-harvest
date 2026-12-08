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

/*
 * Real download flows for the Chromium end-to-end run. Every flow is driven from the
 * extension popup page with chrome.runtime.sendMessage (no UI clicks), then verified
 * byte for byte on the file Chrome wrote to the download directory.
 *
 * Flows: direct MP4, HLS VOD (fMP4), ZIP batch export, live recording refused without
 * recordLive, live recording stopped by the user, live recording that ends by itself, and
 * referer-scope (master on one host, init and segments on a second host, all behind a Referer
 * gate; see referer_scope.mjs).
 *
 * What the live flows cover: the raw hand-off path, where a single-track fragmented MP4
 * live stream is spooled to the OPFS live spool once per playlist poll and then handed
 * off verbatim as the final file. The stop flow proves mid-recording that the build is
 * live, that its byte count strictly grows and that a spool entry exists (hard proofs),
 * then checks the final file bytes, box structure and contiguous segments (hard) and that
 * the spool entries are cleaned up after the recording for both live flows (hard, with a
 * generous timeout).
 *
 * Best effort only: because OPFS createWritable only publishes data when the stream is
 * closed, the spool file that becomes the output exists solely between finalize and
 * cleanup. An in-page sampler with time-bounded OPFS operations tries to catch it. If it
 * observes a non-empty spool file, its largest size must equal the final recorded file
 * length (hard failure otherwise: a real discrepancy). If it observes nothing non-empty
 * (the race was lost, for example on a slow runner) the flow does not fail and logs a note
 * with the sampler counters instead. The sampler summary is always logged.
 *
 * What they do NOT prove: that data reached the disk before the stop (the spool file is
 * only readable after finalize, so a spool that buffered everything until finalize still
 * passes), that the finalize-time spool file was observed on every run, and nothing about
 * dual-track or WebM muxing or the MPEG-TS transmux paths. The MPEG-TS transmux and dual-track
 * path (H.264 TS video plus a packed AAC rendition, muxed in the offscreen document) is covered
 * by the separate flow "live-ts-aac" in live_transmux_flows.mjs.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDirectMp4,
  buildPng,
  describeBoxTypes,
  expectedLiveFile,
  expectedVodFile,
  readSegmentIndices,
  DIRECT_MP4_DEFAULT_BYTES,
  OPFS_SPOOL_DIR,
  PATH_DIRECT_MP4,
  PATH_IMAGE_A,
  PATH_IMAGE_B,
  PATH_LIVE_END_PLAYLIST,
  PATH_LIVE_PLAYLIST,
  PATH_VOD_PLAYLIST,
  PNG_IMAGE_A,
  PNG_IMAGE_B,
  VOD_SEGMENT_COUNT
} from './fixtures.mjs';
import {
  PATH_REFERER_MASTER,
  REFERER_FIRST_HOST,
  REFERER_SECOND_HOST,
  buildRefererPageUrl,
  countRefererRequestsOnHost,
  describeRefererLog,
  findRefererViolations
} from './referer_scope.mjs';
import { readZipEntries } from './zip_reader.mjs';

const MSG_DOWNLOAD_MEDIA = 'DOWNLOAD_MEDIA';
const MSG_EXPORT_BATCH_ZIP = 'EXPORT_BATCH_ZIP';
const MSG_STOP_LIVE_RECORD = 'STOP_LIVE_RECORD';
const MSG_GET_ACTIVE_BUILDS = 'GET_ACTIVE_BUILDS';

const FILE_DIRECT = 'e2e_direct.mp4';
const FILE_VOD = 'e2e_vod.mp4';
const FILE_LIVE = 'e2e_live.mp4';
const FILE_LIVE_END = 'e2e_live_end.mp4';
const FILE_LIVE_NEG = 'e2e_live_neg.mp4';
const ZIP_BASE_NAME = 'e2e_batch';
const ZIP_FILE_NAME = 'e2e_batch.zip';
const ZIP_ENTRY_A = 'a.png';
const ZIP_ENTRY_B = 'b.png';

const REQUEST_LIVE = 'e2elive1';
const REQUEST_LIVE_END = 'e2elive2';
const REQUEST_LIVE_NEG = 'e2eliveneg';
const REQUEST_VOD = 'e2evod1';
const REQUEST_DIRECT = 'e2edirect1';
const REQUEST_ZIP = 'e2ezip1';
const FILE_REFERER_SCOPE = 'e2e_referer_scope.mp4';
const REQUEST_REFERER_SCOPE = 'e2erefererscope1';
const FLOW_REFERER_SCOPE = 'referer-scope';
const SPOOL_PREFIX = `${REQUEST_LIVE}_v_`;
const PAGE_STATE_KEY = '__e2e';
const RESPONSE_KEY_LIVE = 'live';
const SPOOL_SUFFIX = '.bin';

const LIVE_POLL_INTERVAL_MS = 300;
const LIVE_PLAYLIST_GETS_BEFORE_PROOF = 7;
const LIVE_MIN_SEGMENTS = 6;
const LIVE_MIN_DONE = 3;
const MP4_HEAD_BOX_TYPES = ['ftyp', 'moov'];
const MP4_FRAGMENT_BOX_TYPES = ['moof', 'mdat'];
const LIVE_ERROR_NOT_RECORDING = 'LIVE_STREAM';

const LIVE_RESET_FLOWS = new Set(['live-stop', 'live-ends-by-itself']);
const DOWNLOAD_COMPLETE_TIMEOUT_MS = 20000;
const RESPONSE_TIMEOUT_MS = 30000;
const LIVE_GETS_TIMEOUT_MS = 30000;
const BUILDS_PROOF_TIMEOUT_MS = 30000;
const SPOOL_CLEANUP_TIMEOUT_MS = 30000;
const SPOOL_PROOF_TIMEOUT_MS = 30000;
const SHORT_POLL_MS = 150;
const DOWNLOAD_POLL_MS = 250;
const BUILDS_PAIR_GAP_MS = 600;
const SPOOL_SAMPLER_YIELD_MS = 1;
const SPOOL_SAMPLER_OP_TIMEOUT_MS = 500;
const SPOOL_SAMPLER_MAX_MS = 20000;
const SPOOL_POST_RESPONSE_WINDOW_MS = 1500;
const SPOOL_SAMPLER_READ_TIMEOUT_MS = 5000;
const EMPTY_SAMPLER_STATE = Object.freeze({ maxSize: 0, found: false, samples: 0, timeouts: 0, done: false });
const READ_RETRY_COUNT = 3;
const READ_RETRY_DELAY_MS = 200;

/**
 * Pauses for a number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Evaluates an expression in the popup page and returns its JSON-serializable value.
 * Only short operations may await a promise here (CdpClient has a 15 s request timeout).
 * A runner without CDP (Firefox over WebDriver BiDi) supplies ctx.evaluate(expression,
 * awaitPromise) instead of ctx.cdp and ctx.sessionId.
 * @param {{cdp?: object, sessionId?: string, evaluate?: (expression: string, awaitPromise: boolean) => Promise<*>}} ctx
 * @param {string} expression
 * @param {boolean} [awaitPromise=false]
 * @returns {Promise<*>}
 */
export async function evalInPage(ctx, expression, awaitPromise = false) {
  if (typeof ctx.evaluate === 'function') {
    return ctx.evaluate(expression, awaitPromise);
  }
  const res = await ctx.cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true
  }, ctx.sessionId);
  if (res.exceptionDetails) {
    const detail = res.exceptionDetails.exception && res.exceptionDetails.exception.description
      ? res.exceptionDetails.exception.description
      : res.exceptionDetails.text;
    throw new Error(`Page evaluation failed: ${detail}`);
  }
  return res.result ? res.result.value : undefined;
}

/**
 * Sends an extension message without awaiting the response. The response is stored on the
 * page under window.__e2e[key + '_r'] so that long operations never hold a CDP request.
 * @param {{cdp: object, sessionId: string}} ctx
 * @param {string} key
 * @param {object} message
 * @returns {Promise<void>}
 */
export async function startMessage(ctx, key, message) {
  await evalInPage(ctx, `(() => {
    window.__e2e = window.__e2e || {};
    delete window.__e2e[${JSON.stringify(`${key}_r`)}];
    window.__e2e[${JSON.stringify(key)}] = chrome.runtime.sendMessage(${JSON.stringify(message)})
      .then((r) => { window.__e2e[${JSON.stringify(`${key}_r`)}] = r === undefined ? null : r; })
      .catch((e) => { window.__e2e[${JSON.stringify(`${key}_r`)}] = { ok: false, error: 'SEND_FAILED: ' + e.message }; });
    return true;
  })()`);
}

/**
 * Reads the response stored by startMessage, or undefined while it is still pending.
 * @param {{cdp: object, sessionId: string}} ctx
 * @param {string} key
 * @returns {Promise<object|null|undefined>}
 */
async function peekResponse(ctx, key) {
  return evalInPage(ctx, `(window.__e2e || {})[${JSON.stringify(`${key}_r`)}]`);
}

/**
 * Sends a message and waits for its response with an explicit deadline.
 * @param {object} ctx
 * @param {string} key Unique page-side key.
 * @param {object} message
 * @param {number} timeoutMs
 * @returns {Promise<object>}
 */
export async function sendAndWait(ctx, key, message, timeoutMs) {
  await startMessage(ctx, key, message);
  return waitResponse(ctx, key, timeoutMs);
}

/**
 * Polls the stored response of a message until the deadline.
 * @param {object} ctx
 * @param {string} key
 * @param {number} timeoutMs
 * @returns {Promise<object>}
 */
export async function waitResponse(ctx, key, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await peekResponse(ctx, key);
    if (response !== undefined) {
      return response;
    }
    await sleep(SHORT_POLL_MS);
  }
  throw new Error(`No response for "${key}" within ${timeoutMs}ms`);
}

/**
 * Sends a short extension message and returns its response.
 * @param {object} ctx
 * @param {object} message
 * @returns {Promise<object>}
 */
export function sendShort(ctx, message) {
  return evalInPage(ctx, `chrome.runtime.sendMessage(${JSON.stringify(message)})`, true);
}

/**
 * Lists the entry names of the extension spool directory inside the origin private file
 * system (an absent directory counts as empty).
 * @param {object} ctx
 * @returns {Promise<Array<string>>}
 */
function listSpoolDir(ctx) {
  return evalInPage(ctx, `(async () => {
    const root = await navigator.storage.getDirectory();
    let dir;
    try {
      dir = await root.getDirectoryHandle(${JSON.stringify(OPFS_SPOOL_DIR)});
    } catch (err) {
      if (err && err.name === 'NotFoundError') return [];
      throw err;
    }
    const names = [];
    for await (const [name] of dir.entries()) names.push(name);
    return names;
  })()`, true);
}

/**
 * Waits for a download to complete and returns its absolute path and size.
 * @param {object} ctx
 * @param {number} downloadId
 * @param {number} [timeoutMs=DOWNLOAD_COMPLETE_TIMEOUT_MS]
 * @returns {Promise<{filename: string, fileSize: number}>}
 */
export async function waitDownloadComplete(ctx, downloadId, timeoutMs = DOWNLOAD_COMPLETE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const items = await evalInPage(
      ctx,
      `chrome.downloads.search({ id: ${Number(downloadId)} })`,
      true
    );
    last = items && items[0] ? items[0] : null;
    if (last && last.state === 'complete') {
      return { filename: String(last.filename), fileSize: Number(last.fileSize) };
    }
    if (last && last.state === 'interrupted') {
      assert.fail(`Download ${downloadId} interrupted: ${last.error || 'unknown error'}`);
    }
    await sleep(DOWNLOAD_POLL_MS);
  }
  assert.fail(`Download ${downloadId} did not complete within ${timeoutMs}ms (last item: ${JSON.stringify(last)})`);
}

/**
 * Reads a file, retrying briefly because antivirus scanners can lock fresh files on Windows.
 * @param {string} filePath
 * @returns {Promise<Buffer>}
 */
export async function readFileWithRetry(filePath) {
  let lastError = null;
  for (let attempt = 0; attempt < READ_RETRY_COUNT; attempt += 1) {
    try {
      return fs.readFileSync(filePath);
    } catch (err) {
      lastError = err;
      await sleep(READ_RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

/**
 * Normalizes a path for comparison: symlinks and 8.3 short names are resolved when the path
 * exists (otherwise it is only made absolute), and the result is case-folded on Windows.
 * @param {string} value
 * @returns {string}
 */
export function normalizePath(value) {
  let resolved;
  try {
    resolved = fs.realpathSync.native(value);
  } catch {
    resolved = path.resolve(value);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Asserts that a completed download is the expected file in the download directory.
 * @param {object} ctx
 * @param {{filename: string}} done
 * @param {string} expectedName
 */
export function assertDownloadLocation(ctx, done, expectedName) {
  assert.equal(path.basename(done.filename), expectedName, `unexpected download file name: ${done.filename}`);
  assert.equal(
    normalizePath(path.dirname(done.filename)),
    normalizePath(ctx.downloadDir),
    `download written outside the download directory: ${done.filename}`
  );
}

/**
 * Serializes the observable fixture server state for failure messages.
 * @param {object} routes
 * @returns {string}
 */
function describeStats(routes) {
  const live = routes.stats.live;
  const liveend = routes.stats.liveend;
  return JSON.stringify({
    live: { gets: live.playlistGets, highest: live.highestExposed, served: [...live.segmentsServed].sort((a, b) => a - b) },
    liveend: { gets: liveend.playlistGets, highest: liveend.highestExposed, served: [...liveend.segmentsServed].sort((a, b) => a - b) },
    vod: [...routes.stats.vod.segmentsServed].sort((a, b) => a - b)
  });
}

/**
 * Best-effort snapshot of the background builds for failure messages.
 * @param {object} ctx
 * @returns {Promise<string>}
 */
async function describeBuilds(ctx) {
  try {
    return JSON.stringify(await sendShort(ctx, { type: MSG_GET_ACTIVE_BUILDS }));
  } catch (err) {
    return `unavailable (${err.message})`;
  }
}

/**
 * Runs one named flow, logs its elapsed time and decorates failures with the flow name
 * and the last observed state.
 * @param {object} ctx
 * @param {string} name
 * @param {() => Promise<void>} body
 * @returns {Promise<void>}
 */
export async function runFlow(ctx, name, body) {
  const started = Date.now();
  try {
    await body();
  } catch (err) {
    const builds = await describeBuilds(ctx);
    const wrapped = new Error(
      `E2E flow "${name}" failed: ${err && err.message ? err.message : err}\n  stats: ${describeStats(ctx.routes)}\n  builds: ${builds}`
    );
    wrapped.cause = err;
    throw wrapped;
  }
  ctx.log(`  flow ${name}: ok (${Date.now() - started} ms)`);
}

/**
 * Asserts that a message response is a successful download start and returns its id.
 * @param {*} response
 * @returns {number}
 */
export function requireDownloadId(response) {
  assert.ok(response && response.ok === true, `expected ok response, got ${JSON.stringify(response)}`);
  assert.ok(Number.isInteger(response.downloadId), `expected integer downloadId, got ${JSON.stringify(response)}`);
  return response.downloadId;
}

/**
 * Sends a download message, waits for the file and returns its bytes.
 * @param {object} ctx
 * @param {string} key
 * @param {object} message
 * @param {string} expectedName
 * @returns {Promise<{bytes: Buffer, done: {filename: string, fileSize: number}}>}
 */
async function downloadAndRead(ctx, key, message, expectedName) {
  const response = await sendAndWait(ctx, key, message, RESPONSE_TIMEOUT_MS);
  const downloadId = requireDownloadId(response);
  const done = await waitDownloadComplete(ctx, downloadId);
  assertDownloadLocation(ctx, done, expectedName);
  const bytes = await readFileWithRetry(done.filename);
  return { bytes, done };
}

/**
 * Asserts that the box layout is ftyp, moov then alternating moof and mdat boxes.
 * @param {Uint8Array} bytes
 * @param {number} fragmentCount Expected number of moof/mdat pairs.
 */
function assertFragmentedLayout(bytes, fragmentCount) {
  const expected = [...MP4_HEAD_BOX_TYPES];
  for (let i = 0; i < fragmentCount; i += 1) {
    expected.push(...MP4_FRAGMENT_BOX_TYPES);
  }
  assert.deepEqual(describeBoxTypes(bytes), expected, 'unexpected top-level box layout');
}

/**
 * Asserts the recorded indices are contiguous from 0 and returns them.
 * @param {Uint8Array} bytes
 * @returns {Array<number>}
 */
export function assertContiguousIndices(bytes) {
  const indices = readSegmentIndices(bytes);
  indices.forEach((value, position) => {
    assert.equal(value, position, `segment indices are not contiguous from 0 (gap or duplicate at position ${position}): ${JSON.stringify(indices)}`);
  });
  return indices;
}

/**
 * Polls a condition until it returns a truthy value or the deadline expires.
 * @param {() => Promise<*>} probe
 * @param {number} timeoutMs
 * @param {number} intervalMs
 * @returns {Promise<*>} The last probe result (truthy on success).
 */
export async function pollUntil(probe, timeoutMs, intervalMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) {
      return last;
    }
    await sleep(intervalMs);
  }
  return last;
}

/**
 * Finds the active build entry of a request in a GET_ACTIVE_BUILDS response.
 * @param {*} response
 * @param {string} requestId
 * @returns {object|undefined}
 */
export function findBuild(response, requestId) {
  return response && Array.isArray(response.builds)
    ? response.builds.find((entry) => entry.requestId === requestId)
    : undefined;
}

/**
 * Proves the live recording is in progress: it reports isLiveRecord, progress and a byte
 * count that strictly grows between two reads, and an OPFS spool file exists.
 * @param {object} ctx
 */
async function proveLiveSpool(ctx) {
  let lastPair = null;
  const pairOk = await pollUntil(async () => {
    const first = await sendShort(ctx, { type: MSG_GET_ACTIVE_BUILDS });
    await sleep(BUILDS_PAIR_GAP_MS);
    const second = await sendShort(ctx, { type: MSG_GET_ACTIVE_BUILDS });
    lastPair = { first, second };
    const a = findBuild(first, REQUEST_LIVE);
    const b = findBuild(second, REQUEST_LIVE);
    return Boolean(
      a && b
      && b.isLiveRecord === true
      && b.done >= LIVE_MIN_DONE
      && b.bytes > 0
      && b.bytes > a.bytes
    );
  }, BUILDS_PROOF_TIMEOUT_MS, SHORT_POLL_MS);
  assert.ok(pairOk, `live build did not show growing progress: ${JSON.stringify(lastPair)}`);

  let names = [];
  const spoolOk = await pollUntil(async () => {
    names = await listSpoolDir(ctx);
    return names.some((name) => name.startsWith(SPOOL_PREFIX) && name.endsWith(SPOOL_SUFFIX));
  }, SPOOL_PROOF_TIMEOUT_MS, SHORT_POLL_MS);
  assert.ok(spoolOk,`no OPFS spool file "${SPOOL_PREFIX}*${SPOOL_SUFFIX}" while recording; OPFS spool directory: ${JSON.stringify(names)}`);
}

/**
 * Asserts that no spool file of a request is left in the OPFS spool directory.
 * @param {object} ctx
 * @param {string} requestId
 */
export async function assertSpoolCleaned(ctx, requestId) {
  let leftovers = [];
  const clean = await pollUntil(async () => {
    const names = await listSpoolDir(ctx);
    leftovers = names.filter((name) => name.startsWith(`${requestId}_`));
    return leftovers.length === 0;
  }, SPOOL_CLEANUP_TIMEOUT_MS, SHORT_POLL_MS);
  assert.ok(clean, `OPFS spool of "${requestId}" not cleaned up after the recording: ${JSON.stringify(leftovers)}`);
}

/**
 * Starts an in-page loop that samples the size of the live spool file. It runs without any
 * CDP round trip. Every OPFS operation it performs is bounded by a timeout, so a slow or
 * hung getFile or directory iteration never blocks the loop. It stops when a non-empty size
 * was seen, when a wall-clock window elapsed after the response stored under the given key
 * arrived (the response can arrive before the sampler catches the file), when it is
 * cancelled, or when the overall cap expires. It records the largest size ever observed.
 * A file that vanishes between two samples (cleanup race) is tolerated and looked up again.
 * @param {object} ctx
 * @param {string} responseKey Key given to startMessage for the recording request.
 * @returns {Promise<void>}
 */
async function startSpoolSampler(ctx, responseKey) {
  await evalInPage(ctx, `(() => {
    const state = { maxSize: 0, found: false, samples: 0, timeouts: 0, done: false, cancelled: false };
    window[${JSON.stringify(PAGE_STATE_KEY)}] = window[${JSON.stringify(PAGE_STATE_KEY)}] || {};
    window[${JSON.stringify(PAGE_STATE_KEY)}].spoolSampler = state;
    const yieldTurn = () => new Promise((resolve) => setTimeout(resolve, ${SPOOL_SAMPLER_YIELD_MS}));
    const TIMED_OUT = Symbol('timed-out');
    const bounded = (promise) => {
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), ${SPOOL_SAMPLER_OP_TIMEOUT_MS});
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    };
    const findSpoolHandle = async (root) => {
      const dir = await root.getDirectoryHandle(${JSON.stringify(OPFS_SPOOL_DIR)});
      for await (const [name, entry] of dir.entries()) {
        if (name.startsWith(${JSON.stringify(SPOOL_PREFIX)}) && name.endsWith(${JSON.stringify(SPOOL_SUFFIX)})) {
          return entry;
        }
      }
      return null;
    };
    (async () => {
      const deadline = Date.now() + ${SPOOL_SAMPLER_MAX_MS};
      let handle = null;
      let responseSeenAt = 0;
      try {
        const root = await bounded(navigator.storage.getDirectory());
        if (root === TIMED_OUT) {
          state.timeouts += 1;
          return;
        }
        while (Date.now() < deadline && !state.cancelled) {
          if (!responseSeenAt && window[${JSON.stringify(PAGE_STATE_KEY)}][${JSON.stringify(`${responseKey}_r`)}] !== undefined) {
            responseSeenAt = Date.now();
          }
          if (state.maxSize > 0 || (responseSeenAt && Date.now() - responseSeenAt >= ${SPOOL_POST_RESPONSE_WINDOW_MS})) {
            break;
          }
          try {
            if (!handle) {
              const found = await bounded(findSpoolHandle(root));
              if (found === TIMED_OUT) {
                state.timeouts += 1;
              } else {
                handle = found;
              }
            }
            if (handle) {
              const file = await bounded(handle.getFile());
              if (file === TIMED_OUT) {
                state.timeouts += 1;
              } else {
                state.found = true;
                state.maxSize = Math.max(state.maxSize, file.size);
              }
            }
          } catch (err) {
            handle = null;
          }
          state.samples += 1;
          await yieldTurn();
        }
      } finally {
        state.done = true;
      }
    })();
    return true;
  })()`);
}

/**
 * Reads what the spool sampler observed. It waits a bounded time for the sampler to finish
 * and never fails because the sampler is slow: on timeout it cancels the sampler, reads the
 * current snapshot and reports timedOut. A missing state yields an empty snapshot.
 * @param {object} ctx
 * @returns {Promise<{maxSize: number, found: boolean, samples: number, timeouts: number, done: boolean, timedOut: boolean}>}
 */
async function readSpoolSampler(ctx) {
  const expression = `(window[${JSON.stringify(PAGE_STATE_KEY)}] || {}).spoolSampler`;
  const finished = await pollUntil(async () => {
    const current = await evalInPage(ctx, expression);
    return current && current.done ? current : null;
  }, SPOOL_SAMPLER_READ_TIMEOUT_MS, SHORT_POLL_MS);
  if (finished) {
    return { ...EMPTY_SAMPLER_STATE, ...finished, timedOut: false };
  }
  await evalInPage(ctx, `(() => {
    const state = (window[${JSON.stringify(PAGE_STATE_KEY)}] || {}).spoolSampler;
    if (state) state.cancelled = true;
    return true;
  })()`);
  const snapshot = await evalInPage(ctx, expression);
  return { ...EMPTY_SAMPLER_STATE, ...(snapshot || {}), timedOut: true };
}

/**
 * Formats a sampler snapshot for the run log.
 * @param {{maxSize: number, found: boolean, samples: number, timeouts: number, timedOut: boolean}} sampled
 * @param {number} expectedLength
 * @returns {string}
 */
function describeSampler(sampled, expectedLength) {
  return `max ${sampled.maxSize} bytes (expected ${expectedLength}), found ${sampled.found}, samples ${sampled.samples}, op timeouts ${sampled.timeouts}, sampler timed out ${sampled.timedOut}`;
}

/**
 * Flow 1: direct MP4 download.
 * @param {object} ctx
 */
async function flowDirect(ctx) {
  const { bytes, done } = await downloadAndRead(ctx, 'direct', {
    type: MSG_DOWNLOAD_MEDIA,
    payload: { url: `${ctx.baseUrl}${PATH_DIRECT_MP4}`, filename: FILE_DIRECT, requestId: REQUEST_DIRECT }
  }, FILE_DIRECT);
  assert.equal(done.fileSize, DIRECT_MP4_DEFAULT_BYTES, 'reported file size');
  assert.ok(bytes.equals(buildDirectMp4()), 'direct MP4 bytes differ from the served fixture');
}

/**
 * Flow 2: HLS VOD (fMP4) download.
 * @param {object} ctx
 */
async function flowVod(ctx) {
  const { bytes } = await downloadAndRead(ctx, 'vod', {
    type: MSG_DOWNLOAD_MEDIA,
    payload: { url: `${ctx.baseUrl}${PATH_VOD_PLAYLIST}`, isStream: true, filename: FILE_VOD, requestId: REQUEST_VOD }
  }, FILE_VOD);
  assertFragmentedLayout(bytes, VOD_SEGMENT_COUNT);
  assert.ok(Buffer.from(expectedVodFile()).equals(bytes), 'VOD bytes differ from init + segments 0..3');
  const served = [...ctx.routes.stats.vod.segmentsServed].sort((a, b) => a - b);
  assert.deepEqual(served, Array.from({ length: VOD_SEGMENT_COUNT }, (_, i) => i), 'VOD segments served');
}

/**
 * Flow 3: batch ZIP export of two PNG images.
 * @param {object} ctx
 */
async function flowZip(ctx) {
  const { bytes } = await downloadAndRead(ctx, 'zip', {
    type: MSG_EXPORT_BATCH_ZIP,
    payload: {
      items: [
        { url: `${ctx.baseUrl}${PATH_IMAGE_A}`, ext: 'png', filename: ZIP_ENTRY_A },
        { url: `${ctx.baseUrl}${PATH_IMAGE_B}`, ext: 'png', filename: ZIP_ENTRY_B }
      ],
      filename: ZIP_BASE_NAME,
      requestId: REQUEST_ZIP
    }
  }, ZIP_FILE_NAME);
  const entries = readZipEntries(bytes);
  assert.deepEqual(entries.map((entry) => entry.name), [ZIP_ENTRY_A, ZIP_ENTRY_B], 'ZIP entry names');
  const expectedA = buildPng(PNG_IMAGE_A.width, PNG_IMAGE_A.height, PNG_IMAGE_A.color);
  const expectedB = buildPng(PNG_IMAGE_B.width, PNG_IMAGE_B.height, PNG_IMAGE_B.color);
  entries.forEach((entry) => assert.equal(entry.crcOk, true, `CRC mismatch for ${entry.name}`));
  assert.ok(expectedA.equals(Buffer.from(entries[0].data)), 'a.png content differs');
  assert.ok(expectedB.equals(Buffer.from(entries[1].data)), 'b.png content differs');
  assert.equal(entries[0].size, expectedA.length, 'a.png size');
  assert.equal(entries[1].size, expectedB.length, 'b.png size');
}

/**
 * Flow 4: a live playlist without recordLive must be refused and write no file.
 * @param {object} ctx
 */
async function flowLiveRefused(ctx) {
  const response = await sendAndWait(ctx, 'liveneg', {
    type: MSG_DOWNLOAD_MEDIA,
    payload: {
      url: `${ctx.baseUrl}${PATH_LIVE_PLAYLIST}`,
      isStream: true,
      filename: FILE_LIVE_NEG,
      requestId: REQUEST_LIVE_NEG
    }
  }, RESPONSE_TIMEOUT_MS);
  assert.ok(response && response.ok === false, `expected a refusal, got ${JSON.stringify(response)}`);
  assert.equal(response.error, LIVE_ERROR_NOT_RECORDING, `unexpected error code: ${JSON.stringify(response)}`);
  const stem = path.basename(FILE_LIVE_NEG, path.extname(FILE_LIVE_NEG));
  const leftovers = fs.readdirSync(ctx.downloadDir).filter((name) => name.startsWith(stem));
  assert.deepEqual(leftovers, [], 'a file was written for a refused live stream');
}

/**
 * Flow 5: live recording stopped by the user, with mid-recording spool proof.
 * Hard proofs: live build with strictly growing bytes, a spool file while recording, final
 * file bytes and structure, spool cleanup afterwards, and (only when the sampler caught a
 * non-empty spool file after finalize) that its largest size equals the final recording
 * length. Best effort: catching that file at all; a miss is logged, not failed.
 * @param {object} ctx
 */
async function flowLiveStop(ctx) {
  await startMessage(ctx, RESPONSE_KEY_LIVE, {
    type: MSG_DOWNLOAD_MEDIA,
    payload: {
      url: `${ctx.baseUrl}${PATH_LIVE_PLAYLIST}`,
      isStream: true,
      recordLive: true,
      pollIntervalMs: LIVE_POLL_INTERVAL_MS,
      filename: FILE_LIVE,
      requestId: REQUEST_LIVE
    }
  });
  const reached = await pollUntil(
    async () => ctx.routes.stats.live.playlistGets >= LIVE_PLAYLIST_GETS_BEFORE_PROOF,
    LIVE_GETS_TIMEOUT_MS,
    SHORT_POLL_MS
  );
  assert.ok(reached, `live playlist was polled only ${ctx.routes.stats.live.playlistGets} time(s) within ${LIVE_GETS_TIMEOUT_MS}ms`);

  await proveLiveSpool(ctx);

  await startSpoolSampler(ctx, RESPONSE_KEY_LIVE);
  const stopResponse = await sendShort(ctx, { type: MSG_STOP_LIVE_RECORD, requestId: REQUEST_LIVE });
  assert.ok(stopResponse && stopResponse.ok === true, `STOP_LIVE_RECORD answered ${JSON.stringify(stopResponse)}`);

  const response = await waitResponse(ctx, RESPONSE_KEY_LIVE, RESPONSE_TIMEOUT_MS);
  const downloadId = requireDownloadId(response);
  const done = await waitDownloadComplete(ctx, downloadId);
  assertDownloadLocation(ctx, done, FILE_LIVE);
  const bytes = await readFileWithRetry(done.filename);

  const types = describeBoxTypes(bytes);
  assert.deepEqual(types.slice(0, MP4_HEAD_BOX_TYPES.length), MP4_HEAD_BOX_TYPES, 'file must start with ftyp, moov');
  types.slice(MP4_HEAD_BOX_TYPES.length).forEach((type, position) => {
    assert.equal(type, MP4_FRAGMENT_BOX_TYPES[position % MP4_FRAGMENT_BOX_TYPES.length], `box ${position} is "${type}", expected alternating moof/mdat`);
  });
  const indices = assertContiguousIndices(bytes);
  assert.ok(indices.length >= LIVE_MIN_SEGMENTS, `only ${indices.length} segment(s) recorded`);
  const served = [...ctx.routes.stats.live.segmentsServed].sort((a, b) => a - b);
  assert.deepEqual(indices, served, 'recorded segments differ from the segments the server delivered');
  assert.ok(Buffer.from(expectedLiveFile(indices)).equals(bytes), 'live recording bytes differ from init + recorded segments');

  // After finalize the raw spool file is the output, so a non-empty observation must match the
  // recorded file length. Catching that short-lived file is best effort: if the sampler lost
  // the race it observed nothing non-empty, which is logged and not a failure.
  const expectedLength = expectedLiveFile(indices).length;
  const sampled = await readSpoolSampler(ctx);
  ctx.log(`  spool sampler: ${describeSampler(sampled, expectedLength)}`);
  if (sampled.maxSize > 0) {
    assert.equal(
      sampled.maxSize,
      expectedLength,
      `largest observed OPFS spool file size differs from the final recording length: ${describeSampler(sampled, expectedLength)}`
    );
  } else {
    ctx.log(`  note: spool size not observed after finalize (samples ${sampled.samples}, found ${sampled.found})`);
  }
  await assertSpoolCleaned(ctx, REQUEST_LIVE);
}

/**
 * Flow 6: a live stream that ends by itself (ENDLIST) completes without Stop.
 * @param {object} ctx
 */
async function flowLiveEnds(ctx) {
  const { bytes } = await downloadAndRead(ctx, 'liveend', {
    type: MSG_DOWNLOAD_MEDIA,
    payload: {
      url: `${ctx.baseUrl}${PATH_LIVE_END_PLAYLIST}`,
      isStream: true,
      recordLive: true,
      pollIntervalMs: LIVE_POLL_INTERVAL_MS,
      filename: FILE_LIVE_END,
      requestId: REQUEST_LIVE_END
    }
  }, FILE_LIVE_END);
  const stats = ctx.routes.stats.liveend;
  const indices = assertContiguousIndices(bytes);
  assert.equal(indices[indices.length - 1], stats.highestExposed, 'last recorded segment must be the highest one the playlist exposed');
  assert.deepEqual(indices, [...stats.segmentsServed].sort((a, b) => a - b), 'recorded segments differ from the served set');
  assert.ok(Buffer.from(expectedLiveFile(indices)).equals(bytes), 'live-end recording bytes differ from init + recorded segments');
  await assertSpoolCleaned(ctx, REQUEST_LIVE_END);
}

/**
 * Flow 7: a download started with no prior inspection whose media playlist (not the master)
 * points init and segments at a second host. The extension must put the page URL in the Referer
 * of every request, on both hosts: the second host is only known once the media playlist is read,
 * so the Referer rule has to be extended to it. The page URL goes in payload.referer, the field
 * the extension turns into its per-download Referer rule; the server refuses with 403 any
 * request under /referer/ whose Referer is not exactly that URL.
 * @param {object} ctx Runner context extended with `refererScope`: { routes, secondBaseUrl }.
 */
async function flowRefererScope(ctx) {
  const scope = ctx.refererScope;
  assert.ok(scope && scope.routes && scope.secondBaseUrl, 'the runner provided no referer-scope fixture (ctx.refererScope)');
  const pageUrl = buildRefererPageUrl(ctx.baseUrl);
  scope.routes.reset();
  scope.routes.configure({ expectedReferer: pageUrl, secondBaseUrl: scope.secondBaseUrl });

  let downloaded = null;
  let failure = null;
  try {
    downloaded = await downloadAndRead(ctx, 'referer', {
      type: MSG_DOWNLOAD_MEDIA,
      payload: {
        url: `${ctx.baseUrl}${PATH_REFERER_MASTER}`,
        isStream: true,
        filename: FILE_REFERER_SCOPE,
        requestId: REQUEST_REFERER_SCOPE,
        referer: pageUrl
      }
    }, FILE_REFERER_SCOPE);
  } catch (err) {
    failure = err;
  }
  const description = describeRefererLog(scope.routes.log, pageUrl);
  if (failure) {
    throw new Error(`${failure.message}\n  referer gate: ${description}`, { cause: failure });
  }

  const violations = findRefererViolations(scope.routes.log, pageUrl);
  assert.equal(
    violations.length,
    0,
    `${violations.length} request(s) under /referer/ did not carry the page URL as Referer\n  referer gate: ${description}`
  );
  assert.ok(
    countRefererRequestsOnHost(scope.routes.log, REFERER_FIRST_HOST) >= 1,
    `no request reached the first host ${REFERER_FIRST_HOST}\n  referer gate: ${description}`
  );
  assert.ok(
    countRefererRequestsOnHost(scope.routes.log, REFERER_SECOND_HOST) >= 1,
    `no request reached the second host ${REFERER_SECOND_HOST}\n  referer gate: ${description}`
  );
  assert.ok(
    Buffer.from(expectedVodFile()).equals(downloaded.bytes),
    `referer-scope bytes differ from init + segments 0..3\n  referer gate: ${description}`
  );
}

/**
 * Runs every real download flow in order. The referer-scope flow needs a second loopback host;
 * when the runner could not bind one (ctx.refererScope.skipReason) the flow is logged as SKIPPED
 * with that reason instead of running, so a skip is never taken for a pass.
 * @param {{
 *   cdp?: object,
 *   sessionId?: string,
 *   evaluate?: (expression: string, awaitPromise: boolean) => Promise<*>,
 *   baseUrl: string,
 *   downloadDir: string,
 *   routes: object,
 *   refererScope: { routes: object, secondBaseUrl: string, skipReason: string },
 *   log: (line: string) => void
 * }} ctx
 * @returns {Promise<{ skipped: Array<{ name: string, reason: string }> }>}
 */
export async function runDownloadFlows(ctx) {
  const flows = [
    ['direct-mp4', flowDirect],
    ['hls-vod', flowVod],
    ['zip-batch', flowZip],
    ['live-refused', flowLiveRefused],
    ['live-stop', flowLiveStop],
    ['live-ends-by-itself', flowLiveEnds],
    [FLOW_REFERER_SCOPE, flowRefererScope]
  ];
  const skipped = [];
  ctx.log('Download flows:');
  for (const [name, fn] of flows) {
    if (name === FLOW_REFERER_SCOPE && ctx.refererScope && ctx.refererScope.skipReason) {
      skipped.push({ name, reason: ctx.refererScope.skipReason });
      ctx.log(`  flow ${name}: SKIPPED (${ctx.refererScope.skipReason})`);
      continue;
    }
    if (LIVE_RESET_FLOWS.has(name)) {
      ctx.routes.reset();
    }
    await runFlow(ctx, name, () => fn(ctx));
  }
  return { skipped };
}
