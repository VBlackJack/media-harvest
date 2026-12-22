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

import { createBackgroundBatchQueue } from '../src/background/batch_queue.js';
import { MESSAGE_TYPES } from '../src/config/constants.js';

/**
 * The real background queue behind the three popup messages, running each item through the
 * test's DOWNLOAD_MEDIA fake.
 * @param {{ download: (msg: object) => Promise<object>, onProgress: (msg: object) => void, stopRequested?: () => boolean }} deps
 * @returns {{ handle: (msg: object) => object | Promise<object> | undefined, settled: () => Promise<void> }}
 */
export function createFakeBatchQueue({ download, onProgress, stopRequested = () => false }) {
  let done = Promise.resolve();
  const queue = createBackgroundBatchQueue({
    executeItem: async (item) => {
      const response = await download({ type: MESSAGE_TYPES.DOWNLOAD_MEDIA, payload: item });
      if (stopRequested()) {
        await queue.cancel();
      }
      if (!response || !response.ok) {
        throw new Error((response && response.error) || 'DOWNLOAD_FAILED');
      }
      return response;
    },
    notifyProgress: (snapshot) => onProgress({ type: MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, ...snapshot }),
    delayMs: 0
  });
  return {
    handle(msg) {
      if (msg.type === MESSAGE_TYPES.START_BATCH_QUEUE) {
        done = queue.start(msg.items);
        return { ok: true, ...queue.getSnapshot() };
      }
      if (msg.type === MESSAGE_TYPES.CANCEL_BATCH_QUEUE) {
        return queue.cancel().then((snapshot) => ({ ok: true, ...snapshot }));
      }
      if (msg.type === MESSAGE_TYPES.GET_BATCH_QUEUE_STATE) {
        return { ok: true, ...queue.getSnapshot() };
      }
      return undefined;
    },
    settled: () => done
  };
}
