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

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../src/config/constants.js';
import {
  CANCEL_REASON,
  fetchWithManagedTimeout,
  isDashDescriptor,
  looksLikeDashXml,
  runWithConcurrency
} from '../src/shared/fetch_utils.js';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
});

test('isDashDescriptor and looksLikeDashXml detect DASH streams without relying solely on extensions', () => {
  assert.equal(isDashDescriptor('https://cdn.example.com/vod/stream.mpd?token=1'), true);
  assert.equal(isDashDescriptor('https://cdn.example.com/manifest#dash-video-hd'), true);
  assert.equal(isDashDescriptor('https://cdn.example.com/manifest', 'application/dash+xml'), true);
  assert.equal(isDashDescriptor('https://cdn.example.com/manifest', '', { streamFormat: 'dash' }), true);
  assert.equal(isDashDescriptor('https://cdn.example.com/hls/master.m3u8', 'application/vnd.apple.mpegurl'), false);

  assert.equal(looksLikeDashXml('<?xml version="1.0"?><MPD type="static"></MPD>'), true);
  assert.equal(looksLikeDashXml('#EXTM3U\n#EXT-X-VERSION:3'), false);
});

test('fetchWithManagedTimeout reserves Content-Length across concurrent requests and rolls back on failure', async () => {
  const byteTracker = { bytes: 0 };
  globalThis.fetch = async (url) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (String(url).includes('fail')) {
      return { ok: false, status: 503, headers: new Headers() };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '60' }),
      arrayBuffer: async () => new Uint8Array(60).buffer
    };
  };

  await assert.rejects(
    Promise.all([
      fetchWithManagedTimeout('https://example.com/a.bin', { responseMode: 'buffer', byteTracker, maxBytes: 100 }),
      fetchWithManagedTimeout('https://example.com/b.bin', { responseMode: 'buffer', byteTracker, maxBytes: 100 })
    ]),
    /STREAM_TOO_LARGE/
  );
  // First reservation stayed or both rolled back depending on completion; tracker must stay <= 100
  assert.ok(byteTracker.bytes <= 100);

  const trackerFail = { bytes: 10 };
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/fail.bin', {
      responseMode: 'buffer',
      byteTracker: trackerFail,
      maxBytes: 100
    }),
    /HTTP 503/
  );
  assert.equal(trackerFail.bytes, 10);
});

test('fetchWithManagedTimeout enforces streaming maxBytes even with Content-Encoding compression', async () => {
  const byteTracker = { bytes: 0 };
  let cancelCalled = false;
  let chunkIndex = 0;

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({
      'content-length': '10',
      'content-encoding': 'gzip'
    }),
    body: {
      getReader: () => ({
        read: async () => {
          chunkIndex += 1;
          if (chunkIndex === 1) {
            return { done: false, value: new Uint8Array(40) };
          }
          if (chunkIndex === 2) {
            return { done: false, value: new Uint8Array(40) };
          }
          return { done: true, value: undefined };
        },
        cancel: async () => {
          cancelCalled = true;
        }
      })
    }
  });

  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/compressed.bin', {
      responseMode: 'buffer',
      byteTracker,
      maxBytes: 50
    }),
    /STREAM_TOO_LARGE/
  );
  assert.equal(cancelCalled, true);
  assert.equal(byteTracker.bytes, 0);
});

test('fetchWithManagedTimeout rejects invalid URLs and respects user cancellation and timeouts', async () => {
  await assert.rejects(
    fetchWithManagedTimeout('ftp://example.com/file.mp4'),
    /INVALID_URL/
  );

  const cancelController = new AbortController();
  cancelController.abort(CANCEL_REASON);
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/seg.ts', {
      responseMode: 'buffer',
      cancelSignal: cancelController.signal
    }),
    /DOWNLOAD_CANCELLED/
  );

  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  });
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/slow.m3u8', {
      responseMode: 'text',
      timeoutMs: 15
    }),
    /FETCH_TIMEOUT/
  );
});

test('fetchWithManagedTimeout retries transient 503/network errors cleanly and does not retry 404', async () => {
  let transientAttempts = 0;
  const byteTracker = { bytes: 0 };
  globalThis.fetch = async () => {
    transientAttempts += 1;
    if (transientAttempts < 3) {
      return { ok: false, status: 503, headers: new Headers() };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([10, 20, 30, 40]).buffer
    };
  };

  const buf = await fetchWithManagedTimeout('https://example.com/seg_retry.ts', {
    responseMode: 'buffer',
    byteTracker,
    retries: 2,
    retryDelayMs: 1
  });
  assert.equal(transientAttempts, 3);
  assert.equal(buf.byteLength, 4);
  assert.equal(byteTracker.bytes, 4);

  let permanentAttempts = 0;
  globalThis.fetch = async () => {
    permanentAttempts += 1;
    return { ok: false, status: 404, headers: new Headers() };
  };
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/missing.ts', {
      responseMode: 'buffer',
      retries: 2,
      retryDelayMs: 1
    }),
    /HTTP 404/
  );
  assert.equal(permanentAttempts, 1);
});

function makeStreamingResponse(chunkSchedule, headers = {}, signal = null) {
  let index = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    body: {
      getReader: () => ({
        read: async () => {
          if (index >= chunkSchedule.length) {
            return { done: true, value: undefined };
          }
          const step = chunkSchedule[index];
          index += 1;
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, step.delayMs);
            if (signal) {
              signal.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new DOMException('Aborted', 'AbortError'));
              }, { once: true });
            }
          });
          return { done: false, value: step.bytes };
        },
        cancel: async () => {}
      })
    }
  };
}

test('fetchWithManagedTimeout treats the timeout as an idle timer that resets on every chunk', async () => {
  // Total transfer (6 x 50 ms = 300 ms) far exceeds timeoutMs, but no single gap does
  // (50 ms gap < 200 ms timeout < 300 ms total). Wide margins keep it stable under load.
  const chunks = Array.from({ length: 6 }, () => ({ delayMs: 50, bytes: new Uint8Array([1, 2]) }));
  globalThis.fetch = async (_url, { signal }) => makeStreamingResponse(chunks, {}, signal);
  const buf = await fetchWithManagedTimeout('https://example.com/slow_body.bin', {
    responseMode: 'buffer',
    timeoutMs: 200
  });
  assert.equal(buf.byteLength, 12);

  // A stalled body (single gap above timeoutMs) still times out.
  globalThis.fetch = async (_url, { signal }) => makeStreamingResponse([
    { delayMs: 5, bytes: new Uint8Array([1]) },
    { delayMs: 200, bytes: new Uint8Array([2]) }
  ], {}, signal);
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/stalled.bin', {
      responseMode: 'buffer',
      timeoutMs: 40
    }),
    /FETCH_TIMEOUT/
  );
});

test('fetchWithManagedTimeout still times out while waiting for response headers', async () => {
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  });
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/no_headers.bin', {
      responseMode: 'buffer',
      byteTracker: { bytes: 0 },
      timeoutMs: 20
    }),
    /FETCH_TIMEOUT/
  );
});

test('fetchWithManagedTimeout enforces maxBytes without a byteTracker and caps text fetches by default', async () => {
  globalThis.fetch = async () => makeStreamingResponse(
    [{ delayMs: 0, bytes: new Uint8Array(100) }, { delayMs: 0, bytes: new Uint8Array(100) }]
  );
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/big.bin', { responseMode: 'buffer', maxBytes: 150 }),
    /STREAM_TOO_LARGE/
  );

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': '10' }),
    arrayBuffer: async () => new ArrayBuffer(10)
  });
  const small = await fetchWithManagedTimeout('https://example.com/small.bin', {
    responseMode: 'buffer',
    maxBytes: 10
  });
  assert.equal(small.byteLength, 10);

  // Text mode defaults to LIMITS.MAX_TEXT_FETCH_BYTES, so an oversized declared length is rejected.
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': String(LIMITS.MAX_TEXT_FETCH_BYTES + 1) }),
    arrayBuffer: async () => new ArrayBuffer(8)
  });
  await assert.rejects(
    fetchWithManagedTimeout('https://example.com/huge.m3u8', { responseMode: 'text' }),
    /STREAM_TOO_LARGE/
  );
});

test('runWithConcurrency stops starting new items after the first worker failure', async () => {
  const started = [];
  const items = Array.from({ length: 10 }, (_v, i) => i);
  await assert.rejects(
    runWithConcurrency(items, 2, async (item) => {
      started.push(item);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (item === 1) {
        throw new Error('WORKER_FAILED');
      }
      return item;
    }),
    /WORKER_FAILED/
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(started.length < items.length, `expected pool to stop early, started ${started.length}`);
  assert.ok(started.length <= 4);
});
