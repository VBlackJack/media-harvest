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
 * Extended end-to-end cases of the headless Firefox run. They need the host permission
 * grant (content scripts and cross-origin fetches), obtained by clicking the real "Allow
 * access" button of the popup banner, and run after the smoke cases:
 *
 *   - the shared PR #15 flows (direct MP4, HLS VOD, ZIP, live refused, live stop, live end),
 *     driven from the extension page through a BiDi-backed evaluate;
 *   - media recorded inside the browser itself (canvas + MediaRecorder for video, an
 *     oscillator + MediaRecorder for audio) and served back by the fixture server;
 *   - MSE capture download, MSE capture to GIF, progressive video + audio merge, GIF and
 *     WhatsApp sticker export, and Sticker & GIF Pack export (.zip and .wastickers).
 *
 * Every case asserts the real output file (container structure, not only its size).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkAnimatedGif, describeGif, describeWebm, describeWebp, GIF_SIGNATURE, hasEbmlHeader, WEBM_TRACK_TYPE_AUDIO, WEBM_TRACK_TYPE_VIDEO } from './containers.mjs';
import { PATH_IMAGE_A } from './fixtures.mjs';
import { runDownloadFlows } from './flows.mjs';
import {
  buildMseAnimatedPayload,
  findMseItem,
  MIN_MSE_NOTIFY_BYTES,
  MSE_PAGE_PATH,
  MSE_PAGE_TITLE,
  RECORDED_AUDIO_NAME,
  RECORDED_PATH_PREFIX,
  RECORDED_VIDEO_NAME,
  RECORDER_PAGE_PATH,
  RECORDER_PAGE_TITLE,
  summarizeMseItem
} from './recorded_media.mjs';
import { readZipEntries } from './zip_reader.mjs';

// Kept for callers that imported the recorded media fixtures from this module.
export {
  createRecordedMediaRoutes,
  MSE_PAGE_PATH,
  MSE_PAGE_TITLE,
  RECORDER_PAGE_PATH,
  RECORDER_PAGE_TITLE
} from './recorded_media.mjs';

const PERMISSION_ORIGINS = ['<all_urls>'];
const CONTENT_SCRIPT_SETTLE_MS = 500;
const PERMISSION_TIMEOUT_MS = 15000;
const PERMISSION_POLL_MS = 150;
const POPUP_PAGE_PATH = '/src/popup/popup.html';
const HOST_ACCESS_BANNER_ID = 'hostAccessBanner';
const HOST_ACCESS_BUTTON_ID = 'hostAccessGrantBtn';
const HOST_ACCESS_HIDDEN_CLASS = 'hidden';
const GRANT_CASE_NAME = 'host permission grant from popup banner';
const MEDIA_LOOKUP_TIMEOUT_MS = 20000;
const MEDIA_LOOKUP_POLL_MS = 300;
const RESPONSE_TIMEOUT_MS = 90000;
const DOWNLOAD_TIMEOUT_MS = 30000;
const DOWNLOAD_POLL_MS = 250;
const READ_RETRY_COUNT = 3;
const READ_RETRY_DELAY_MS = 200;
const TAB_SETTLE_MS = 300;
const MIN_RECORDED_BYTES = 1000;

const SHARED_FLOW_NAMES = ['direct-mp4', 'hls-vod', 'zip-batch', 'live-refused', 'live-stop', 'live-ends-by-itself'];
const SHARED_FLOW_OK_PATTERN = /^\s*flow (\S+): ok/;
const SHARED_FLOW_FAIL_PATTERN = /E2E flow "([^"]+)" failed/;

const MSG_DOWNLOAD_MEDIA = 'DOWNLOAD_MEDIA';
const MSG_GET_MEDIA_FOR_TAB = 'GET_MEDIA_FOR_TAB';
const MSG_EXPORT_ANIMATED_MEDIA = 'EXPORT_ANIMATED_MEDIA';
const MSG_ADD_TO_STICKER_PACK = 'ADD_TO_STICKER_PACK';
const MSG_CLEAR_STICKER_PACK = 'CLEAR_STICKER_PACK';
const MSG_EXPORT_STICKER_PACK = 'EXPORT_STICKER_PACK';

const MIME_WEBM_VIDEO = 'video/webm';
const PRESET_GIF = 'gif';
const PRESET_WHATSAPP = 'whatsapp_sticker';
const GIF_MIN_FRAMES = 2;
const WEBP_ANIMATION_CHUNKS = ['VP8X', 'ANIM', 'ANMF'];
const STICKER_ENTRY_PNG = 'sticker-a.png';
const STICKER_ENTRY_VIDEO = 'sticker-b.webm';
const WASTICKERS_EXPECTED = ['1.webp', '2.webp', 'title.txt', 'author.txt'];
const WASTICKERS_TRAY_ICON = 'tray.png';
const ZIP_PACK_INFO = 'pack_info.json';
const ZIP_TRAY_ICON = 'tray_icon.png';
const PACK_NAME_ZIP = 'e2e-pack-zip';
const PACK_NAME_WASTICKERS = 'e2e-pack-wa';
const PACK_AUTHOR = 'E2E Author';
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47];
const TRAY_ICON_SIZE_PX = 96;
const PNG_IHDR_WIDTH_OFFSET = 16;
const PNG_IHDR_HEIGHT_OFFSET = 20;
const RIFF_SIZE_FIELD_OFFSET = 8;
const MIN_BLOCKS_PER_TRACK = 1;
const MERGED_FILENAME = 'e2e-merged';
const GIF_EXPORT_FILENAME = 'e2e-video-gif';
const MSE_EXPORT_FILENAME = 'e2e-mse';
const MSE_GIF_EXPORT_FILENAME = 'e2e-mse-gif';
const MSE_PAGE_QUERY_DOWNLOAD = '?case=download';
const MSE_PAGE_QUERY_GIF = '?case=gif';
const STICKER_EXPORT_FILENAME = 'e2e-video-sticker';
const EXT_WEBM = 'webm';
const EXT_PNG = 'png';
const MIME_PNG = 'image/png';
const MEDIA_TYPE_VIDEO = 'video';
const MEDIA_TYPE_IMAGE = 'image';
const STICKER_ENTRY_TITLE = WASTICKERS_EXPECTED[2];
const STICKER_ENTRY_AUTHOR = WASTICKERS_EXPECTED[3];

/**
 * Pauses for a number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
 * Sends an extension message from the extension page with an explicit deadline.
 * @param {object} env
 * @param {object} message
 * @param {number} [timeoutMs=RESPONSE_TIMEOUT_MS]
 * @returns {Promise<object>}
 */
async function sendWithTimeout(env, message, timeoutMs = RESPONSE_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no response to ${message.type} within ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([env.sendMessage(message), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits for a browser download to finish and returns its path and size.
 * @param {object} env
 * @param {number} downloadId
 * @returns {Promise<{ filename: string, fileSize: number }>}
 */
async function waitDownloadById(env, downloadId) {
  const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    const items = await env.callInContext(env.bidi, env.extContext, '(id) => chrome.downloads.search({ id })', downloadId);
    last = items && items[0] ? items[0] : null;
    if (last && last.state === 'complete') {
      return { filename: String(last.filename), fileSize: Number(last.fileSize) };
    }
    if (last && last.state === 'interrupted') {
      assert.fail(`download ${downloadId} interrupted: ${last.error || 'unknown error'}`);
    }
    await sleep(DOWNLOAD_POLL_MS);
  }
  assert.fail(`download ${downloadId} did not complete within ${DOWNLOAD_TIMEOUT_MS}ms (last: ${JSON.stringify(last)})`);
}

/**
 * Sends a message that must start a download, waits for the file and reads it.
 * @param {object} env
 * @param {object} message
 * @param {string} [expectedExt] Lower-case extension the file must have (without the dot);
 *   omitted when the caller asserts the content first.
 * @returns {Promise<{ bytes: Buffer, name: string, response: object }>}
 */
async function downloadAndRead(env, message, expectedExt) {
  const response = await sendWithTimeout(env, message);
  assert.ok(response && response.ok === true && Number.isInteger(response.downloadId), `unexpected response ${JSON.stringify(response)}`);
  const done = await waitDownloadById(env, response.downloadId);
  const name = path.basename(done.filename);
  if (expectedExt) {
    assert.equal(path.extname(name).slice(1).toLowerCase(), expectedExt, `unexpected output file name "${name}"`);
  }
  const bytes = await readFileWithRetry(done.filename);
  assert.ok(bytes.length > 0, `output file "${name}" is empty`);
  assert.equal(bytes.length, done.fileSize, `on-disk size differs from the reported size for "${name}"`);
  return { bytes, name, response };
}

/**
 * Runs one named case and records its result without ever throwing.
 * @param {object} env
 * @param {string} name
 * @param {() => Promise<string>} body Resolves to the evidence string of a passing case.
 * @returns {Promise<boolean>}
 */
async function runCase(env, name, body) {
  const started = Date.now();
  try {
    const detail = await body();
    env.report(name, true, `${detail} [${Date.now() - started} ms]`);
    return true;
  } catch (err) {
    env.report(name, false, `${err && err.message ? err.message : err} [${Date.now() - started} ms]`);
    return false;
  }
}

/**
 * Grants the <all_urls> host permission through the real "Allow access" button of the popup
 * banner. Firefox 161 already grants the manifest host permissions to a temporary add-on at
 * install (Firefox 147 did not, per earlier runs), so they are revoked either way to reach the
 * "no access" state, and the banner must then become visible.
 * The profile auto-accepts the permission prompt (extensions.webextOptionalPermissionPrompts),
 * but permissions.request needs a real user gesture: the BiDi userActivation option of
 * script.callFunction does not provide one in Firefox, so the button is clicked with
 * input.performActions. The grant is then confirmed by permissions.contains, by the hidden
 * banner and by the fixture tab url becoming visible to chrome.tabs.query.
 * @param {object} env
 * @returns {Promise<string>}
 */
async function grantHostPermission(env) {
  const cfg = {
    bannerId: HOST_ACCESS_BANNER_ID,
    buttonId: HOST_ACCESS_BUTTON_ID,
    hiddenClass: HOST_ACCESS_HIDDEN_CLASS,
    origins: PERMISSION_ORIGINS
  };
  const stateSource = `async (cfg) => {
    const banner = document.getElementById(cfg.bannerId);
    const granted = await chrome.permissions.contains({ origins: cfg.origins });
    const hidden = Boolean(banner) && banner.classList.contains(cfg.hiddenClass);
    return { found: Boolean(banner), granted, hidden };
  }`;
  const poll = async (predicate, describe) => {
    const deadline = Date.now() + PERMISSION_TIMEOUT_MS;
    let last = null;
    while (Date.now() < deadline) {
      last = await env.callInContext(env.bidi, popupContext, stateSource, cfg);
      if (predicate(last)) {
        return last;
      }
      await sleep(PERMISSION_POLL_MS);
    }
    assert.fail(`${describe}; last state ${JSON.stringify(last)}`);
  };

  // Firefox 161 already grants the manifest host permissions to a temporary add-on at install
  // (Firefox 147 did not, per earlier runs), so they are revoked either way to reach the state of
  // a user who has not allowed site access yet.
  const revoked = await env.callInContext(env.bidi, env.extContext, `async (origins) => {
    const containsBefore = await chrome.permissions.contains({ origins });
    const removed = await chrome.permissions.remove({ origins });
    const containsAfter = await chrome.permissions.contains({ origins });
    return { containsBefore, removed, containsAfter };
  }`, PERMISSION_ORIGINS);
  assert.equal(revoked.containsAfter, false, `host permission still granted after revoke: ${JSON.stringify(revoked)}`);
  if (revoked.containsBefore) {
    assert.equal(revoked.removed, true, `host permission revoke reported failure: ${JSON.stringify(revoked)}`);
  }

  const popupContext = await env.openTab(env.bidi, `${env.extensionBaseUrl}${POPUP_PAGE_PATH}`);
  try {
    await env.waitForPage(
      env.bidi,
      popupContext,
      `() => document.readyState === 'complete' && Boolean(document.getElementById(${JSON.stringify(HOST_ACCESS_BANNER_ID)}))`
    );
    const before = await poll(
      (state) => state.found && !state.hidden,
      'host access banner never became visible (host access was revoked)'
    );
    assert.equal(before.granted, false, `permissions.contains is already true before the click: ${JSON.stringify(before)}`);

    const center = await env.callInContext(env.bidi, popupContext, `(cfg) => {
      const button = document.getElementById(cfg.buttonId);
      if (!button) { return null; }
      button.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = button.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }`, cfg);
    assert.ok(center, `#${HOST_ACCESS_BUTTON_ID} not found in the popup`);

    await env.bidi.send('input.performActions', {
      context: popupContext,
      actions: [{
        type: 'pointer',
        id: 'e2e-mouse',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: Math.round(center.x), y: Math.round(center.y), origin: 'viewport' },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 }
        ]
      }]
    });
    await env.bidi.send('input.releaseActions', { context: popupContext });

    const after = await poll(
      (state) => state.granted === true && state.hidden === true,
      'real click on the popup button did not grant <all_urls> and hide the banner'
    );
    const queryTabs = () => env.callInContext(
      env.bidi,
      popupContext,
      `async (url) => { const tabs = await chrome.tabs.query({}); return tabs.filter((tab) => tab.url === url).length; }`,
      env.fixtureUrl
    );
    const tabsDeadline = Date.now() + PERMISSION_TIMEOUT_MS;
    let tabCount = await queryTabs();
    while (!(tabCount >= 1) && Date.now() < tabsDeadline) {
      await sleep(PERMISSION_POLL_MS);
      tabCount = await queryTabs();
    }
    assert.ok(typeof tabCount === 'number' && tabCount >= 1, `chrome.tabs.query found no fixture tab with exactly ${env.fixtureUrl} (count ${tabCount})`);
    await sleep(CONTENT_SCRIPT_SETTLE_MS);
    return `real popup button click (input.performActions); host access revoked first (granted at install=${revoked.containsBefore}), banner hidden ${before.hidden} -> ${after.hidden}, contains ${before.granted} -> ${after.granted}; tabs.query count ${tabCount}`;
  } finally {
    await env.bidi.send('browsingContext.close', { context: popupContext }).catch(() => {});
  }
}

/**
 * Runs the shared download flows and reports one result per flow.
 * @param {object} env
 */
async function runSharedFlows(env) {
  const passed = new Set();
  let failedName = '';
  let failureMessage = '';
  const evaluate = async (expression, awaitPromise) => env.evaluateInExtension(expression, awaitPromise);
  try {
    await runDownloadFlows({
      evaluate,
      baseUrl: env.baseUrl,
      downloadDir: env.downloadsDir,
      routes: env.routes,
      log: (line) => {
        env.log(line);
        const match = SHARED_FLOW_OK_PATTERN.exec(line);
        if (match) {
          passed.add(match[1]);
        }
      }
    });
  } catch (err) {
    failureMessage = err && err.message ? err.message : String(err);
    const match = SHARED_FLOW_FAIL_PATTERN.exec(failureMessage);
    failedName = match ? match[1] : '';
  }
  for (const flow of SHARED_FLOW_NAMES) {
    const name = `flow ${flow}`;
    if (passed.has(flow)) {
      env.report(name, true, 'shared Chromium flow reused unchanged');
    } else if (flow === failedName) {
      env.report(name, false, failureMessage);
    } else {
      env.report(name, false, failedName ? `not run: flow "${failedName}" failed first` : `not run: ${failureMessage}`);
    }
  }
}

/**
 * Records the video and the audio inside Firefox and checks what the server received.
 * @param {object} env
 * @returns {Promise<string>}
 */
async function recordFixtureMedia(env) {
  const context = await env.openTab(env.bidi, `${env.baseUrl}${RECORDER_PAGE_PATH}`);
  await env.waitForPage(env.bidi, context, `() => document.title === ${JSON.stringify(RECORDER_PAGE_TITLE)}`);
  await env.bidi.send('browsingContext.activate', { context });
  await sleep(TAB_SETTLE_MS);
  const video = await env.callInContext(env.bidi, context, '() => window.recordVideo()');
  const audio = await env.callInContext(env.bidi, context, '() => window.recordAudio()');
  await env.bidi.send('browsingContext.close', { context }).catch(() => {});
  const videoFile = env.recorded.get(RECORDED_VIDEO_NAME);
  const audioFile = env.recorded.get(RECORDED_AUDIO_NAME);
  assert.ok(videoFile && videoFile.bytes.length > MIN_MSE_NOTIFY_BYTES, `recorded video too small for the MSE hook (needs > ${MIN_MSE_NOTIFY_BYTES} B): ${JSON.stringify(video)}`);
  assert.ok(audioFile && audioFile.bytes.length > MIN_RECORDED_BYTES, `recorded audio too small: ${JSON.stringify(audio)}`);
  assert.ok(hasEbmlHeader(videoFile.bytes), 'recorded video has no EBML header');
  assert.ok(hasEbmlHeader(audioFile.bytes), 'recorded audio has no EBML header');
  const videoInfo = describeWebm(videoFile.bytes);
  const audioInfo = describeWebm(audioFile.bytes);
  assert.deepEqual(videoInfo.trackTypes, [WEBM_TRACK_TYPE_VIDEO], 'recorded video track layout');
  assert.deepEqual(audioInfo.trackTypes, [WEBM_TRACK_TYPE_AUDIO], 'recorded audio track layout');
  return `video ${videoFile.bytes.length} B (${video.type}), audio ${audioFile.bytes.length} B (${audio.type}) recorded in Firefox`;
}

/**
 * Finds the id of the tab showing a URL.
 * @param {object} env
 * @param {string} url
 * @returns {Promise<number>}
 */
async function findTabId(env, url) {
  const tabId = await env.callInContext(
    env.bidi,
    env.extContext,
    '(url) => chrome.tabs.query({}).then((tabs) => { const tab = tabs.find((entry) => entry.url === url); return tab ? tab.id : -1; })',
    url
  );
  assert.ok(Number.isInteger(tabId) && tabId >= 0, `no tab found for ${url}`);
  return tabId;
}

/**
 * Opens the MSE page, feeds it the recorded WebM clip and waits until the extension lists the
 * captured stream for the tab. The caller closes the returned context.
 * @param {object} env
 * @param {string} query Query string that makes the page URL unique to the case.
 * @returns {Promise<{ context: string, pageUrl: string, tabId: number, item: object }>}
 */
async function openMseStream(env, query) {
  const pageUrl = `${env.baseUrl}${MSE_PAGE_PATH}${query}`;
  const context = await env.openTab(env.bidi, pageUrl);
  try {
    await env.waitForPage(env.bidi, context, `() => document.title === ${JSON.stringify(MSE_PAGE_TITLE)}`);
    const fed = await env.callInContext(
      env.bidi,
      context,
      '(url) => window.startMse(url)',
      `${env.baseUrl}${RECORDED_PATH_PREFIX}${RECORDED_VIDEO_NAME}`
    );
    const tabId = await findTabId(env, pageUrl);
    const deadline = Date.now() + MEDIA_LOOKUP_TIMEOUT_MS;
    let item;
    let lastListing = null;
    while (!item && Date.now() < deadline) {
      lastListing = await sendWithTimeout(env, { type: MSG_GET_MEDIA_FOR_TAB, tabId, tabUrl: pageUrl });
      item = findMseItem(lastListing);
      if (!item) {
        await sleep(MEDIA_LOOKUP_POLL_MS);
      }
    }
    assert.ok(item, `no MSE stream listed for the tab (page fed ${JSON.stringify(fed)}; last listing ${JSON.stringify(lastListing)})`);
    return { context, pageUrl, tabId, item };
  } catch (err) {
    await env.bidi.send('browsingContext.close', { context }).catch(() => {});
    throw err;
  }
}

/**
 * MSE capture: the page appends recorded WebM bytes to a SourceBuffer, the hook captures
 * them, the stream is listed for the tab and downloaded through the content bridge.
 * @param {object} env
 * @returns {Promise<string>}
 */
async function caseMseCapture(env) {
  const { context, pageUrl, tabId, item } = await openMseStream(env, MSE_PAGE_QUERY_DOWNLOAD);
  try {
    const { bytes } = await downloadAndRead(env, {
      type: MSG_DOWNLOAD_MEDIA,
      payload: {
        url: item.url,
        isMse: true,
        mseId: item.mseId,
        frameId: item.frameId,
        ext: item.ext,
        mediaType: item.type,
        tabId,
        referer: pageUrl,
        filename: MSE_EXPORT_FILENAME
      }
    }, EXT_WEBM);
    assert.ok(hasEbmlHeader(bytes), 'MSE output has no EBML header');
    const info = describeWebm(bytes);
    assert.deepEqual(info.trackTypes, [WEBM_TRACK_TYPE_VIDEO], 'MSE output track layout');
    assert.ok(info.clusterCount >= 1, 'MSE output has no cluster');
    return `captured ${item.sizeBytes} B stream "${item.url}", output WebM ${bytes.length} B, ${info.clusterCount} cluster(s), 1 video track`;
  } finally {
    await env.bidi.send('browsingContext.close', { context }).catch(() => {});
  }
}

/**
 * MSE capture to GIF: the listed MSE stream is exported with the GIF preset from the
 * extension page (EXPORT_ANIMATED_MEDIA with the MSE item), as the popup does.
 * @param {object} env
 * @returns {Promise<string>}
 */
async function caseMseGif(env) {
  const { context, tabId, item } = await openMseStream(env, MSE_PAGE_QUERY_GIF);
  try {
    let result;
    try {
      result = await downloadAndRead(env, {
        type: MSG_EXPORT_ANIMATED_MEDIA,
        payload: buildMseAnimatedPayload(item, { tabId, presetId: PRESET_GIF, filename: MSE_GIF_EXPORT_FILENAME })
      }, PRESET_GIF);
    } catch (err) {
      throw new Error(`EXPORT_ANIMATED_MEDIA for MSE item ${JSON.stringify(summarizeMseItem(item))}: ${err.message}`);
    }
    const { bytes, name } = result;
    const gif = checkAnimatedGif(bytes, GIF_MIN_FRAMES, `MSE GIF "${name}"`);
    return `captured ${item.sizeBytes} B stream (${item.videoMime || item.mimeType}), ${name}: ${gif.signature} ${gif.width}x${gif.height}, ${gif.frameCount} frames, ${bytes.length} B`;
  } finally {
    await env.bidi.send('browsingContext.close', { context }).catch(() => {});
  }
}

/**
 * Progressive video plus separate audio track, as sent by the popup (url + audioUrl).
 * @param {object} env
 * @returns {Promise<string>}
 */
async function caseProgressiveMerge(env) {
  const { bytes, name } = await downloadAndRead(env, {
    type: MSG_DOWNLOAD_MEDIA,
    payload: {
      url: `${env.baseUrl}${RECORDED_PATH_PREFIX}${RECORDED_VIDEO_NAME}`,
      audioUrl: `${env.baseUrl}${RECORDED_PATH_PREFIX}${RECORDED_AUDIO_NAME}`,
      filename: MERGED_FILENAME,
      ext: EXT_WEBM,
      mediaType: MEDIA_TYPE_VIDEO
    }
  });
  assert.ok(hasEbmlHeader(bytes), `merged output "${name}" has no EBML header`);
  const info = describeWebm(bytes);
  assert.deepEqual(
    [...info.trackTypes].sort(),
    [WEBM_TRACK_TYPE_VIDEO, WEBM_TRACK_TYPE_AUDIO],
    `merged output "${name}" (${bytes.length} B) must carry one video and one audio track, found track types ${JSON.stringify(info.trackTypes)}`
  );
  for (const trackType of [WEBM_TRACK_TYPE_VIDEO, WEBM_TRACK_TYPE_AUDIO]) {
    const track = info.tracks.find((entry) => entry.type === trackType);
    assert.ok(track && track.blockCount >= MIN_BLOCKS_PER_TRACK, `merged output "${name}" has no media block for track type ${trackType}: ${JSON.stringify(info.tracks)}`);
  }
  assert.equal(path.extname(name).slice(1).toLowerCase(), EXT_WEBM, `merged WebM written as "${name}"`);
  return `merged ${name} ${bytes.length} B with video + audio tracks, ${info.clusterCount} cluster(s)`;
}

/**
 * Video to animated GIF with the browser encoder.
 * @param {object} env
 * @returns {Promise<string>}
 */
async function caseGifExport(env) {
  const { bytes } = await downloadAndRead(env, {
    type: MSG_EXPORT_ANIMATED_MEDIA,
    payload: {
      url: `${env.baseUrl}${RECORDED_PATH_PREFIX}${RECORDED_VIDEO_NAME}`,
      presetId: PRESET_GIF,
      useCompanion: false,
      autoCompanion: false,
      mimeType: MIME_WEBM_VIDEO,
      filename: GIF_EXPORT_FILENAME
    }
  }, PRESET_GIF);
  const gif = describeGif(bytes);
  assert.equal(gif.signature, GIF_SIGNATURE);
  assert.ok(gif.terminated, 'GIF has no trailer block');
  assert.ok(gif.frameCount >= GIF_MIN_FRAMES, `GIF has ${gif.frameCount} frame(s), expected an animation`);
  return `${GIF_SIGNATURE} ${gif.width}x${gif.height}, ${gif.frameCount} frames, ${bytes.length} B`;
}

/**
 * Asserts that a buffer is an animated WebP.
 * @param {Uint8Array} bytes
 * @param {string} label
 * @returns {{ frames: number }}
 */
function assertAnimatedWebp(bytes, label) {
  const webp = describeWebp(bytes);
  assert.equal(webp.declaredSize + RIFF_SIZE_FIELD_OFFSET, bytes.length, `${label}: RIFF size does not match the file length`);
  for (const chunk of WEBP_ANIMATION_CHUNKS) {
    assert.ok(webp.chunkTypes.includes(chunk), `${label}: missing ${chunk} chunk (found ${webp.chunkTypes.join(',')})`);
  }
  return { frames: webp.chunkTypes.filter((type) => type === 'ANMF').length };
}

/**
 * Video to animated WhatsApp sticker (WebP) with the browser encoder.
 * @param {object} env
 * @returns {Promise<string>}
 */
async function caseWhatsappSticker(env) {
  const { bytes } = await downloadAndRead(env, {
    type: MSG_EXPORT_ANIMATED_MEDIA,
    payload: {
      url: `${env.baseUrl}${RECORDED_PATH_PREFIX}${RECORDED_VIDEO_NAME}`,
      presetId: PRESET_WHATSAPP,
      useCompanion: false,
      autoCompanion: false,
      mimeType: MIME_WEBM_VIDEO,
      filename: STICKER_EXPORT_FILENAME
    }
  }, 'webp');
  const { frames } = assertAnimatedWebp(bytes, 'WhatsApp sticker');
  return `RIFF/WEBP with VP8X, ANIM and ${frames} ANMF frame(s), ${bytes.length} B`;
}

/**
 * Asserts the PNG signature and size of an extracted tray icon.
 * @param {Uint8Array} data
 * @param {string} label
 */
function assertTrayIcon(data, label) {
  assert.deepEqual([...data.subarray(0, PNG_SIGNATURE_BYTES.length)], PNG_SIGNATURE_BYTES, `${label}: not a PNG`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  assert.equal(view.getUint32(PNG_IHDR_WIDTH_OFFSET), TRAY_ICON_SIZE_PX, `${label}: tray icon width`);
  assert.equal(view.getUint32(PNG_IHDR_HEIGHT_OFFSET), TRAY_ICON_SIZE_PX, `${label}: tray icon height`);
}

/**
 * Sticker & GIF Pack: adds a PNG and a video, then exports a .zip and a .wastickers archive.
 * @param {object} env
 * @returns {Promise<string>}
 */
async function caseStickerPacks(env) {
  const imageUrl = `${env.baseUrl}${PATH_IMAGE_A}`;
  const videoUrl = `${env.baseUrl}${RECORDED_PATH_PREFIX}${RECORDED_VIDEO_NAME}`;
  await sendWithTimeout(env, { type: MSG_CLEAR_STICKER_PACK });
  for (const item of [
    { url: imageUrl, filename: STICKER_ENTRY_PNG, ext: EXT_PNG, mimeType: MIME_PNG, type: MEDIA_TYPE_IMAGE },
    { url: videoUrl, filename: STICKER_ENTRY_VIDEO, ext: EXT_WEBM, mimeType: MIME_WEBM_VIDEO, type: MEDIA_TYPE_VIDEO }
  ]) {
    const added = await sendWithTimeout(env, { type: MSG_ADD_TO_STICKER_PACK, item });
    assert.ok(added && added.ok === true && added.added === true, `ADD_TO_STICKER_PACK answered ${JSON.stringify(added)}`);
  }

  const zipResult = await downloadAndRead(env, {
    type: MSG_EXPORT_STICKER_PACK,
    payload: { presetId: PRESET_WHATSAPP, exportWastickers: false, packName: PACK_NAME_ZIP, packAuthor: PACK_AUTHOR }
  }, 'zip');
  const zipEntries = readZipEntries(zipResult.bytes);
  const zipNames = zipEntries.map((entry) => entry.name);
  zipEntries.forEach((entry) => assert.equal(entry.crcOk, true, `CRC mismatch for ${entry.name}`));
  assert.equal(zipNames.filter((name) => name.endsWith('.webp')).length, 2, `zip must hold two .webp stickers, found ${JSON.stringify(zipNames)}`);
  assert.ok(zipNames.includes(ZIP_PACK_INFO), `zip has no ${ZIP_PACK_INFO}: ${JSON.stringify(zipNames)}`);
  assert.ok(zipNames.includes(ZIP_TRAY_ICON), `zip has no ${ZIP_TRAY_ICON}: ${JSON.stringify(zipNames)}`);
  const zipWebps = zipEntries.filter((entry) => entry.name.endsWith('.webp'));
  zipWebps.forEach((entry) => describeWebp(Buffer.from(entry.data)));
  assert.ok(
    zipWebps.some((entry) => describeWebp(Buffer.from(entry.data)).chunkTypes.includes('ANIM')),
    'no animated WebP (ANIM chunk) among the zip stickers'
  );
  assertTrayIcon(zipEntries.find((entry) => entry.name === ZIP_TRAY_ICON).data, 'zip tray icon');
  const info = JSON.parse(Buffer.from(zipEntries.find((entry) => entry.name === ZIP_PACK_INFO).data).toString('utf8'));
  assert.equal(info.name, PACK_NAME_ZIP, 'pack_info name');
  assert.equal(info.stickerCount, 2, 'pack_info stickerCount');

  const waResult = await downloadAndRead(env, {
    type: MSG_EXPORT_STICKER_PACK,
    payload: { presetId: PRESET_WHATSAPP, exportWastickers: true, packName: PACK_NAME_WASTICKERS, packAuthor: PACK_AUTHOR }
  }, 'wastickers');
  const waEntries = readZipEntries(waResult.bytes);
  const waNames = waEntries.map((entry) => entry.name);
  waEntries.forEach((entry) => assert.equal(entry.crcOk, true, `CRC mismatch for ${entry.name}`));
  for (const expected of WASTICKERS_EXPECTED) {
    assert.ok(waNames.includes(expected), `.wastickers has no ${expected}: ${JSON.stringify(waNames)}`);
  }
  assert.ok(waNames.includes(WASTICKERS_TRAY_ICON), `.wastickers has no ${WASTICKERS_TRAY_ICON}: ${JSON.stringify(waNames)}`);
  assertTrayIcon(waEntries.find((entry) => entry.name === WASTICKERS_TRAY_ICON).data, '.wastickers tray icon');
  const title = Buffer.from(waEntries.find((entry) => entry.name === STICKER_ENTRY_TITLE).data).toString('utf8');
  const author = Buffer.from(waEntries.find((entry) => entry.name === STICKER_ENTRY_AUTHOR).data).toString('utf8');
  assert.equal(title, PACK_NAME_WASTICKERS, STICKER_ENTRY_TITLE);
  assert.equal(author, PACK_AUTHOR, STICKER_ENTRY_AUTHOR);
  await sendWithTimeout(env, { type: MSG_CLEAR_STICKER_PACK });
  return `zip entries ${JSON.stringify(zipNames)}; .wastickers entries ${JSON.stringify(waNames)}`;
}

/**
 * Runs the extended Firefox cases.
 * @param {{
 *   bidi: object,
 *   extContext: string,
 *   extensionBaseUrl: string,
 *   fixtureUrl: string,
 *   baseUrl: string,
 *   downloadsDir: string,
 *   routes: object,
 *   recorded: { get: (name: string) => ({ type: string, bytes: Buffer }|undefined) },
 *   callInContext: Function,
 *   openTab: Function,
 *   waitForPage: Function,
 *   sendMessage: (message: object) => Promise<object>,
 *   evaluateInExtension: (expression: string, awaitPromise: boolean) => Promise<*>,
 *   report: (name: string, ok: boolean, detail: string) => void,
 *   log: (line: string) => void
 * }} env
 * @returns {Promise<void>}
 */
export async function runExtendedCases(env) {
  const granted = await runCase(env, GRANT_CASE_NAME, () => grantHostPermission(env));
  if (!granted) {
    return;
  }
  await runSharedFlows(env);
  const recordedOk = await runCase(env, 'record video and audio in Firefox', () => recordFixtureMedia(env));
  if (!recordedOk) {
    return;
  }
  await runCase(env, 'MSE capture download', () => caseMseCapture(env));
  await runCase(env, 'MSE capture to GIF', () => caseMseGif(env));
  await runCase(env, 'progressive video + audio merge', () => caseProgressiveMerge(env));
  await runCase(env, 'video to GIF', () => caseGifExport(env));
  await runCase(env, 'video to WhatsApp sticker', () => caseWhatsappSticker(env));
  await runCase(env, 'Sticker & GIF Pack (.zip and .wastickers)', () => caseStickerPacks(env));
}
