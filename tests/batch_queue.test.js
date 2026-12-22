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
import { createBackgroundBatchQueue } from '../src/background/batch_queue.js';
import { LIMITS } from '../src/config/constants.js';

test('createBackgroundBatchQueue executes items sequentially, tracks failures, and emits progress snapshots', async () => {
  const progressEvents = [];
  const executed = [];
  const queue = createBackgroundBatchQueue({
    delayMs: 0,
    notifyProgress: (snap) => progressEvents.push(snap),
    executeItem: async (item) => {
      executed.push(item.url);
      if (item.fail) {
        throw new Error('HTTP_503');
      }
      return { downloadId: 1, requestId: item.requestId };
    }
  });

  const result = await queue.start([
    { url: 'https://cdn.example.com/1.jpg' },
    { url: 'https://cdn.example.com/2.jpg', fail: true },
    { url: 'https://cdn.example.com/3.jpg' }
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.startedCount, 2);
  assert.equal(result.failedCount, 1);
  assert.equal(result.lastError, 'HTTP_503');
  assert.equal(result.running, false);
  assert.deepEqual(executed, [
    'https://cdn.example.com/1.jpg',
    'https://cdn.example.com/2.jpg',
    'https://cdn.example.com/3.jpg'
  ]);
  assert.ok(progressEvents.length >= 4);
});

test('createBackgroundBatchQueue supports mid-flight cancellation and forwards cancelRequest', async () => {
  const cancelledIds = [];
  let queue;
  queue = createBackgroundBatchQueue({
    delayMs: 0,
    notifyProgress: () => {},
    cancelRequest: async (reqId) => {
      cancelledIds.push(reqId);
    },
    executeItem: async (item) => {
      if (item.triggerCancel) {
        await queue.cancel();
      }
      return { downloadId: 1, requestId: item.requestId };
    }
  });

  const result = await queue.start([
    { url: 'https://cdn.example.com/a.jpg', triggerCancel: true },
    { url: 'https://cdn.example.com/b.jpg' }
  ]);

  assert.equal(result.aborted, true);
  assert.equal(result.completed, 1);
  assert.equal(cancelledIds.length, 1);
});

test('the snapshot names the active request and a final stopped snapshot is always sent', async () => {
  const events = [];
  const queue = createBackgroundBatchQueue({
    delayMs: 0,
    notifyProgress: (snap) => events.push(snap),
    executeItem: async () => ({})
  });

  await queue.start([{ url: 'https://cdn.example.com/1.jpg', requestId: 'r1' }]);
  assert.ok(events.some((snap) => snap.running && snap.activeRequestId === 'r1'));
  assert.equal(events.at(-1).running, false);
  assert.equal(events.at(-1).activeRequestId, '');

  events.length = 0;
  await queue.start([]);
  assert.equal(events.at(-1).running, false);
});

test('the queue holds the keep-alive while it runs and releases it, also when items fail', async () => {
  let holds = 0;
  const queue = createBackgroundBatchQueue({
    delayMs: 0,
    notifyProgress: () => {},
    holdKeepAlive: () => {
      holds += 1;
      return () => {
        holds -= 1;
      };
    },
    executeItem: async () => {
      assert.equal(holds, 1);
      throw new Error('HTTP_503');
    }
  });

  const result = await queue.start([{ url: 'https://cdn.example.com/1.jpg' }]);
  assert.equal(result.failedCount, 1);
  assert.equal(result.lastError, 'HTTP_503');
  assert.equal(holds, 0);
});

test('the queue caps the number of items', async () => {
  const queue = createBackgroundBatchQueue({ delayMs: 0, notifyProgress: () => {}, executeItem: async () => ({}) });
  const items = Array.from({ length: LIMITS.MAX_BATCH_QUEUE_ITEMS + 5 }, (_, i) => ({ url: `https://cdn.example.com/${i}.jpg` }));
  const result = await queue.start(items);
  assert.equal(result.total, LIMITS.MAX_BATCH_QUEUE_ITEMS);
  assert.ok(LIMITS.MAX_BATCH_QUEUE_ITEMS <= LIMITS.MAX_TRACKED_DOWNLOADS, 'a batch must not evict its own transfers');
});

test('createBackgroundBatchQueue counts a cancelled item apart from the failures', async () => {
  const queue = createBackgroundBatchQueue({
    delayMs: 0,
    notifyProgress: () => {},
    executeItem: async (item) => {
      throw new Error(item.error);
    }
  });

  const result = await queue.start([{ error: 'HTTP_503' }, { error: 'DOWNLOAD_CANCELLED' }]);

  assert.equal(result.cancelledCount, 1);
  assert.equal(result.failedCount, 1);
  assert.equal(result.lastError, 'HTTP_503');
});

test('createBackgroundBatchQueue counts an incomplete file as started and partial, and resets per batch', async () => {
  const queue = createBackgroundBatchQueue({
    delayMs: 0,
    notifyProgress: () => {},
    executeItem: async (item) => ({ downloadId: 1, ...item.notes })
  });

  const result = await queue.start([
    { notes: { segmentsTruncated: true } },
    { notes: { liveEndReason: 'size_cap' } },
    { notes: { liveEndReason: 'failed_polls' } },
    { notes: { liveEndReason: 'multi_period' } },
    { notes: { liveSkippedSegments: 2 } },
    { notes: { excludedDurationSec: 12.5 } },
    { notes: { liveSkippedSegments: 0, excludedDurationSec: 0 } }
  ]);

  assert.equal(result.startedCount, 7);
  assert.equal(result.partialCount, 6);
  assert.equal((await queue.start([{ notes: {} }])).partialCount, 0);
});
