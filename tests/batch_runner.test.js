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

import test from 'node:test';
import assert from 'node:assert/strict';
import { describeBatchOutcome, handleBatchProgress, runBatchDownloads } from '../src/popup/batch_runner.js';
import { createFakeBatchQueue } from './fake_batch_queue.js';
import { IMAGE_CONVERT_FORMATS, LIMITS, MESSAGE_TYPES } from '../src/config/constants.js';

/** Runs a batch through the fake queue and resolves with the summary the popup computed. */
async function runQueuedBatch(options) {
  const { state, chromeApi } = options;
  let summary = null;
  const queue = createFakeBatchQueue({
    download: (msg) => chromeApi.runtime.sendMessage(msg),
    stopRequested: () => state.batchAbortRequested,
    onProgress: (message) => {
      summary = handleBatchProgress({ ...options, snapshot: message }) || summary;
    }
  });
  await runBatchDownloads({
    ...options,
    chromeApi: { runtime: { sendMessage: async (msg) => queue.handle(msg) } }
  });
  await queue.settled();
  return summary;
}

test('runBatchDownloads exits early on empty batch or active running batch', async () => {
  const state = { batchRunning: false, batchAbortRequested: false };
  const resEmpty = await runBatchDownloads({
    batchItems: [],
    state,
    chromeApi: {},
    translateFn: (k) => k
  });
  assert.equal(resEmpty.accepted, false);

  state.batchRunning = true;
  const resRunning = await runBatchDownloads({
    batchItems: [{ url: 'https://example.com/1.mp4' }],
    state,
    chromeApi: {},
    translateFn: (k) => k
  });
  assert.equal(resRunning.accepted, false);
});

test('runBatchDownloads executes downloads sequentially and summarizes success', async () => {
  const sentMessages = [];
  const statusUpdates = [];
  const state = {
    batchRunning: false,
    batchAbortRequested: false,
    settings: { filenameTemplate: 'default' },
    activeTabUrl: 'https://example.com/page',
    activeTabId: 42,
    cardsByUrl: new Map(),
    localPendingRequestIds: new Set(),
    selectedUrls: new Set(['https://example.com/v1.mp4'])
  };

  const chromeApi = {
    runtime: {
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return { ok: true };
      }
    }
  };

  const batchItems = [
    { url: 'https://example.com/v1.mp4', suggestedFilename: 'v1.mp4', ext: 'mp4' },
    { url: 'https://example.com/v2.mp4', suggestedFilename: 'v2.mp4', ext: 'mp4' }
  ];

  const result = await runQueuedBatch({
    batchItems,
    state,
    chromeApi,
    translateFn: (k, subs) => `${k}${subs ? `(${subs.join(',')})` : ''}`,
    setStatusBanner: (text) => statusUpdates.push(text),
    hideBatchConfirm: () => {},
    renderList: () => {},
    isFolderFilenameTemplate: () => false,
    batchDelayMs: 0
  });

  assert.equal(result.startedCount, 2);
  assert.equal(result.failedCount, 0);
  assert.equal(result.aborted, false);
  assert.equal(state.selectedUrls.size, 0);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].type, MESSAGE_TYPES.DOWNLOAD_MEDIA);
  assert.equal(sentMessages[0].payload.url, 'https://example.com/v1.mp4');
  assert.ok(statusUpdates.some((s) => s.includes('popup_status_batch_progress(1,2)')));
  assert.ok(statusUpdates.some((s) => s.includes('popup_status_batch_progress(2,2)')));
  assert.ok(statusUpdates.includes('popup_status_download_started'));
  assert.equal(state.batchRunning, false);
});

test('runBatchDownloads forwards the item media type as mediaType', async () => {
  const sentMessages = [];
  const state = {
    batchRunning: false,
    batchAbortRequested: false,
    settings: { filenameTemplate: 'default' },
    activeTabUrl: 'https://example.com/page',
    activeTabId: 42,
    cardsByUrl: new Map(),
    localPendingRequestIds: new Set(),
    selectedUrls: new Set()
  };
  const chromeApi = {
    runtime: {
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return { ok: true };
      }
    }
  };
  const batchItems = [
    { url: 'https://example.com/a.webm', type: 'audio', ext: 'webm', suggestedFilename: 'a.webm' },
    { url: 'https://example.com/v.mp4', type: 'video', ext: 'mp4', suggestedFilename: 'v.mp4' },
    { url: 'https://example.com/i.jpg', type: 'image', ext: 'jpg', suggestedFilename: 'i.jpg' },
    { url: 'https://example.com/n.bin', ext: 'bin', suggestedFilename: 'n.bin' }
  ];

  await runQueuedBatch({
    batchItems,
    state,
    chromeApi,
    translateFn: (k) => k,
    setStatusBanner: () => {},
    hideBatchConfirm: () => {},
    renderList: () => {},
    isFolderFilenameTemplate: () => false,
    batchDelayMs: 0
  });

  assert.deepEqual(
    sentMessages.map((m) => m.payload.mediaType),
    ['audio', 'video', 'image', '']
  );
});

test('runBatchDownloads aborts mid-flight when batchAbortRequested is triggered', async () => {
  const state = {
    batchRunning: false,
    batchAbortRequested: false,
    settings: { filenameTemplate: 'default' },
    cardsByUrl: new Map(),
    localPendingRequestIds: new Set(),
    selectedUrls: new Set(['https://example.com/v1.mp4'])
  };

  const sentMessages = [];
  const chromeApi = {
    runtime: {
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        state.batchAbortRequested = true; // request stop after first item
        return { ok: true };
      }
    }
  };

  const batchItems = [
    { url: 'https://example.com/v1.mp4', suggestedFilename: 'v1.mp4' },
    { url: 'https://example.com/v2.mp4', suggestedFilename: 'v2.mp4' },
    { url: 'https://example.com/v3.mp4', suggestedFilename: 'v3.mp4' }
  ];

  const result = await runQueuedBatch({
    batchItems,
    state,
    chromeApi,
    translateFn: (k) => k,
    setStatusBanner: () => {},
    batchDelayMs: 0
  });

  assert.equal(result.startedCount, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal(result.aborted, true);
  assert.equal(state.batchRunning, false);
});

test('runBatchDownloads applies selected batch image conversion format only when different', async () => {
  const sentMessages = [];
  const state = {
    batchRunning: false,
    batchAbortRequested: false,
    imageConvertFormat: IMAGE_CONVERT_FORMATS.PNG,
    imageScalePx: 1024,
    settings: { filenameTemplate: 'default' },
    activeTabUrl: 'https://example.com/gallery',
    activeTabId: 7,
    cardsByUrl: new Map(),
    localPendingRequestIds: new Set(),
    selectedUrls: new Set()
  };

  const chromeApi = {
    runtime: {
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return { ok: true };
      }
    }
  };

  const batchItems = [
    { url: 'https://cdn.example.com/hero.webp', type: 'image', ext: 'webp', width: 800, height: 600, suggestedFilename: 'hero.webp' },
    { url: 'https://cdn.example.com/icon.png', type: 'image', ext: 'png', width: 64, height: 64, suggestedFilename: 'icon.png' }
  ];

  const result = await runQueuedBatch({
    batchItems,
    state,
    chromeApi,
    translateFn: (k) => k,
    setStatusBanner: () => {},
    batchDelayMs: 0
  });

  assert.equal(result.startedCount, 2);
  assert.equal(sentMessages[0].payload.convertTo, 'png');
  assert.equal(sentMessages[0].payload.rasterSizePx, 1024);
  assert.equal(sentMessages[0].payload.filename, 'hero.png');
  assert.match(sentMessages[0].payload.requestId, /^batch_/);
  assert.equal(sentMessages[1].payload.convertTo, '');
  assert.equal(sentMessages[1].payload.filename, 'icon.png');
  assert.match(sentMessages[1].payload.requestId, /^batch_/);
  assert.notEqual(sentMessages[1].payload.requestId, sentMessages[0].payload.requestId);
});

test('runBatchDownloads reports "batch stopped" when stopped after items started, and "cancelled" when nothing started', async () => {
  const makeState = () => ({
    batchRunning: false,
    batchAbortRequested: false,
    settings: { filenameTemplate: 'default' },
    cardsByUrl: new Map(),
    localPendingRequestIds: new Set(),
    selectedUrls: new Set()
  });
  const batchItems = [
    { url: 'https://example.com/v1.mp4', suggestedFilename: 'v1.mp4' },
    { url: 'https://example.com/v2.mp4', suggestedFilename: 'v2.mp4' }
  ];

  const startedState = makeState();
  const startedBanners = [];
  await runQueuedBatch({
    batchItems,
    state: startedState,
    chromeApi: { runtime: { sendMessage: async () => { startedState.batchAbortRequested = true; return { ok: true }; } } },
    translateFn: (k) => k,
    setStatusBanner: (text) => startedBanners.push(text),
    batchDelayMs: 0
  });
  assert.equal(startedBanners.at(-1), 'popup_status_batch_stopped');

  const idleState = makeState();
  const idleBanners = [];
  await runQueuedBatch({
    batchItems,
    state: idleState,
    chromeApi: { runtime: { sendMessage: async () => { idleState.batchAbortRequested = true; return { ok: false, error: 'DOWNLOAD_FAILED' }; } } },
    translateFn: (k) => k,
    setStatusBanner: (text) => idleBanners.push(text),
    batchDelayMs: 0
  });
  assert.equal(idleBanners.at(-1), 'popup_status_download_cancelled');
});

test('runBatchDownloads hands the whole batch to the background queue in one message and does not wait for it', async () => {
  const sent = [];
  const state = {
    batchRunning: false,
    batchAbortRequested: false,
    settings: { filenameTemplate: 'default' },
    activeTabId: 3,
    cardsByUrl: new Map(),
    selectedUrls: new Set()
  };
  await runBatchDownloads({
    batchItems: [{ url: 'https://example.com/1.jpg' }, { url: 'https://example.com/2.jpg' }],
    state,
    chromeApi: {
      runtime: {
        sendMessage: async (msg) => {
          sent.push(msg);
          return { ok: true, running: true, total: 2, completed: 0 };
        }
      }
    },
    translateFn: (k) => k
  });

  assert.deepEqual(sent.map((m) => m.type), [MESSAGE_TYPES.START_BATCH_QUEUE]);
  assert.equal(sent[0].items.length, 2);
  assert.ok(sent[0].items.every((item) => item.tabId === 3 && item.saveAs === false && item.requestId));
  assert.equal(state.batchRunning, true);
});

test('a refused batch keeps the selection and says why; a truncated one says so at the end', async () => {
  const makeState = () => ({
    batchRunning: false,
    batchAbortRequested: false,
    settings: { filenameTemplate: 'default' },
    cardsByUrl: new Map(),
    selectedUrls: new Set(['https://example.com/0.jpg'])
  });
  const translateFn = (k) => k;

  const refused = makeState();
  const refusedBanners = [];
  await runBatchDownloads({
    batchItems: [{ url: 'https://example.com/0.jpg' }],
    state: refused,
    chromeApi: { runtime: { sendMessage: async () => ({ ok: false, error: 'BATCH_ALREADY_RUNNING' }) } },
    translateFn,
    setStatusBanner: (text) => refusedBanners.push(text)
  });
  assert.deepEqual(refusedBanners, ['popup_error_batch_running']);
  assert.equal(refused.batchRunning, false);
  assert.equal(refused.selectedUrls.size, 1);

  const capped = makeState();
  const cappedBanners = [];
  await runQueuedBatch({
    batchItems: Array.from({ length: LIMITS.MAX_BATCH_QUEUE_ITEMS + 1 }, (_, i) => ({ url: `https://example.com/${i}.jpg` })),
    state: capped,
    chromeApi: { runtime: { sendMessage: async () => ({ ok: true }) } },
    translateFn,
    setStatusBanner: (text) => cappedBanners.push(text)
  });
  assert.equal(cappedBanners.at(-1), 'popup_status_batch_capped');
});

test('the end of a batch only unticks the files it queued', async () => {
  const translateFn = (k) => k;
  const makeState = () => ({
    batchRunning: false,
    batchAbortRequested: false,
    settings: { filenameTemplate: 'default' },
    cardsByUrl: new Map(),
    selectedUrls: new Set(['https://example.com/queued.jpg', 'https://example.com/other.jpg'])
  });
  const batchItems = [{ url: 'https://example.com/queued.jpg' }];

  const own = makeState();
  await runQueuedBatch({ batchItems, state: own, chromeApi: { runtime: { sendMessage: async () => ({ ok: true }) } }, translateFn });
  assert.deepEqual([...own.selectedUrls], ['https://example.com/other.jpg']);

  const adopted = makeState();
  handleBatchProgress({ snapshot: { running: true, total: 3, completed: 1 }, state: adopted, translateFn });
  handleBatchProgress({ snapshot: { running: false, startedCount: 3 }, state: adopted, translateFn });
  assert.equal(adopted.selectedUrls.size, 2);

  const refused = makeState();
  const chromeApi = { runtime: { sendMessage: async () => ({ ok: false, error: 'BATCH_ALREADY_RUNNING' }) } };
  await runBatchDownloads({ batchItems, state: refused, chromeApi, translateFn });
  handleBatchProgress({ snapshot: { running: true, total: 3, completed: 1 }, state: refused, translateFn });
  handleBatchProgress({ snapshot: { running: false, startedCount: 3 }, state: refused, translateFn });
  assert.equal(refused.selectedUrls.size, 2);
});

test('the batch summary words the cancelled and incomplete files from the counters', () => {
  const translate = (k, args = []) => (args.length ? `${k}(${args.join(',')})` : k);
  const outcome = (counters) => describeBatchOutcome({
    startedCount: 0, failedCount: 0, lastError: '', aborted: false, capped: false, ...counters
  }, translate);

  assert.deepEqual(outcome({ startedCount: 2, cancelledCount: 1, partialCount: 1 }), [
    'popup_status_batch_started_other(2), popup_status_batch_cancelled_one. popup_status_batch_incomplete_one',
    false,
    { warning: true }
  ]);
  assert.deepEqual(outcome({ startedCount: 1, partialCount: 3 }), [
    'popup_status_batch_started_one. popup_status_batch_incomplete_other(3)',
    false,
    { warning: true }
  ]);
  assert.deepEqual(outcome({ cancelledCount: 2 }), ['popup_status_download_cancelled', false]);
  assert.deepEqual(outcome({
    startedCount: 2, failedCount: 1, lastError: 'HTTP 403', cancelledCount: 2, partialCount: 1
  }), [
    'popup_status_batch_partial(2,1,popup_error_http_status(403)) '
      + 'popup_status_batch_cancelled_other(2). popup_status_batch_incomplete_one',
    true
  ]);
  // Counters an older background worker does not send count as zero.
  assert.deepEqual(outcome({ startedCount: 2 }), ['popup_status_download_started', false]);
  // After Stop the summary stays as it was, whatever Stop itself cancelled.
  assert.deepEqual(outcome({ startedCount: 1, cancelledCount: 1, aborted: true }), ['popup_status_batch_stopped', false]);
});

test('a batch saves a recoloured SVG in its new colours and still registers it by its own address', async () => {
  const url = 'https://cdn.example.com/icons.svg';
  const recolored = 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E';
  const state = {
    batchRunning: false,
    settings: {},
    cardsByUrl: new Map([[url, { recoloredSvgUrl: recolored }]])
  };
  let payloads = null;
  let registered = null;
  await runBatchDownloads({
    batchItems: [{ url, type: 'image', ext: 'svg', svgSymbolId: 'star', suggestedFilename: 'star.svg' }],
    state,
    translateFn: (k) => k,
    chromeApi: {
      runtime: {
        sendMessage: async (msg) => {
          payloads = msg.items || payloads;
          return { ok: true, running: true, total: 1, completed: 0 };
        }
      }
    },
    registerItems: (items) => {
      registered = items;
    }
  });
  assert.equal(payloads[0].url, recolored);
  assert.equal(payloads[0].playlistUrl, recolored);
  assert.equal(payloads[0].svgSymbolId, '');
  assert.equal(registered[0].url, url);
  assert.equal(registered[0].requestId, payloads[0].requestId);
});
