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
import { LIMITS, MESSAGE_TYPES } from '../src/config/constants.js';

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
  declarativeNetRequest: { updateSessionRules: async () => {} },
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

test('firefox MSE animated export stages through the tab then converts through the in-process offscreen module', async () => {
  const originalTabSend = globalThis.chrome.tabs.sendMessage;
  const originalRuntimeSend = globalThis.chrome.runtime.sendMessage;
  const runtimeOffscreenSends = [];
  const fetchCalls = [];
  globalThis.fetch = async (...args) => {
    fetchCalls.push(args);
    throw new Error('UNEXPECTED_FETCH');
  };
  globalThis.chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    tabMessages.push({ tabId, msg, opts });
    if (msg && msg.type === MESSAGE_TYPES.EXPORT_MSE_STREAM) {
      return { ok: true, staged: true, byteLength: 0 };
    }
    return { ok: true };
  };
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.target === 'offscreen') {
      runtimeOffscreenSends.push(msg);
    }
    return originalRuntimeSend(msg);
  };
  let responses;
  try {
    ({ responses } = await deliver({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: {
        url: 'mse://ff_mse_anim',
        isMse: true,
        mseId: 'ff_mse_anim',
        videoMime: 'video/mp4; codecs="avc1.64001f"',
        presetId: 'gif',
        filename: 'clip',
        tabId: 21,
        requestId: 'ff-mse-anim-1'
      }
    }));
  } finally {
    globalThis.chrome.tabs.sendMessage = originalTabSend;
    globalThis.chrome.runtime.sendMessage = originalRuntimeSend;
  }
  const exportMessages = tabMessages.filter((m) => m.msg.type === MESSAGE_TYPES.EXPORT_MSE_STREAM);
  assert.equal(exportMessages.length, 1);
  assert.equal(exportMessages[0].tabId, 21);
  assert.equal(exportMessages[0].msg.videoOnly, true);
  assert.equal(exportMessages[0].msg.audioOnly, false);
  // Nothing was staged, so the in-process module refuses the convert with its own error code:
  // the convert step reached it directly, never through runtime.sendMessage or getContexts.
  assert.equal(responses[0].ok, false);
  assert.equal(typeof responses[0].error, 'string');
  assert.doesNotMatch(responses[0].error, /establish connection|Receiving end/);
  assert.equal(runtimeOffscreenSends.length, 0);
  assert.equal(fetchCalls.length, 0);
  assert.equal(getContextsCalls, 0);
  assert.equal(downloads.length, 0);
});
