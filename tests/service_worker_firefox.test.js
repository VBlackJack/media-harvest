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

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS, MESSAGE_TYPES, STORAGE_KEYS } from '../src/config/constants.js';
import { requestRefererScopeExtension } from '../src/background/offscreen_transport.js';
import { buildIsoBox } from '../src/shared/fmp4_muxer.js';
import { buildStickerPackMseSubId } from '../src/shared/sticker_pack_rules.js';
import { readZipEntries } from '../scripts/e2e/zip_reader.mjs';

const prevChrome = globalThis.chrome;
const prevFetch = globalThis.fetch;
const prevSetInterval = globalThis.setInterval;
const prevClearInterval = globalThis.clearInterval;
const prevCreateObjectUrl = URL.createObjectURL;
const prevRevokeObjectUrl = URL.revokeObjectURL;

const WAIT_STEP_MS = 5;
const WAIT_MAX_ATTEMPTS = 400;
const sessionStore = new Map();
const messageHandlers = [];
const downloadChangedHandlers = [];
const downloads = [];
const tabMessages = [];
const runtimeBroadcasts = [];
const dnrLiveRules = new Map();
const extendViaRuntime = [];
const intervals = [];
const clearedIntervals = [];
const revokedUrls = [];
let getContextsCalls = 0;
let platformInfoCalls = 0;
let downloadSearchState = 'complete';
let downloadSearchEmpty = false;
let downloadCancelCalls = 0;
let getDirectoryCalls = 0;
let blobCounter = 0;

globalThis.setInterval = (fn, delay, ...args) => {
  const handle = prevSetInterval(fn, delay, ...args);
  handle.unref();
  intervals.push({ handle, fn, delay });
  return handle;
};
globalThis.clearInterval = (handle) => {
  clearedIntervals.push(handle);
  prevClearInterval(handle);
};

URL.createObjectURL = () => {
  blobCounter += 1;
  return `blob:moz-extension://test/${blobCounter}`;
};
URL.revokeObjectURL = (url) => {
  revokedUrls.push(url);
};

globalThis.chrome = {
  action: {
    setBadgeBackgroundColor: async () => {},
    setBadgeText: async () => {}
  },
  storage: {
    session: {
      get: async (key) => {
        if (typeof key === 'string') {
          return sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {};
        }
        return Object.fromEntries(sessionStore.entries());
      },
      set: async (entries) => {
        for (const [k, v] of Object.entries(entries)) {
          sessionStore.set(k, v);
        }
      },
      remove: async (key) => {
        sessionStore.delete(key);
      }
    },
    sync: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({}), set: async () => {}, remove: async () => {} }
  },
  webRequest: {
    onHeadersReceived: { addListener: () => {} },
    onBeforeRequest: { addListener: () => {} }
  },
  tabs: {
    onUpdated: { addListener: () => {} },
    onRemoved: { addListener: () => {} },
    sendMessage: async (tabId, msg) => {
      tabMessages.push({ tabId, msg });
      return { ok: true };
    }
  },
  declarativeNetRequest: {
    updateSessionRules: async (update) => {
      // Atomic like the browser: removals first, then the additions; a duplicate id rejects the whole call.
      const remaining = new Set(dnrLiveRules.keys());
      for (const id of update.removeRuleIds || []) {
        remaining.delete(id);
      }
      for (const rule of update.addRules || []) {
        if (remaining.has(rule.id)) {
          throw new Error(`Rule with id ${rule.id} does not have a unique ID.`);
        }
        remaining.add(rule.id);
      }
      for (const id of update.removeRuleIds || []) {
        dnrLiveRules.delete(id);
      }
      for (const rule of update.addRules || []) {
        dnrLiveRules.set(rule.id, structuredClone(rule));
      }
    },
    getSessionRules: async () => [...dnrLiveRules.values()].map((rule) => structuredClone(rule))
  },
  scripting: { executeScript: async () => [] },
  downloads: {
    download: async (opts) => {
      const id = downloads.length + 1;
      downloads.push({ id, ...opts });
      return id;
    },
    cancel: async () => {
      downloadCancelCalls += 1;
    },
    search: async ({ id }) => (downloadSearchEmpty ? [] : [{ id, state: downloadSearchState }]),
    onChanged: { addListener: (fn) => downloadChangedHandlers.push(fn) }
  },
  runtime: {
    id: 'test-ext-id',
    getURL: (rel) => `moz-extension://test-id/${rel}`,
    getContexts: () => {
      getContextsCalls += 1;
      throw new Error('getContexts must never be called on the Firefox path');
    },
    getPlatformInfo: async () => {
      platformInfoCalls += 1;
      return { os: 'win' };
    },
    sendMessage: async (msg) => {
      if (msg && msg.type === MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE) {
        extendViaRuntime.push(msg);
      }
      if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS) {
        runtimeBroadcasts.push(msg);
      }
      throw new Error('Could not establish connection. Receiving end does not exist.');
    },
    sendNativeMessage: async () => ({ ok: true }),
    onMessage: { addListener: (fn) => messageHandlers.push(fn) }
  }
};

// Counts the OPFS prune that runs when the in-process offscreen module is first loaded.
Object.defineProperty(globalThis.navigator, 'storage', {
  configurable: true,
  value: {
    getDirectory: async () => {
      getDirectoryCalls += 1;
      throw new Error('no OPFS in tests');
    }
  }
});

await import('../src/background/service_worker.js');

/**
 * Polls until the condition holds, failing after a bounded number of attempts.
 * @param {() => boolean} condition
 * @returns {Promise<void>}
 */
async function waitFor(condition) {
  for (let attempt = 0; attempt < WAIT_MAX_ATTEMPTS; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  assert.fail('condition not met within the polling budget');
}

/**
 * Builds a fetch stub serving a two-segment HLS playlist.
 * @param {() => void} [onSegment] Called for every segment request.
 * @returns {(url: any) => Promise<object>}
 */
function makeHlsFetch(onSegment = () => {}) {
  return async (url) => {
    if (String(url).endsWith('.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'a.ts', '#EXTINF:2.0,', 'b.ts', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    onSegment();
    const data = new Uint8Array(16).fill(0x47);
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(data.byteLength) },
      arrayBuffer: async () => data.slice().buffer
    };
  };
}

/**
 * Builds a stream download message.
 * @param {string} requestId
 * @returns {object}
 */
function streamMessage(requestId) {
  return {
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/hls/playlist.m3u8',
      playlistUrl: 'https://cdn.example.com/hls/playlist.m3u8',
      isStream: true,
      filename: 'clip.ts',
      requestId,
      tabId: 9
    }
  };
}

/**
 * Counts the keep-alive intervals that were created and not cleared yet.
 * @returns {number}
 */
function activeIntervalCount() {
  return intervals.length - clearedIntervals.length;
}

/**
 * Delivers a message to every captured listener like the browser does and resolves with the
 * first response; also reports how many listeners claimed an async response.
 * @param {object} message
 * @param {object} [sender]
 * @returns {Promise<{ responses: any[], asyncClaims: number }>}
 */
function deliver(message, sender = { id: 'test-ext-id', url: 'moz-extension://test-id/src/popup/popup.html' }) {
  return new Promise((resolve) => {
    const responses = [];
    let asyncClaims = 0;
    const sendResponse = (resp) => {
      responses.push(resp);
    };
    for (const handler of messageHandlers) {
      if (handler(message, sender, sendResponse) === true) {
        asyncClaims += 1;
      }
    }
    if (asyncClaims === 0) {
      resolve({ responses, asyncClaims });
      return;
    }
    const poll = () => {
      if (responses.length > 0) {
        setTimeout(() => resolve({ responses, asyncClaims }), 10);
      } else {
        setTimeout(poll, 2);
      }
    };
    poll();
  });
}

beforeEach(() => {
  sessionStore.clear();
  downloads.length = 0;
  tabMessages.length = 0;
  runtimeBroadcasts.length = 0;
  revokedUrls.length = 0;
  downloadSearchState = 'complete';
  downloadSearchEmpty = false;
  globalThis.fetch = prevFetch;
});

after(() => {
  globalThis.chrome = prevChrome;
  globalThis.fetch = prevFetch;
  globalThis.setInterval = prevSetInterval;
  globalThis.clearInterval = prevClearInterval;
  URL.createObjectURL = prevCreateObjectUrl;
  URL.revokeObjectURL = prevRevokeObjectUrl;
  for (const { handle } of intervals) {
    prevClearInterval(handle);
  }
});

test('firefox CANCEL_DOWNLOAD and STOP_LIVE_RECORD before any build never load the offscreen module', async () => {
  const cancel = await deliver({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: 'none' });
  assert.deepEqual(cancel.responses[0], { ok: true });
  const stop = await deliver({ type: MESSAGE_TYPES.STOP_LIVE_RECORD, requestId: 'none' });
  assert.deepEqual(stop.responses[0], { ok: true });
  assert.equal(getDirectoryCalls, 0);
});

test('firefox service_worker registers its own listener plus the offscreen bridge', () => {
  assert.equal(messageHandlers.length, 2);
  assert.equal(downloadChangedHandlers.length >= 1, true);
});

test('firefox GET_ACTIVE_BUILDS answers an empty list without getContexts', async () => {
  const { responses } = await deliver({ type: MESSAGE_TYPES.GET_ACTIVE_BUILDS });
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0], { ok: true, builds: [] });
  assert.equal(getContextsCalls, 0);
});

test('firefox START_TAB_CAPTURE reports TAB_CAPTURE_UNAVAILABLE', async () => {
  const { responses } = await deliver({
    type: MESSAGE_TYPES.START_TAB_CAPTURE,
    payload: { tabId: 3, tabUrl: 'https://example.com/watch' }
  });
  assert.deepEqual(responses[0], { ok: false, error: 'TAB_CAPTURE_UNAVAILABLE' });
});

test('firefox offscreen-targeted messages get exactly one response, from the bridge', async () => {
  const { responses, asyncClaims } = await deliver({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS
  });
  assert.equal(asyncClaims, 1);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].ok, true);
  assert.equal(responses[0].activeCount, 0);
});

test('firefox DOWNLOAD_HLS_SUBTITLE runs end to end through the in-process offscreen module', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n'
  });

  const { responses } = await deliver({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: { subtitleUrl: 'https://cdn.example.com/subs/en.vtt', requestId: 'ff-sub-1' }
  });
  assert.equal(responses[0].ok, true);
  assert.equal(typeof responses[0].downloadId, 'number');
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].url, /^blob:/);
  assert.equal(getContextsCalls, 0);
});

test('firefox CANCEL_DOWNLOAD and STOP_LIVE_RECORD resolve ok', async () => {
  const cancel = await deliver({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: 'none' });
  assert.deepEqual(cancel.responses[0], { ok: true });
  const stop = await deliver({ type: MESSAGE_TYPES.STOP_LIVE_RECORD, requestId: 'none' });
  assert.deepEqual(stop.responses[0], { ok: true });
  assert.equal(getContextsCalls, 0);
});

test('firefox stream build forwards progress through the local sink and keeps the page alive until the download completes', async () => {
  const intervalsBefore = intervals.length;
  const clearedBefore = clearedIntervals.length;
  const pingsBefore = platformInfoCalls;
  const activeBefore = activeIntervalCount();
  downloadSearchState = 'in_progress';
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'a.ts', '#EXTINF:2.0,', 'b.ts', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    const data = new Uint8Array(16).fill(0x47);
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(data.byteLength) },
      arrayBuffer: async () => data.slice().buffer
    };
  };

  const { responses } = await deliver({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/hls/playlist.m3u8',
      playlistUrl: 'https://cdn.example.com/hls/playlist.m3u8',
      isStream: true,
      filename: 'clip.ts',
      requestId: 'ff-stream-1',
      tabId: 9
    }
  });
  assert.equal(responses[0].ok, true);
  const downloadId = responses[0].downloadId;
  assert.match(downloads[downloadId - 1].url, /^blob:/);

  // Progress reached the background through the local sink and was forwarded to the tab overlay.
  const progress = tabMessages.filter((m) => m.msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS);
  assert.equal(progress.length > 0, true);
  assert.equal(progress[0].tabId, 9);
  assert.equal(progress[0].msg.requestId, 'ff-stream-1');

  // The per-download hold is still active: a ping interval exists and was not cleared.
  assert.equal(intervals.length, intervalsBefore + 1);
  assert.equal(intervals[intervals.length - 1].delay, LIMITS.EVENT_PAGE_KEEPALIVE_INTERVAL_MS);
  assert.equal(clearedIntervals.length, clearedBefore);
  intervals[intervals.length - 1].fn();
  assert.equal(platformInfoCalls, pingsBefore + 1);

  // Completing the download releases the hold and clears the interval.
  for (const handler of downloadChangedHandlers) {
    handler({ id: downloadId, state: { current: 'complete' } });
  }
  await waitFor(() => clearedIntervals.length === clearedBefore + 1);
  assert.equal(activeIntervalCount(), activeBefore);
});

test('firefox downloads.search returning no item releases the per-download hold', async () => {
  const activeBefore = activeIntervalCount();
  downloadSearchEmpty = true;
  globalThis.fetch = makeHlsFetch();
  const { responses } = await deliver(streamMessage('ff-stream-empty'));
  assert.equal(responses[0].ok, true);
  await waitFor(() => activeIntervalCount() === activeBefore);
  assert.equal(activeIntervalCount(), activeBefore);
});

test('firefox a failed build clears its keep-alive interval exactly once', async () => {
  const activeBefore = activeIntervalCount();
  const intervalsBefore = intervals.length;
  const clearedBefore = clearedIntervals.length;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  const { responses } = await deliver(streamMessage('ff-stream-fail'));
  assert.equal(responses[0].ok, false);
  await waitFor(() => clearedIntervals.length === clearedBefore + 1);
  assert.equal(intervals.length, intervalsBefore + 1);
  assert.equal(clearedIntervals.length, clearedBefore + 1);
  assert.equal(activeIntervalCount(), activeBefore);
});

test('firefox a cancel after the download started clears its keep-alive interval exactly once', async () => {
  const activeBefore = activeIntervalCount();
  const intervalsBefore = intervals.length;
  const clearedBefore = clearedIntervals.length;
  downloadSearchState = 'in_progress';
  globalThis.fetch = makeHlsFetch();
  const { responses } = await deliver(streamMessage('ff-stream-cancel'));
  assert.equal(responses[0].ok, true);
  assert.equal(activeIntervalCount(), activeBefore + 1);

  const cancel = await deliver({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: 'ff-stream-cancel' });
  assert.deepEqual(cancel.responses[0], { ok: true });
  for (const handler of downloadChangedHandlers) {
    handler({ id: responses[0].downloadId, state: { current: 'interrupted' } });
  }
  await waitFor(() => clearedIntervals.length === clearedBefore + 1);
  assert.equal(intervals.length, intervalsBefore + 1);
  assert.equal(clearedIntervals.length, clearedBefore + 1);
  assert.equal(activeIntervalCount(), activeBefore);
});

/* ------------------------------------------------------------ MSE capture to animated export */

const MSE_ANIM_TAB_ID = 21;
const MSE_ANIM_REQUEST_ID = 'ff-mse-anim-1';
const MSE_ANIM_VIDEO_MIME = 'video/mp4; codecs="avc1.64001f"';
const MSE_ANIM_KEY_FLAGS = 0x02000000;
const MSE_ANIM_BASE_TFDT = 120000;
const MSE_ANIM_FRAGMENT_COUNT = 4;
const MSE_ANIM_TIMESCALE = 1000;
const MSE_ANIM_SAMPLE_MS = 500;
const MSE_ANIM_SAMPLE_BYTES = 8;
const MSE_ANIM_DURATION_SEC = 3;
const MSE_ANIM_CONTENT_SENDER = Object.freeze({
  id: 'test-ext-id',
  tab: { id: MSE_ANIM_TAB_ID },
  frameId: 0,
  url: 'https://player.example.com/watch'
});

function mseU32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function mseU64(value) {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(value / 0x100000000), false);
  view.setUint32(4, value % 0x100000000, false);
  return out;
}

function mseAscii(text) {
  return new Uint8Array([...text].map((ch) => ch.charCodeAt(0)));
}

function mseConcat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

function mseFullBox(type, version, flags, fields) {
  const header = new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return buildIsoBox(type, [header, ...fields]);
}

/**
 * Builds a minimal video-only fMP4 capture: an init segment (one avc1 trak) followed by 1 s
 * fragments of two key samples each, as the MAIN-world hook would hand them to the bridge.
 * @returns {Uint8Array[]}
 */
function makeMseAnimFmp4Chunks() {
  const ftyp = buildIsoBox('ftyp', [mseAscii('isom'), mseU32(0), mseAscii('isomiso6')]);
  const mvhd = mseFullBox('mvhd', 0, 0, [mseU32(1), mseU32(2), mseU32(MSE_ANIM_TIMESCALE), mseU32(0), new Uint8Array(80)]);
  const tkhd = mseFullBox('tkhd', 0, 3, [mseU32(1), mseU32(2), mseU32(1), mseU32(0), mseU32(0), new Uint8Array(60)]);
  const mdhd = mseFullBox('mdhd', 0, 0, [mseU32(1), mseU32(2), mseU32(MSE_ANIM_TIMESCALE), mseU32(0), mseU32(0)]);
  const hdlr = mseFullBox('hdlr', 0, 0, [mseU32(0), mseAscii('vide'), new Uint8Array(12), new Uint8Array([0])]);
  const stsd = mseFullBox('stsd', 0, 0, [mseU32(1), buildIsoBox('avc1', [new Uint8Array(78)])]);
  const trak = buildIsoBox('trak', [
    tkhd,
    buildIsoBox('mdia', [mdhd, hdlr, buildIsoBox('minf', [buildIsoBox('stbl', [stsd])])])
  ]);
  const mvex = buildIsoBox('mvex', [mseFullBox('trex', 0, 0, [mseU32(1), mseU32(1), mseU32(0), mseU32(0), mseU32(0)])]);
  const init = mseConcat([ftyp, buildIsoBox('moov', [mvhd, trak, mvex])]);
  const trunFlags = 0x000001 | 0x000004 | 0x000100 | 0x000200;
  const fragments = Array.from({ length: MSE_ANIM_FRAGMENT_COUNT }, (_, index) => {
    const tfhd = mseFullBox('tfhd', 0, 0x020000, [mseU32(1)]);
    const tfdt = mseFullBox('tfdt', 1, 0, [mseU64(MSE_ANIM_BASE_TFDT + (index * MSE_ANIM_TIMESCALE))]);
    const trun = mseFullBox('trun', 0, trunFlags, [
      mseU32(2), mseU32(0), mseU32(MSE_ANIM_KEY_FLAGS),
      mseU32(MSE_ANIM_SAMPLE_MS), mseU32(MSE_ANIM_SAMPLE_BYTES),
      mseU32(MSE_ANIM_SAMPLE_MS), mseU32(MSE_ANIM_SAMPLE_BYTES)
    ]);
    const moof = buildIsoBox('moof', [
      mseFullBox('mfhd', 0, 0, [mseU32(index + 1)]),
      buildIsoBox('traf', [tfhd, tfdt, trun])
    ]);
    return mseConcat([moof, buildIsoBox('mdat', [new Uint8Array(MSE_ANIM_SAMPLE_BYTES * 2).fill(index)])]);
  });
  return [init, ...fragments];
}

/**
 * Installs a fake DOM whose <video> decodes any Blob URL at a fixed duration and whose canvases
 * return blank frames, so the whole convert pipeline runs in Node. Records the probed codecs and
 * the Blob URLs the video loads.
 * @returns {{ canPlayQueries: string[], videoSources: string[], restore: () => void }}
 */
function installMseAnimDom() {
  const previous = globalThis.document;
  const state = { canPlayQueries: [], videoSources: [] };
  globalThis.document = {
    createElement: (tag) => {
      if (tag !== 'video') {
        const canvas = { width: 0, height: 0 };
        canvas.getContext = () => ({
          clearRect: () => {},
          drawImage: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(canvas.width * canvas.height * 4) })
        });
        return canvas;
      }
      const listeners = {};
      let currentTime = 0;
      return {
        duration: MSE_ANIM_DURATION_SEC,
        videoWidth: 64,
        videoHeight: 48,
        canPlayType: (mime) => {
          state.canPlayQueries.push(mime);
          return 'maybe';
        },
        addEventListener: (name, fn) => { listeners[name] = fn; },
        removeEventListener: (name) => { delete listeners[name]; },
        removeAttribute: () => {},
        pause: () => {},
        load: () => {},
        get currentTime() { return currentTime; },
        set currentTime(value) {
          currentTime = value;
          queueMicrotask(() => { if (listeners.seeked) { listeners.seeked(); } });
        },
        set src(value) {
          state.videoSources.push(value);
          queueMicrotask(() => { if (listeners.loadeddata) { listeners.loadeddata(); } });
        }
      };
    }
  };
  state.restore = () => {
    globalThis.document = previous;
  };
  return state;
}

test('firefox MSE animated export stages the capture through the in-process bridge and converts it to a GIF', async () => {
  const originalTabSend = globalThis.chrome.tabs.sendMessage;
  const originalRuntimeSend = globalThis.chrome.runtime.sendMessage;
  const originalCreateObjectUrl = URL.createObjectURL;
  const createdBlobs = new Map();
  const runtimeOffscreenSends = [];
  const bridgeResponses = [];
  const fetchCalls = [];
  const dom = installMseAnimDom();
  URL.createObjectURL = (blob) => {
    const url = originalCreateObjectUrl(blob);
    createdBlobs.set(url, blob);
    return url;
  };
  globalThis.fetch = async (...args) => {
    fetchCalls.push(args);
    throw new Error('UNEXPECTED_FETCH');
  };
  // Stands in for the content bridge: forwards the capture to offscreen exactly as mse_bridge.js does.
  globalThis.chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    tabMessages.push({ tabId, msg, opts });
    if (!msg || msg.type !== MESSAGE_TYPES.EXPORT_MSE_STREAM) {
      return { ok: true };
    }
    for (const chunk of makeMseAnimFmp4Chunks()) {
      const { responses } = await deliver({
        target: 'offscreen',
        type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
        action: 'append',
        requestId: msg.requestId,
        track: 'video',
        chunkBase64: Buffer.from(chunk).toString('base64')
      }, MSE_ANIM_CONTENT_SENDER);
      bridgeResponses.push(responses[0]);
    }
    const { responses } = await deliver({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
      action: 'finalize',
      requestId: msg.requestId,
      audioOnly: msg.audioOnly,
      videoOnly: msg.videoOnly,
      audioFormat: 'm4a',
      videoMime: MSE_ANIM_VIDEO_MIME,
      audioMime: ''
    }, MSE_ANIM_CONTENT_SENDER);
    bridgeResponses.push(responses[0]);
    return responses[0];
  };
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.target === 'offscreen') {
      runtimeOffscreenSends.push(msg);
    }
    return originalRuntimeSend(msg);
  };
  let responses;
  let activeAfter;
  try {
    ({ responses } = await deliver({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: {
        url: 'mse://ff_mse_anim',
        isMse: true,
        mseId: 'ff_mse_anim',
        videoMime: MSE_ANIM_VIDEO_MIME,
        mimeType: 'video/mp4',
        mediaType: 'video',
        presetId: 'gif',
        filename: 'clip',
        tabId: MSE_ANIM_TAB_ID,
        requestId: MSE_ANIM_REQUEST_ID
      }
    }));
    ({ responses: [activeAfter] } = await deliver({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS
    }));
  } finally {
    globalThis.chrome.tabs.sendMessage = originalTabSend;
    globalThis.chrome.runtime.sendMessage = originalRuntimeSend;
    URL.createObjectURL = originalCreateObjectUrl;
    dom.restore();
  }

  // Step 1: the tab was asked for a video-only export and the bridge staged it in offscreen.
  const exportMessages = tabMessages.filter((m) => m.msg.type === MESSAGE_TYPES.EXPORT_MSE_STREAM);
  assert.equal(exportMessages.length, 1);
  assert.equal(exportMessages[0].tabId, MSE_ANIM_TAB_ID);
  assert.equal(exportMessages[0].msg.videoOnly, true);
  assert.equal(exportMessages[0].msg.audioOnly, false);
  assert.equal(bridgeResponses.length, MSE_ANIM_FRAGMENT_COUNT + 2);
  assert.ok(bridgeResponses.every((resp) => resp && resp.ok === true));
  const staged = bridgeResponses[bridgeResponses.length - 1];
  assert.equal(staged.staged, true);
  assert.equal(staged.blobUrl, undefined);
  assert.ok(staged.byteLength > 0);

  // Step 2: the convert consumed the staged entry and decoded the rebuilt fMP4 source.
  assert.equal(responses[0].ok, true, responses[0].error);
  assert.deepEqual(dom.canPlayQueries, [MSE_ANIM_VIDEO_MIME]);
  assert.equal(dom.videoSources.length >= 1, true);
  assert.equal(createdBlobs.get(dom.videoSources[0]).type, 'video/mp4');
  assert.equal(activeAfter.activeCount, 0);

  const download = downloads[responses[0].downloadId - 1];
  assert.equal(download.filename, 'clip.gif');
  const gifBlob = createdBlobs.get(download.url);
  assert.equal(gifBlob.type, 'image/gif');
  const head = new Uint8Array(await gifBlob.arrayBuffer()).slice(0, 4);
  assert.equal(String.fromCharCode(...head), 'GIF8');

  const progress = tabMessages.filter((m) => m.msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS
    && m.msg.requestId === MSE_ANIM_REQUEST_ID);
  assert.equal(progress.length > 0, true);
  assert.equal(progress[0].tabId, MSE_ANIM_TAB_ID);

  assert.equal(runtimeOffscreenSends.length, 0);
  assert.equal(fetchCalls.length, 0);
  assert.equal(getContextsCalls, 0);
});

test('firefox mixed Sticker & GIF Pack prepares its MSE item through the in-process bridge and builds the ZIP', async () => {
  const packId = 'ff-pack-mse-1';
  const originalTabSend = globalThis.chrome.tabs.sendMessage;
  const originalRuntimeSend = globalThis.chrome.runtime.sendMessage;
  const originalCreateObjectUrl = URL.createObjectURL;
  const createdBlobs = new Map();
  const runtimeOffscreenSends = [];
  const dom = installMseAnimDom();
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}${MSE_ANIM_TAB_ID}`, [
    { url: 'mse://ff_pack_mse', type: 'video', isMse: true, mseId: 'ff_pack_mse', frameId: 0, videoMime: MSE_ANIM_VIDEO_MIME }
  ]);
  URL.createObjectURL = (blob) => {
    const url = originalCreateObjectUrl(blob);
    createdBlobs.set(url, blob);
    return url;
  };
  // The HTTP item of the pack cannot be fetched here: the pack build counts it failed and goes on.
  globalThis.fetch = async () => {
    throw new Error('UNEXPECTED_FETCH');
  };
  // Stands in for the content bridge: forwards the capture to offscreen exactly as mse_bridge.js does.
  globalThis.chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    tabMessages.push({ tabId, msg, opts });
    if (!msg || msg.type !== MESSAGE_TYPES.EXPORT_MSE_STREAM) {
      return { ok: true };
    }
    for (const chunk of makeMseAnimFmp4Chunks()) {
      await deliver({
        target: 'offscreen',
        type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
        action: 'append',
        requestId: msg.requestId,
        track: 'video',
        chunkBase64: Buffer.from(chunk).toString('base64')
      }, MSE_ANIM_CONTENT_SENDER);
    }
    const { responses } = await deliver({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
      action: 'finalize',
      requestId: msg.requestId,
      audioOnly: msg.audioOnly,
      videoOnly: msg.videoOnly,
      audioFormat: 'm4a',
      videoMime: MSE_ANIM_VIDEO_MIME,
      audioMime: ''
    }, MSE_ANIM_CONTENT_SENDER);
    return responses[0];
  };
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.target === 'offscreen') {
      runtimeOffscreenSends.push(msg);
    }
    return originalRuntimeSend(msg);
  };
  let responses;
  let activeAfter;
  try {
    ({ responses } = await deliver({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: {
        presetId: 'gif',
        requestId: packId,
        packName: 'ffpack',
        items: [
          { url: 'https://cdn.example.com/unreachable.mp4', filename: 'unreachable' },
          {
            url: 'mse://ff_pack_mse',
            filename: 'capture',
            ext: 'mp4',
            mimeType: 'video/mp4',
            type: 'video',
            isMse: true,
            mseId: 'ff_pack_mse',
            frameId: 0,
            videoMime: MSE_ANIM_VIDEO_MIME,
            tabId: MSE_ANIM_TAB_ID
          }
        ]
      }
    }));
    ({ responses: [activeAfter] } = await deliver({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS
    }));
  } finally {
    globalThis.chrome.tabs.sendMessage = originalTabSend;
    globalThis.chrome.runtime.sendMessage = originalRuntimeSend;
    URL.createObjectURL = originalCreateObjectUrl;
    dom.restore();
  }

  assert.equal(responses[0].ok, true, responses[0].error);
  const exportMessages = tabMessages.filter((m) => m.msg.type === MESSAGE_TYPES.EXPORT_MSE_STREAM);
  assert.equal(exportMessages.length, 1);
  assert.equal(exportMessages[0].tabId, MSE_ANIM_TAB_ID);
  assert.deepEqual(exportMessages[0].opts, { frameId: 0 });
  assert.equal(exportMessages[0].msg.requestId, buildStickerPackMseSubId(packId, 1));
  assert.equal(exportMessages[0].msg.videoOnly, true);

  const download = downloads[responses[0].downloadId - 1];
  assert.equal(download.filename, 'ffpack.zip');
  const zip = new Uint8Array(await createdBlobs.get(download.url).arrayBuffer());
  const entries = readZipEntries(zip);
  const info = entries.find((entry) => entry.name === 'pack_info.json');
  const manifest = JSON.parse(Buffer.from(info.data).toString('utf8'));
  assert.equal(manifest.stickerCount, 1);
  const gifEntries = entries.filter((entry) => entry.name.endsWith('.gif'));
  assert.equal(gifEntries.length, 1);
  assert.equal(String.fromCharCode(...gifEntries[0].data.slice(0, 4)), 'GIF8');
  assert.equal(activeAfter.activeCount, 0);
  assert.equal(runtimeOffscreenSends.length, 0);
  assert.equal(getContextsCalls, 0);
});

/* ------------------------------------------------------------ MSE stream removal */

const MSE_REMOVAL_TAB = 77;
const MSE_REMOVAL_FRAME = 3;

const storedMseIds = (tabId) => (sessionStore.get(`${STORAGE_KEYS.TAB_MSE_PREFIX}${tabId}`) || [])
  .map((item) => `${item.frameId}:${item.mseId}`)
  .sort();

/**
 * Reports a captured MSE stream from a frame, the way the bridge content script does.
 * @param {number} frameId
 * @param {string} mseId
 * @returns {Promise<void>}
 */
async function reportFirefoxMseStream(frameId, mseId) {
  await deliver({
    type: MESSAGE_TYPES.MSE_STREAM_UPDATED,
    stream: { mseId, url: `mse://${mseId}`, mimeType: 'video/mp4', videoMime: 'video/mp4', totalBytes: 90000 }
  }, { tab: { id: MSE_REMOVAL_TAB }, frameId });
}

test('firefox MSE_STREAMS_REMOVED drops only the reporting frame\'s evicted captures', async () => {
  await reportFirefoxMseStream(0, 'ff_mse_a');
  await reportFirefoxMseStream(MSE_REMOVAL_FRAME, 'ff_mse_a');
  await reportFirefoxMseStream(MSE_REMOVAL_FRAME, 'ff_mse_b');
  await waitFor(() => storedMseIds(MSE_REMOVAL_TAB).length === 3);

  await deliver({
    type: MESSAGE_TYPES.MSE_STREAMS_REMOVED,
    mseIds: ['ff_mse_a', 42]
  }, { tab: { id: MSE_REMOVAL_TAB }, frameId: MSE_REMOVAL_FRAME });
  await waitFor(() => storedMseIds(MSE_REMOVAL_TAB).length === 2);
  assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), ['0:ff_mse_a', `${MSE_REMOVAL_FRAME}:ff_mse_b`]);
});

test('firefox listing probes the frame, keeps captures on a no-answer and drops them once the frame is gone', async () => {
  const originalTabSend = globalThis.chrome.tabs.sendMessage;
  const probes = [];
  let probeAnswer;
  globalThis.chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    probes.push({ tabId, type: msg.type, opts });
    return probeAnswer(tabId, opts);
  };
  const list = () => deliver({
    type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
    tabId: MSE_REMOVAL_TAB,
    tabUrl: 'https://example.com/watch'
  });
  try {
    await reportFirefoxMseStream(MSE_REMOVAL_FRAME, 'ff_probe_a');
    await waitFor(() => storedMseIds(MSE_REMOVAL_TAB).length === 1);
    const stored = sessionStore.get(`${STORAGE_KEYS.TAB_MSE_PREFIX}${MSE_REMOVAL_TAB}`);
    stored[0].capturedAt = 1;

    // Firefox resolves undefined when no listener answers: unknown, nothing is dropped.
    probeAnswer = () => undefined;
    await list();
    assert.deepEqual(probes, [{ tabId: MSE_REMOVAL_TAB, type: MESSAGE_TYPES.MSE_LIST_STREAMS, opts: { frameId: MSE_REMOVAL_FRAME } }]);
    assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), [`${MSE_REMOVAL_FRAME}:ff_probe_a`]);

    probeAnswer = () => Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    await list();
    assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), []);
  } finally {
    globalThis.chrome.tabs.sendMessage = originalTabSend;
  }
});

test('firefox routes the referer scope extension to the background handler locally, for the running job only', async () => {
  const answers = {};
  const rulesBefore = dnrLiveRules.size;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.m3u8')) {
      answers.known = await requestRefererScopeExtension('ff-scope-1', ['https://seg.cdn-ff.net/a.ts']);
      answers.unknown = await requestRefererScopeExtension('ff-unknown', ['https://seg.cdn-ff.net/a.ts']);
      answers.domains = [...dnrLiveRules.values()].pop().condition.requestDomains;
    }
    return makeHlsFetch()(url);
  };
  const message = streamMessage('ff-scope-1');
  message.payload.referer = 'https://example.com/watch';
  const { responses } = await deliver(message);
  assert.equal(responses[0].ok, true);
  assert.deepEqual(answers.known, { ok: true, added: 1 });
  assert.deepEqual(answers.unknown, { ok: false });
  assert.equal(answers.domains.includes('seg.cdn-ff.net'), true);
  assert.equal(extendViaRuntime.length, 0);
  assert.equal(dnrLiveRules.size, rulesBefore);
  assert.deepEqual(await requestRefererScopeExtension('ff-scope-1', ['https://seg.cdn-ff.net/a.ts']), { ok: false });
});

test('firefox stateful session-rules mock is atomic and rejects a duplicate id like the browser', async () => {
  const dnr = globalThis.chrome.declarativeNetRequest;
  const rule = (id) => ({ id, priority: 1, action: { type: 'block' }, condition: { urlFilter: 'x' } });
  const baseline = dnrLiveRules.size;
  const probeId = 987650;
  await dnr.updateSessionRules({ addRules: [rule(probeId)] });
  try {
    await assert.rejects(
      dnr.updateSessionRules({ addRules: [rule(probeId)] }),
      /Rule with id 987650 does not have a unique ID\./
    );
    await assert.rejects(
      dnr.updateSessionRules({ addRules: [rule(987651), rule(987651)] }),
      /Rule with id 987651 does not have a unique ID\./
    );
    assert.equal(dnrLiveRules.has(987651), false);
    assert.equal(dnrLiveRules.size, baseline + 1);
    await dnr.updateSessionRules({ removeRuleIds: [probeId], addRules: [rule(probeId)] });
    assert.equal(dnrLiveRules.has(probeId), true);
  } finally {
    await dnr.updateSessionRules({ removeRuleIds: [probeId] });
  }
});

test('firefox reports a refused direct download without any second attempt', async () => {
  const originalSearch = globalThis.chrome.downloads.search;
  globalThis.chrome.downloads.search = async ({ id }) => [{ id, state: 'interrupted', error: 'SERVER_FORBIDDEN' }];
  const originalSendMessage = globalThis.chrome.runtime.sendMessage;
  const states = [];
  globalThis.chrome.runtime.sendMessage = async (message) => {
    states.push(message);
  };
  try {
    const { responses } = await deliver({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', referer: 'https://example.com/' }
    });
    assert.equal(responses[0].ok, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(downloads.length, 1);
    const announced = states.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED);
    assert.deepEqual(announced.map((m) => [m.state, m.error]), [['interrupted', 'DOWNLOAD_FORBIDDEN']]);
  } finally {
    globalThis.chrome.downloads.search = originalSearch;
    globalThis.chrome.runtime.sendMessage = originalSendMessage;
  }
});
