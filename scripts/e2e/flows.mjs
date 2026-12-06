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
 * recordLive, live recording stopped by the user, live recording that ends by itself.
 *
 * What the live flows cover: the raw hand-off path, where a single-track fragmented MP4
 * live stream is spooled to the OPFS live spool once per playlist poll and then handed
 * off verbatim as the final file. The stop flow also proves mid-recording that the spool
 * exists and grows, and that it is cleaned up afterwards.
 *
 * What they do NOT cover: dual-track or WebM muxing and the MPEG-TS transmux paths.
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
  VOD_SEGMENT_COUNT
} from './fixtures.mjs';
import { readZipEntries } from './zip_reader.mjs';

const MSG_DOWNLOAD_MEDIA = 'DOWNLOAD_MEDIA';
const MSG_EXPORT_BATCH_ZIP = 'EXPORT_BATCH_ZIP';
const MSG_STOP_LIVE_RECORD = 'STOP_LIVE_RECORD';
const MSG_GET_ACTIVE_BUILDS = 'GET_ACTIVE_BUILDS';

const PATH_LIVE_PLAYLIST = '/live/live/index.m3u8';
const PATH_LIVE_END_PLAYLIST = '/live/liveend/index.m3u8';
const PATH_VOD_PLAYLIST = '/vod/index.m3u8';
const PATH_DIRECT_MP4 = '/media/direct.mp4';
const PATH_IMAGE_A = '/img/a.png';
const PATH_IMAGE_B = '/img/b.png';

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
const OPFS_SPOOL_DIR = 'media-harvest-spool';
const SPOOL_PREFIX = `${REQUEST_LIVE}_v_`;
const SPOOL_SUFFIX = '.bin';

const LIVE_POLL_INTERVAL_MS = 300;
const LIVE_PLAYLIST_GETS_BEFORE_PROOF = 7;
const LIVE_MIN_SEGMENTS = 6;
const LIVE_MIN_DONE = 3;
const PNG_A = Object.freeze({ width: 40, height: 30, color: [200, 30, 30] });
const PNG_B = Object.freeze({ width: 64, height: 48, color: [30, 30, 200] });
const MP4_HEAD_BOX_TYPES = ['ftyp', 'moov'];
const MP4_FRAGMENT_BOX_TYPES = ['moof', 'mdat'];
const LIVE_ERROR_NOT_RECORDING = 'LIVE_STREAM';

const LIVE_RESET_FLOWS = new Set(['live-stop', 'live-ends-by-itself']);
const DOWNLOAD_COMPLETE_TIMEOUT_MS = 20000;
const RESPONSE_TIMEOUT_MS = 30000;
const LIVE_GETS_TIMEOUT_MS = 30000;
const BUILDS_PROOF_TIMEOUT_MS = 15000;
const SPOOL_CLEANUP_TIMEOUT_MS = 10000;
const SHORT_POLL_MS = 150;
const DOWNLOAD_POLL_MS = 250;
const BUILDS_PAIR_GAP_MS = 600;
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
 * @param {{cdp: object, sessionId: string}} ctx
 * @param {string} expression
 * @param {boolean} [awaitPromise=false]
 * @returns {Promise<*>}
 */
async function evalInPage(ctx, expression, awaitPromise = false) {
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
async function startMessage(ctx, key, message) {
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
async function sendAndWait(ctx, key, message, timeoutMs) {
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
async function waitResponse(ctx, key, timeoutMs) {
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
function sendShort(ctx, message) {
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
async function waitDownloadComplete(ctx, downloadId, timeoutMs = DOWNLOAD_COMPLETE_TIMEOUT_MS) {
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
async function readFileWithRetry(filePath) {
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
 * Normalizes a path for comparison (case-insensitive on Windows).
 * @param {string} value
 * @returns {string}
 */
function normalizePath(value) {
  const normalized = path.normalize(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Asserts that a completed download is the expected file in the download directory.
 * @param {object} ctx
 * @param {{filename: string}} done
 * @param {string} expectedName
 */
function assertDownloadLocation(ctx, done, expectedName) {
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
 * @returns {Promise<number>} Elapsed milliseconds.
 */
async function runFlow(ctx, name, body) {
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
  const elapsed = Date.now() - started;
  ctx.log(`  flow ${name}: ok (${elapsed} ms)`);
  return elapsed;
}

/**
 * Asserts that a message response is a successful download start and returns its id.
 * @param {*} response
 * @returns {number}
 */
function requireDownloadId(response) {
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
function assertContiguousIndices(bytes) {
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
async function pollUntil(probe, timeoutMs, intervalMs) {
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
function findBuild(response, requestId) {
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
  }, BUILDS_PROOF_TIMEOUT_MS, SHORT_POLL_MS);
  assert.ok(spoolOk, `no OPFS spool file "${SPOOL_PREFIX}*${SPOOL_SUFFIX}" while recording; OPFS spool directory: ${JSON.stringify(names)}`);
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
  const expectedA = buildPng(PNG_A.width, PNG_A.height, PNG_A.color);
  const expectedB = buildPng(PNG_B.width, PNG_B.height, PNG_B.color);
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
 * @param {object} ctx
 */
async function flowLiveStop(ctx) {
  await startMessage(ctx, 'live', {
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

  const stopResponse = await sendShort(ctx, { type: MSG_STOP_LIVE_RECORD, requestId: REQUEST_LIVE });
  assert.ok(stopResponse && stopResponse.ok === true, `STOP_LIVE_RECORD answered ${JSON.stringify(stopResponse)}`);

  const response = await waitResponse(ctx, 'live', RESPONSE_TIMEOUT_MS);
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

  let leftovers = [];
  const clean = await pollUntil(async () => {
    const names = await listSpoolDir(ctx);
    leftovers = names.filter((name) => name.startsWith(`${REQUEST_LIVE}_`));
    return leftovers.length === 0;
  }, SPOOL_CLEANUP_TIMEOUT_MS, SHORT_POLL_MS);
  assert.ok(clean, `OPFS spool not cleaned up after the recording: ${JSON.stringify(leftovers)}`);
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
}

/**
 * Runs every real download flow in order.
 * @param {{
 *   cdp: object,
 *   sessionId: string,
 *   baseUrl: string,
 *   downloadDir: string,
 *   routes: object,
 *   log: (line: string) => void
 * }} ctx
 * @returns {Promise<Array<{name: string, ms: number}>>}
 */
export async function runDownloadFlows(ctx) {
  const timings = [];
  const flows = [
    ['direct-mp4', flowDirect],
    ['hls-vod', flowVod],
    ['zip-batch', flowZip],
    ['live-refused', flowLiveRefused],
    ['live-stop', flowLiveStop],
    ['live-ends-by-itself', flowLiveEnds]
  ];
  ctx.log('Download flows:');
  for (const [name, fn] of flows) {
    if (LIVE_RESET_FLOWS.has(name)) {
      ctx.routes.reset();
    }
    const ms = await runFlow(ctx, name, () => fn(ctx));
    timings.push({ name, ms });
  }
  return timings;
}
