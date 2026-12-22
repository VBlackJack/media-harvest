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
 * MSE animated export flows of the Chromium end-to-end run.
 *
 * A canvas animation is recorded inside Chromium itself with MediaRecorder, as WebM (VP8 or
 * VP9; Chromium writes unknown-size Clusters, which is intended coverage) and as fragmented
 * MP4 when the build can encode it. Each recording is fed to a SourceBuffer of the MSE page
 * in its own tab, the extension MSE hook captures it, the stream is listed for the tab
 * (GET_MEDIA_FOR_TAB) and exported with the GIF preset (EXPORT_ANIMATED_MEDIA with the payload
 * the popup itself builds), then the GIF written to the download directory is parsed.
 *
 * The WebM flow then adds the same listed item to the Sticker & GIF Pack (ADD_TO_STICKER_PACK
 * with the item the popup builds) and exports the stored pack with the GIF preset
 * (EXPORT_STICKER_PACK without items, so the service worker reads its own store). The tab
 * still holds the capture at that point; the ZIP must carry one animated GIF and a pack info
 * entry counting one sticker. The pack is cleared before and after.
 *
 * A third flow (scripts/e2e/popup_ui_flows.mjs) feeds the WebM clip again and drives the real
 * action popup with trusted mouse clicks: the card GIF button, "+ Pack", then the pack drawer
 * export. The GIF and the pack ZIP it downloads get the same checks as the message flows.
 *
 * A fourth flow (mse-iframe-prune) feeds the clip inside a same-origin iframe, reloads the
 * iframe and expects the capture to leave the tab listing, then feeds again and removes the
 * iframe element with the same expectation: GET_MEDIA_FOR_TAB drops captures of frames that
 * no longer hold them.
 *
 * The fMP4 flow is reported as SKIPPED (never failed, also in strict mode) when MediaRecorder
 * cannot record MP4 or MediaSource rejects the recorded type on this build. Every other
 * problem fails the flow. All flows always run; the failures are thrown together at the end.
 */

import path from 'node:path';
import { ANIMATED_EXPORT_PRESETS, ANIMATED_FIT_MODES, DEFAULT_FILENAMES } from '../../src/config/constants.js';
import { buildAnimatedExportPayload, buildStickerPackItem } from '../../src/popup/popup_helpers.js';
import { checkAnimatedGif, describeWebm, hasEbmlHeader, WEBM_TRACK_TYPE_VIDEO } from './containers.mjs';
import {
  evalInPage,
  normalizePath,
  pollUntil,
  readFileWithRetry,
  requireDownloadId,
  sendAndWait,
  sendShort,
  waitDownloadComplete
} from './flows.mjs';
import { describeBoxTypes } from './fixtures.mjs';
import {
  findMseItem,
  MIN_MSE_NOTIFY_BYTES,
  MSE_FRAME_HOST_IFRAME_ID,
  MSE_FRAME_HOST_PAGE_PATH,
  MSE_FRAME_HOST_PAGE_TITLE,
  MSE_PAGE_PATH,
  MSE_PAGE_TITLE,
  RECORDED_PATH_PREFIX,
  RECORDED_VIDEO_MP4_NAME,
  RECORDED_VIDEO_NAME,
  RECORDER_PAGE_PATH,
  RECORDER_PAGE_TITLE,
  summarizeMseItem
} from './recorded_media.mjs';
import { BATCH_PAGE_TITLE, PATH_BATCH_PAGE } from './fixtures.mjs';
import { runBatchPopupFlow, runMsePopupUiFlow } from './popup_ui_flows.mjs';
import { readZipEntries } from './zip_reader.mjs';

const MSG_GET_MEDIA_FOR_TAB = 'GET_MEDIA_FOR_TAB';
const MSG_EXPORT_ANIMATED_MEDIA = 'EXPORT_ANIMATED_MEDIA';
const MSG_ADD_TO_STICKER_PACK = 'ADD_TO_STICKER_PACK';
const MSG_CLEAR_STICKER_PACK = 'CLEAR_STICKER_PACK';
const MSG_EXPORT_STICKER_PACK = 'EXPORT_STICKER_PACK';
const PRESET_GIF = ANIMATED_EXPORT_PRESETS.GIF;
const FIT_MODE_CONTAIN = ANIMATED_FIT_MODES.CONTAIN;
const EXT_GIF = DEFAULT_FILENAMES.GIF_EXT;
const EXT_ZIP = DEFAULT_FILENAMES.ZIP_EXT;
const PACK_INFO_ENTRY = DEFAULT_FILENAMES.STICKER_PACK_INFO;
const PACK_EXPECTED_STICKERS = 1;
const GIF_MIN_FRAMES = 2;
const MP4_FRAGMENT_BOX = 'moof';
const MP4_REQUIRED_HEAD_BOXES = ['ftyp', 'moov'];

const FLOW_WEBM = 'mse-gif-webm';
const FLOW_FMP4 = 'mse-gif-fmp4';
const FLOW_POPUP_UI = 'mse-popup-ui';
const FLOW_IFRAME_PRUNE = 'mse-iframe-prune';
const FLOW_POPUP_BATCH = 'popup-batch-close';
const FLOW_LABELS = Object.freeze({
  [FLOW_WEBM]: 'MSE capture to GIF (WebM)',
  [FLOW_FMP4]: 'MSE capture to GIF (fMP4)',
  [FLOW_POPUP_UI]: 'MSE capture through the real popup (GIF button, pack)',
  [FLOW_IFRAME_PRUNE]: 'MSE captures of a reloaded or removed iframe leave the list',
  [FLOW_POPUP_BATCH]: 'batch started from the real popup survives its closing'
});
const RESPONSE_KEYS = Object.freeze({ [FLOW_WEBM]: 'msegifwebm', [FLOW_FMP4]: 'msegiffmp4' });
const FILENAMES = Object.freeze({ [FLOW_WEBM]: 'e2e_mse_webm', [FLOW_FMP4]: 'e2e_mse_fmp4' });
const PAGE_QUERIES = Object.freeze({ [FLOW_WEBM]: '?case=webm', [FLOW_FMP4]: '?case=fmp4', [FLOW_POPUP_UI]: '?case=popup-ui' });
const REQUEST_IDS = Object.freeze({ [FLOW_WEBM]: 'e2e_mse_gif_webm', [FLOW_FMP4]: 'e2e_mse_gif_fmp4' });

/** Flows that also export their capture through the Sticker & GIF Pack. */
const PACK_FLOWS = Object.freeze([FLOW_WEBM]);
const PACK_NAME = 'e2e_mse_pack';
const PACK_REQUEST_ID = 'e2e_mse_pack_gif';
const PACK_RESPONSE_KEY = 'msepackgif';
/** The popup reads the referer and the pack page title from the active tab; the E2E sends neither. */
const EXPORT_REFERER = '';
const PACK_PAGE_TITLE = '';

const PAGE_READY_TIMEOUT_MS = 20000;
const RECORD_EVAL_TIMEOUT_MS = 60000;
const MSE_FEED_TIMEOUT_MS = 30000;
const MEDIA_LOOKUP_TIMEOUT_MS = 20000;
const GIF_RESPONSE_TIMEOUT_MS = 120000;
const PACK_RESPONSE_TIMEOUT_MS = 120000;
const DOWNLOAD_COMPLETE_TIMEOUT_MS = 30000;
const SHORT_POLL_MS = 150;
const MEDIA_LOOKUP_POLL_MS = 300;
const FRAME_PRUNE_TIMEOUT_MS = 20000;
/** The main frame has id 0: a capture announced by the iframe carries a larger one. */
const MAIN_FRAME_ID = 0;

/**
 * Evaluates an expression in a page session with its own CDP deadline (for operations longer
 * than the default CDP request timeout, such as a recording).
 * @param {{ cdp: object, sessionId: string }} pageCtx
 * @param {string} expression
 * @param {number} timeoutMs
 * @returns {Promise<*>}
 */
async function evalLong(pageCtx, expression, timeoutMs) {
  const res = await pageCtx.cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  }, pageCtx.sessionId, timeoutMs);
  if (res.exceptionDetails) {
    const detail = res.exceptionDetails.exception && res.exceptionDetails.exception.description
      ? res.exceptionDetails.exception.description
      : res.exceptionDetails.text;
    throw new Error(`Page evaluation failed: ${detail}`);
  }
  return res.result ? res.result.value : undefined;
}

/**
 * Opens a fixture page in a new tab and waits until its title matches.
 * @param {object} ctx
 * @param {string} url
 * @param {string} title
 * @returns {Promise<{ targetId: string, pageCtx: { cdp: object, sessionId: string } }>}
 */
async function openFixturePage(ctx, url, title) {
  const { targetId, sessionId } = await ctx.openPage(url);
  const pageCtx = { cdp: ctx.cdp, sessionId };
  const ready = await pollUntil(async () => {
    try {
      return await evalInPage(pageCtx, `document.readyState === "complete" && document.title === ${JSON.stringify(title)}`);
    } catch {
      return false;
    }
  }, PAGE_READY_TIMEOUT_MS, SHORT_POLL_MS);
  if (!ready) {
    await ctx.closePage(targetId);
    throw new Error(`page ${url} did not load within ${PAGE_READY_TIMEOUT_MS}ms`);
  }
  return { targetId, pageCtx };
}

/**
 * Records the WebM clip and, when the build can encode it, the MP4 clip in a page tab, and
 * checks what the fixture server received.
 * @param {object} ctx
 * @returns {Promise<{ webmType: string, mp4Type: string, mp4SkipReason: string, mp4Error: string }>}
 */
async function recordClips(ctx) {
  const { targetId, pageCtx } = await openFixturePage(ctx, `${ctx.baseUrl}${RECORDER_PAGE_PATH}`, RECORDER_PAGE_TITLE);
  let webm;
  let mp4;
  try {
    webm = await evalLong(pageCtx, 'window.recordVideo()', RECORD_EVAL_TIMEOUT_MS);
    mp4 = await evalLong(pageCtx, 'window.recordVideoMp4()', RECORD_EVAL_TIMEOUT_MS);
  } finally {
    await ctx.closePage(targetId);
  }

  const webmFile = ctx.recorded.get(RECORDED_VIDEO_NAME);
  if (!webmFile || webmFile.bytes.length <= MIN_MSE_NOTIFY_BYTES) {
    throw new Error(`recorded WebM too small for the MSE hook (needs > ${MIN_MSE_NOTIFY_BYTES} B): ${JSON.stringify(webm)}`);
  }
  if (!hasEbmlHeader(webmFile.bytes)) {
    throw new Error('recorded WebM has no EBML header');
  }
  const webmInfo = describeWebm(webmFile.bytes);
  if (JSON.stringify(webmInfo.trackTypes) !== JSON.stringify([WEBM_TRACK_TYPE_VIDEO])) {
    throw new Error(`recorded WebM track layout ${JSON.stringify(webmInfo.trackTypes)}, expected one video track`);
  }
  ctx.log(`  recorded WebM ${webmFile.bytes.length} B (${webm.type}, page ${webm.visibility}), ${webmInfo.clusterCount} cluster(s)`);

  if (mp4 && mp4.unsupported) {
    return {
      webmType: webm.type,
      mp4Type: '',
      mp4SkipReason: `MediaRecorder.isTypeSupported is false for every MP4 candidate (${mp4.candidates.join(', ')})`,
      mp4Error: ''
    };
  }
  const mp4File = ctx.recorded.get(RECORDED_VIDEO_MP4_NAME);
  let mp4Error = '';
  if (!mp4File || mp4File.bytes.length <= MIN_MSE_NOTIFY_BYTES) {
    mp4Error = `recorded MP4 too small for the MSE hook (needs > ${MIN_MSE_NOTIFY_BYTES} B): ${JSON.stringify(mp4)}`;
  } else {
    let boxes = [];
    try {
      boxes = describeBoxTypes(mp4File.bytes);
    } catch (err) {
      mp4Error = `recorded MP4 is not a valid box sequence: ${err.message}`;
    }
    if (!mp4Error && (!MP4_REQUIRED_HEAD_BOXES.every((type) => boxes.includes(type)) || !boxes.includes(MP4_FRAGMENT_BOX))) {
      mp4Error = `recorded MP4 is not fragmented (top-level boxes ${JSON.stringify(boxes)})`;
    }
    if (!mp4Error) {
      const fragments = boxes.filter((type) => type === MP4_FRAGMENT_BOX).length;
      ctx.log(`  recorded MP4 ${mp4File.bytes.length} B (${mp4.type}), ${fragments} fragment(s), boxes ${boxes.slice(0, MP4_REQUIRED_HEAD_BOXES.length + 1).join(',')}...${boxes[boxes.length - 1]}`);
    }
  }
  return { webmType: webm.type, mp4Type: mp4 ? mp4.type : '', mp4SkipReason: '', mp4Error };
}

/**
 * Formats a GET_MEDIA_FOR_TAB response for a failure message, without bulky item fields.
 * @param {*} listing
 * @returns {string}
 */
function describeListing(listing) {
  if (!listing || !Array.isArray(listing.items)) {
    return JSON.stringify(listing);
  }
  return JSON.stringify({ ok: listing.ok, error: listing.error, items: listing.items.map((entry) => ({ url: entry && entry.url, isMse: entry && entry.isMse })) });
}

/**
 * Resolves the id of the tab showing a URL from the extension page.
 * @param {object} ctx
 * @param {string} url
 * @returns {Promise<number>}
 */
async function findTabId(ctx, url) {
  const tabId = await evalInPage(
    ctx,
    `chrome.tabs.query({}).then((tabs) => { const tab = tabs.find((entry) => entry.url === ${JSON.stringify(url)}); return tab ? tab.id : -1; })`,
    true
  );
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new Error(`no tab found for ${url}`);
  }
  return tabId;
}

/**
 * Waits for the download a message started, checks its extension, location and size, and
 * returns its base name and bytes.
 * @param {object} ctx
 * @param {*} response Response of the message that started the download.
 * @param {string} expectedExt Expected file extension, without the dot.
 * @param {string} label Prefix of the error messages.
 * @returns {Promise<{ name: string, bytes: Buffer }>}
 */
async function readCompletedDownload(ctx, response, expectedExt, label) {
  let downloadId;
  try {
    downloadId = requireDownloadId(response);
  } catch (err) {
    throw new Error(`${label}: ${err.message}`);
  }
  return readDownloadById(ctx, downloadId, expectedExt, label);
}

/**
 * Waits for a download to complete, checks its extension, location and size, and returns its
 * base name and bytes.
 * @param {object} ctx
 * @param {number} downloadId
 * @param {string} expectedExt Expected file extension, without the dot.
 * @param {string} label Prefix of the error messages.
 * @returns {Promise<{ name: string, bytes: Buffer }>}
 */
async function readDownloadById(ctx, downloadId, expectedExt, label) {
  const done = await waitDownloadComplete(ctx, downloadId, DOWNLOAD_COMPLETE_TIMEOUT_MS);
  const name = path.basename(done.filename);
  if (path.extname(name).slice(1).toLowerCase() !== expectedExt) {
    throw new Error(`${label}: unexpected output file name "${name}"`);
  }
  if (normalizePath(path.dirname(done.filename)) !== normalizePath(ctx.downloadDir)) {
    throw new Error(`${label}: download written outside the download directory: ${done.filename}`);
  }
  const bytes = await readFileWithRetry(done.filename);
  if (bytes.length !== done.fileSize) {
    throw new Error(`${label}: on-disk size ${bytes.length} differs from the reported size ${done.fileSize} for "${name}"`);
  }
  return { name, bytes };
}

/**
 * Sends CLEAR_STICKER_PACK and checks the answer.
 * @param {object} ctx
 * @returns {Promise<void>}
 */
async function clearStickerPack(ctx) {
  const cleared = await sendShort(ctx, { type: MSG_CLEAR_STICKER_PACK });
  if (!cleared || cleared.ok !== true) {
    throw new Error(`CLEAR_STICKER_PACK answered ${JSON.stringify(cleared)}`);
  }
}

/**
 * Checks the ZIP of a one-sticker GIF pack: every CRC is correct, one animated GIF entry, and
 * a pack info entry counting one sticker.
 * @param {string} name Base name of the ZIP, for the messages.
 * @param {Buffer} bytes ZIP bytes.
 * @param {string} label Prefix of the error messages.
 * @param {string} [expectedPackName] When given, the pack info name must equal it.
 * @returns {string} Detail for the flow log.
 */
function checkMsePackZip(name, bytes, label, expectedPackName) {
  const entries = readZipEntries(bytes);
  const names = entries.map((entry) => entry.name);
  const badCrc = entries.filter((entry) => !entry.crcOk).map((entry) => entry.name);
  if (badCrc.length > 0) {
    throw new Error(`${label} "${name}": CRC mismatch for ${JSON.stringify(badCrc)}`);
  }
  const gifEntries = entries.filter((entry) => path.extname(entry.name).slice(1).toLowerCase() === EXT_GIF);
  if (gifEntries.length !== PACK_EXPECTED_STICKERS) {
    throw new Error(`${label} "${name}": expected ${PACK_EXPECTED_STICKERS} .${EXT_GIF} entry, found ${JSON.stringify(names)}`);
  }
  const gif = checkAnimatedGif(Buffer.from(gifEntries[0].data), GIF_MIN_FRAMES, `${label} "${name}" entry "${gifEntries[0].name}"`);
  const infoEntry = entries.find((entry) => entry.name === PACK_INFO_ENTRY);
  if (!infoEntry) {
    throw new Error(`${label} "${name}": no ${PACK_INFO_ENTRY} entry in ${JSON.stringify(names)}`);
  }
  let info;
  try {
    info = JSON.parse(Buffer.from(infoEntry.data).toString('utf8'));
  } catch (err) {
    throw new Error(`${label} "${name}": ${PACK_INFO_ENTRY} is not JSON: ${err.message}`);
  }
  if (!info || info.stickerCount !== PACK_EXPECTED_STICKERS) {
    throw new Error(`${label} "${name}": ${PACK_INFO_ENTRY} stickerCount ${info && info.stickerCount}, expected ${PACK_EXPECTED_STICKERS}`);
  }
  if (expectedPackName !== undefined && info.name !== expectedPackName) {
    throw new Error(`${label} "${name}": ${PACK_INFO_ENTRY} name ${JSON.stringify(info.name)}, expected ${JSON.stringify(expectedPackName)}`);
  }
  return `pack ${name}: entries ${JSON.stringify(names)}, ${gifEntries[0].name} ${gif.width}x${gif.height}, ${gif.frameCount} frames, stickerCount ${info.stickerCount}`;
}

/**
 * Adds a listed MSE item to the Sticker & GIF Pack as the popup does, exports the stored pack
 * with the GIF preset and checks the ZIP. The pack is cleared before and always after.
 * @param {object} ctx
 * @param {string} flow
 * @param {object} item Listed MSE item.
 * @param {number} tabId Tab that holds the capture.
 * @returns {Promise<string>} Detail for the flow log.
 */
async function runMsePackStep(ctx, flow, item, tabId) {
  await clearStickerPack(ctx);
  let succeeded = false;
  try {
    const packItem = buildStickerPackItem(item, { referer: EXPORT_REFERER, pageTitle: PACK_PAGE_TITLE, tabId });
    const added = await sendShort(ctx, { type: MSG_ADD_TO_STICKER_PACK, item: packItem });
    if (!added || added.ok !== true || added.added !== true) {
      throw new Error(`ADD_TO_STICKER_PACK for MSE item ${JSON.stringify(summarizeMseItem(item))} answered ${JSON.stringify(added && { ok: added.ok, added: added.added, error: added.error })}`);
    }
    const response = await sendAndWait(ctx, PACK_RESPONSE_KEY, {
      type: MSG_EXPORT_STICKER_PACK,
      payload: {
        presetId: PRESET_GIF,
        fitMode: FIT_MODE_CONTAIN,
        packName: PACK_NAME,
        exportWastickers: false,
        requestId: PACK_REQUEST_ID
      }
    }, PACK_RESPONSE_TIMEOUT_MS);
    const label = `${FLOW_LABELS[flow]} pack`;
    const { name, bytes } = await readCompletedDownload(ctx, response, EXT_ZIP, `EXPORT_STICKER_PACK (${label})`);
    const detail = checkMsePackZip(name, bytes, label);
    succeeded = true;
    return detail;
  } finally {
    try {
      await clearStickerPack(ctx);
    } catch (err) {
      if (succeeded) {
        throw err;
      }
      ctx.log(`  pack cleanup after a failure: ${err.message}`);
    }
  }
}

/**
 * Feeds a recorded clip to the open MSE page and polls GET_MEDIA_FOR_TAB until the listing
 * holds the MSE item.
 * @param {object} ctx
 * @param {{ cdp: object, sessionId: string }} pageCtx Session of the MSE page.
 * @param {string} pageUrl URL the MSE page was opened with.
 * @param {string} clipName Recorded file served under RECORDED_PATH_PREFIX.
 * @param {string} recordedType MediaRecorder type of the clip.
 * @returns {Promise<{ unsupported: string }|{ fed: object, item: object, tabId: number }>}
 */
async function feedAndListMse(ctx, pageCtx, pageUrl, clipName, recordedType) {
  const clipUrl = `${ctx.baseUrl}${RECORDED_PATH_PREFIX}${clipName}`;
  const fed = await evalLong(
    pageCtx,
    `window.startMse(${JSON.stringify(clipUrl)}, ${JSON.stringify(recordedType)})`,
    MSE_FEED_TIMEOUT_MS
  );
  if (fed && fed.unsupported) {
    return { unsupported: `MediaSource.isTypeSupported is false for ${JSON.stringify(fed.candidates)} (recorded as "${recordedType}")` };
  }
  const tabId = await findTabId(ctx, pageUrl);
  let lastListing = null;
  const item = await pollUntil(async () => {
    lastListing = await sendShort(ctx, { type: MSG_GET_MEDIA_FOR_TAB, tabId, tabUrl: pageUrl });
    return findMseItem(lastListing);
  }, MEDIA_LOOKUP_TIMEOUT_MS, MEDIA_LOOKUP_POLL_MS);
  if (!item) {
    throw new Error(`no MSE stream listed for tab ${tabId} (page fed ${JSON.stringify(fed)}; last listing ${describeListing(lastListing)})`);
  }
  return { fed, item, tabId };
}

/**
 * Feeds a recorded clip to the MSE page, exports the captured stream with the GIF preset and
 * checks the GIF on disk. A flow listed in PACK_FLOWS then exports the same capture through
 * the Sticker & GIF Pack before the page closes.
 * @param {object} ctx
 * @param {string} flow FLOW_WEBM or FLOW_FMP4.
 * @param {string} clipName Recorded file served under RECORDED_PATH_PREFIX.
 * @param {string} recordedType MediaRecorder type of the clip.
 * @returns {Promise<{ skipped: string }|{ detail: string }>}
 */
async function runMseGifFlow(ctx, flow, clipName, recordedType) {
  const pageUrl = `${ctx.baseUrl}${MSE_PAGE_PATH}${PAGE_QUERIES[flow]}`;
  const { targetId, pageCtx } = await openFixturePage(ctx, pageUrl, MSE_PAGE_TITLE);
  try {
    const capture = await feedAndListMse(ctx, pageCtx, pageUrl, clipName, recordedType);
    if (capture.unsupported) {
      if (flow === FLOW_FMP4) {
        return { skipped: capture.unsupported };
      }
      throw new Error(capture.unsupported);
    }
    const { fed, item, tabId } = capture;
    const response = await sendAndWait(ctx, RESPONSE_KEYS[flow], {
      type: MSG_EXPORT_ANIMATED_MEDIA,
      payload: buildAnimatedExportPayload({ ...item, filename: FILENAMES[flow] }, {
        presetId: PRESET_GIF,
        fitMode: FIT_MODE_CONTAIN,
        useCompanion: false,
        referer: EXPORT_REFERER,
        saveAs: false,
        tabId,
        requestId: REQUEST_IDS[flow]
      })
    }, GIF_RESPONSE_TIMEOUT_MS);
    const { name, bytes } = await readCompletedDownload(
      ctx,
      response,
      EXT_GIF,
      `EXPORT_ANIMATED_MEDIA for MSE item ${JSON.stringify(summarizeMseItem(item))}`
    );
    const gif = checkAnimatedGif(bytes, GIF_MIN_FRAMES, `${FLOW_LABELS[flow]} "${name}"`);
    const gifDetail = `fed ${fed.bytes} B as ${fed.mime}, listed ${item.sizeBytes} B (${item.videoMime || item.mimeType}), ${name}: ${gif.signature} ${gif.width}x${gif.height}, ${gif.frameCount} frames, ${bytes.length} B`;
    if (!PACK_FLOWS.includes(flow)) {
      return { detail: gifDetail };
    }
    const packDetail = await runMsePackStep(ctx, flow, item, tabId);
    return { detail: `${gifDetail}; ${packDetail}` };
  } finally {
    await ctx.closePage(targetId);
  }
}

/**
 * Feeds a recorded clip to a fresh MSE page, then drives the real action popup for the
 * capture: the card GIF button, "+ Pack" and the pack drawer export.
 * @param {object} ctx
 * @param {string} clipName Recorded file served under RECORDED_PATH_PREFIX.
 * @param {string} recordedType MediaRecorder type of the clip.
 * @returns {Promise<{ detail: string }>}
 */
async function runMsePopupFlow(ctx, clipName, recordedType) {
  const pageUrl = `${ctx.baseUrl}${MSE_PAGE_PATH}${PAGE_QUERIES[FLOW_POPUP_UI]}`;
  const { targetId, pageCtx } = await openFixturePage(ctx, pageUrl, MSE_PAGE_TITLE);
  try {
    const capture = await feedAndListMse(ctx, pageCtx, pageUrl, clipName, recordedType);
    if (capture.unsupported) {
      throw new Error(capture.unsupported);
    }
    return await runMsePopupUiFlow(
      ctx,
      { pageTargetId: targetId, tabId: capture.tabId, item: capture.item },
      { readDownloadById, checkMsePackZip, clearStickerPack }
    );
  } finally {
    await ctx.closePage(targetId);
  }
}

/**
 * Opens the batch fixture page and drives a batch from the real popup, closed mid-way.
 * @param {object} ctx
 * @returns {Promise<{ detail: string }>}
 */
async function runPopupBatchFlow(ctx) {
  const pageUrl = `${ctx.baseUrl}${PATH_BATCH_PAGE}`;
  const { targetId } = await openFixturePage(ctx, pageUrl, BATCH_PAGE_TITLE);
  try {
    return await runBatchPopupFlow(ctx, { pageTargetId: targetId, pageUrl });
  } finally {
    await ctx.closePage(targetId);
  }
}

/**
 * Lists the MSE items of a tab through GET_MEDIA_FOR_TAB (which also drops the captures of
 * frames that no longer exist).
 * @param {object} ctx
 * @param {number} tabId
 * @param {string} pageUrl
 * @returns {Promise<{ listing: *, items: Array<object> }>}
 */
async function listMseItems(ctx, tabId, pageUrl) {
  const listing = await sendShort(ctx, { type: MSG_GET_MEDIA_FOR_TAB, tabId, tabUrl: pageUrl });
  const items = listing && Array.isArray(listing.items)
    ? listing.items.filter((entry) => entry && entry.isMse === true)
    : [];
  return { listing, items };
}

/**
 * Feeds the recorded clip to the MSE page inside the iframe of the host page.
 * @param {object} ctx
 * @param {{ cdp: object, sessionId: string }} pageCtx Session of the host page.
 * @param {string} clipName
 * @param {string} recordedType
 * @returns {Promise<{ unsupported?: string }>}
 */
async function feedIframe(ctx, pageCtx, clipName, recordedType) {
  const clipUrl = `${ctx.baseUrl}${RECORDED_PATH_PREFIX}${clipName}`;
  const frame = `document.getElementById(${JSON.stringify(MSE_FRAME_HOST_IFRAME_ID)}).contentWindow`;
  const fed = await evalLong(
    pageCtx,
    `(async () => await ${frame}.startMse(${JSON.stringify(clipUrl)}, ${JSON.stringify(recordedType)}))()`,
    MSE_FEED_TIMEOUT_MS
  );
  if (fed && fed.unsupported) {
    return { unsupported: `MediaSource.isTypeSupported is false for ${JSON.stringify(fed.candidates)} (recorded as "${recordedType}")` };
  }
  return {};
}

/**
 * Polls until the listing holds an MSE item announced by a child frame.
 * @param {object} ctx
 * @param {number} tabId
 * @param {string} pageUrl
 * @returns {Promise<object>} The listed item.
 */
async function waitForIframeItem(ctx, tabId, pageUrl) {
  let last = null;
  const item = await pollUntil(async () => {
    const result = await listMseItems(ctx, tabId, pageUrl);
    last = result.listing;
    return result.items.find((entry) => entry.frameId > MAIN_FRAME_ID);
  }, MEDIA_LOOKUP_TIMEOUT_MS, MEDIA_LOOKUP_POLL_MS);
  if (!item) {
    throw new Error(`no MSE stream of a child frame listed for tab ${tabId} (last listing ${describeListing(last)})`);
  }
  return item;
}

/**
 * Polls until no listed MSE item carries the given id any more.
 * @param {object} ctx
 * @param {number} tabId
 * @param {string} pageUrl
 * @param {object} item The item expected to disappear.
 * @param {string} cause What happened to the frame, for the failure message.
 * @returns {Promise<void>}
 */
async function waitForItemGone(ctx, tabId, pageUrl, item, cause) {
  let lastItems = [];
  const gone = await pollUntil(async () => {
    const result = await listMseItems(ctx, tabId, pageUrl);
    lastItems = result.items;
    return !result.items.some((entry) => entry.mseId === item.mseId);
  }, FRAME_PRUNE_TIMEOUT_MS, MEDIA_LOOKUP_POLL_MS);
  if (!gone) {
    throw new Error(`MSE item ${JSON.stringify(summarizeMseItem(item))} still listed ${FRAME_PRUNE_TIMEOUT_MS} ms after ${cause} (items ${JSON.stringify(lastItems.map(summarizeMseItem))})`);
  }
}

/**
 * Captures a stream in an iframe, reloads the iframe and expects the capture to leave the
 * list, then captures again, removes the iframe element and expects the same.
 * @param {object} ctx
 * @param {string} clipName Recorded file served under RECORDED_PATH_PREFIX.
 * @param {string} recordedType MediaRecorder type of the clip.
 * @returns {Promise<{ detail: string }>}
 */
async function runMseIframePruneFlow(ctx, clipName, recordedType) {
  const pageUrl = `${ctx.baseUrl}${MSE_FRAME_HOST_PAGE_PATH}`;
  const { targetId, pageCtx } = await openFixturePage(ctx, pageUrl, MSE_FRAME_HOST_PAGE_TITLE);
  const frame = `document.getElementById(${JSON.stringify(MSE_FRAME_HOST_IFRAME_ID)})`;
  try {
    const frameReady = await pollUntil(
      () => evalInPage(pageCtx, `(() => { const w = ${frame}.contentWindow; return w.document.readyState === "complete" && typeof w.startMse === "function"; })()`).catch(() => false),
      PAGE_READY_TIMEOUT_MS,
      SHORT_POLL_MS
    );
    if (!frameReady) {
      throw new Error(`the iframe of ${pageUrl} did not load within ${PAGE_READY_TIMEOUT_MS}ms`);
    }
    const tabId = await findTabId(ctx, pageUrl);

    const firstFeed = await feedIframe(ctx, pageCtx, clipName, recordedType);
    if (firstFeed.unsupported) {
      throw new Error(firstFeed.unsupported);
    }
    const first = await waitForIframeItem(ctx, tabId, pageUrl);

    const reloadStarted = Date.now();
    await evalInPage(
      pageCtx,
      `new Promise((resolve) => { ${frame}.addEventListener("load", resolve, { once: true }); ${frame}.contentWindow.location.reload(); })`,
      true
    );
    await waitForItemGone(ctx, tabId, pageUrl, first, 'the iframe reloaded');
    const reloadMs = Date.now() - reloadStarted;

    const secondFeed = await feedIframe(ctx, pageCtx, clipName, recordedType);
    if (secondFeed.unsupported) {
      throw new Error(secondFeed.unsupported);
    }
    const second = await waitForIframeItem(ctx, tabId, pageUrl);
    if (second.mseId === first.mseId) {
      throw new Error(`the reloaded iframe announced the same MSE id as before: ${second.mseId}`);
    }

    const removeStarted = Date.now();
    await evalInPage(pageCtx, `${frame}.remove()`);
    await waitForItemGone(ctx, tabId, pageUrl, second, 'the iframe was removed');
    return { detail: `capture ${first.mseId} dropped ${reloadMs} ms after a reload, ${second.mseId} dropped ${Date.now() - removeStarted} ms after the iframe was removed` };
  } finally {
    await ctx.closePage(targetId);
  }
}

const STATUS_OK = 'ok';
const STATUS_SKIPPED = 'skipped';
const STATUS_FAILED = 'failed';

/**
 * Runs one MSE flow and logs its outcome. Never throws.
 * @param {object} ctx
 * @param {string} flow
 * @param {() => Promise<{ skipped: string }|{ detail: string }>} body
 * @returns {Promise<{ status: string, message: string }>}
 */
async function runLoggedFlow(ctx, flow, body) {
  const started = Date.now();
  try {
    if (typeof ctx.isAborted === 'function' && ctx.isAborted()) {
      throw new Error('the run was aborted, flow not started');
    }
    const outcome = await body();
    if (outcome.skipped) {
      ctx.log(`  flow ${flow}: SKIPPED (${FLOW_LABELS[flow]}: ${outcome.skipped}) (${Date.now() - started} ms)`);
      return { status: STATUS_SKIPPED, message: outcome.skipped };
    }
    ctx.log(`  flow ${flow}: ok (${Date.now() - started} ms) - ${outcome.detail}`);
    return { status: STATUS_OK, message: '' };
  } catch (err) {
    const message = `${FLOW_LABELS[flow]}: ${err && err.message ? err.message : err}`;
    ctx.log(`  flow ${flow}: FAILED (${Date.now() - started} ms) - ${message}`);
    return { status: STATUS_FAILED, message };
  }
}

/**
 * Runs the MSE animated export flows (WebM, fMP4, the real popup, the iframe prune flow), then the
 * popup batch flow.
 * @param {{
 *   cdp: object,
 *   sessionId: string,
 *   baseUrl: string,
 *   downloadDir: string,
 *   isAborted?: () => boolean,
 *   recorded: { get: (name: string) => ({ type: string, bytes: Buffer }|undefined) },
 *   openPage: (url: string) => Promise<{ targetId: string, sessionId: string }>,
 *   closePage: (targetId: string) => Promise<void>,
 *   log: (line: string) => void
 * }} ctx The CDP session is the extension page one.
 * @returns {Promise<{ passed: number, skipped: number }>}
 * @throws {Error} When the recording or any flow failed (all flows still run).
 */
export async function runMseFlows(ctx) {
  ctx.log('MSE animated export flows:');
  if (typeof ctx.isAborted === 'function' && ctx.isAborted()) {
    throw new Error('E2E MSE flows not started: the run was aborted');
  }
  const clips = await recordClips(ctx);
  const results = [
    await runLoggedFlow(ctx, FLOW_WEBM, () => runMseGifFlow(ctx, FLOW_WEBM, RECORDED_VIDEO_NAME, clips.webmType)),
    await runLoggedFlow(ctx, FLOW_FMP4, async () => {
      if (clips.mp4SkipReason) {
        return { skipped: clips.mp4SkipReason };
      }
      if (clips.mp4Error) {
        throw new Error(clips.mp4Error);
      }
      return runMseGifFlow(ctx, FLOW_FMP4, RECORDED_VIDEO_MP4_NAME, clips.mp4Type);
    }),
    await runLoggedFlow(ctx, FLOW_POPUP_UI, () => runMsePopupFlow(ctx, RECORDED_VIDEO_NAME, clips.webmType)),
    await runLoggedFlow(ctx, FLOW_IFRAME_PRUNE, () => runMseIframePruneFlow(ctx, RECORDED_VIDEO_NAME, clips.webmType)),
    await runLoggedFlow(ctx, FLOW_POPUP_BATCH, () => runPopupBatchFlow(ctx))
  ];
  const failures = results.filter((result) => result.status === STATUS_FAILED).map((result) => result.message);
  if (failures.length > 0) {
    throw new Error(`E2E MSE flows failed: ${failures.join(' | ')}`);
  }
  return {
    passed: results.filter((result) => result.status === STATUS_OK).length,
    skipped: results.filter((result) => result.status === STATUS_SKIPPED).length
  };
}
