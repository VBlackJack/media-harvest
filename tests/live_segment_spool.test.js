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
import { LIMITS } from '../src/config/constants.js';
import { createLiveSegmentSpool, resolveLiveSpoolCapBytes } from '../src/offscreen/live_segment_spool.js';

function createRecordingStorage() {
  const removed = [];
  const files = new Map();
  const dir = {
    getFileHandle: async (name) => {
      const chunks = [];
      files.set(name, chunks);
      return {
        createWritable: async () => ({
          write: async (chunk) => {
            chunks.push(chunk.slice());
          },
          close: async () => {},
          abort: async () => {}
        }),
        getFile: async () => new Blob(chunks)
      };
    },
    removeEntry: async (name) => {
      removed.push(name);
      files.delete(name);
    }
  };
  return { removed, files, storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } };
}

async function fillSpool(spool) {
  await spool.appendInit(new Uint8Array([0xaa, 0xbb]));
  await spool.appendSegment(new Uint8Array([1, 2, 3]));
  await spool.appendSegment(new Uint8Array([4, 5]), { discontinuity: true });
  await spool.appendSegment(new Uint8Array(0));
  await spool.appendSegment(new Uint8Array([6]));
}

test('disk-backed live segment spool indexes init and segments and reads each back by index', async () => {
  const { storage } = createRecordingStorage();
  const spool = await createLiveSegmentSpool('live_a', { storageApi: storage, role: 'v' });
  assert.equal(spool.isDiskBacked, true);
  await fillSpool(spool);
  assert.equal(spool.getBytesSpooled(), 8);
  assert.equal(spool.getSegmentCount(), 4);

  const reader = await spool.finalize('video/mp4');
  assert.equal(reader.blob.type, 'video/mp4');
  assert.deepEqual([...new Uint8Array(await reader.blob.arrayBuffer())], [0xaa, 0xbb, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...reader.initSegment], [0xaa, 0xbb]);
  assert.equal(reader.count, 4);
  assert.deepEqual([...reader.discontinuityIndices], [1]);
  assert.deepEqual([...reader.headBytes], [0xaa, 0xbb, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...(await reader.readSegment(0))], [1, 2, 3]);
  assert.deepEqual([...(await reader.readSegment(1))], [4, 5]);
  assert.equal((await reader.readSegment(2)).byteLength, 0);
  assert.deepEqual([...(await reader.readSegment(3))], [6]);
  await assert.rejects(reader.readSegment(9), /SEGMENT_OUT_OF_RANGE/);
});

test('disk-backed live segment spool dispose removes the temp file before and after finalize', async () => {
  const first = createRecordingStorage();
  const spoolA = await createLiveSegmentSpool('live_b', { storageApi: first.storage });
  await spoolA.appendSegment(new Uint8Array([1]));
  await spoolA.dispose();
  await spoolA.dispose();
  assert.equal(first.removed.length, 1);

  const second = createRecordingStorage();
  const spoolB = await createLiveSegmentSpool('live_b', { storageApi: second.storage });
  await spoolB.appendSegment(new Uint8Array([1]));
  const reader = await spoolB.finalize();
  await reader.dispose();
  await reader.dispose();
  await spoolB.dispose();
  assert.equal(second.removed.length, 1);
  await assert.rejects(reader.readSegment(0), /SPOOL_READER_DISPOSED/);
});

test('memory live segment spool reads from the appended buffers and releases each one once read', async () => {
  const spool = await createLiveSegmentSpool('live_mem', { storageApi: {} });
  assert.equal(spool.isDiskBacked, false);
  await fillSpool(spool);
  const reader = await spool.finalize('video/mp4');
  assert.deepEqual([...reader.discontinuityIndices], [1]);
  assert.deepEqual([...(await reader.readSegment(0))], [1, 2, 3]);
  await assert.rejects(reader.readSegment(0), /SPOOL_READER_CONSUMED/);
  // A consumed spool can no longer be handed off as a whole blob
  assert.throws(() => reader.blob, /SPOOL_READER_CONSUMED/);
  assert.deepEqual([...(await reader.readSegment(1))], [4, 5]);
  await reader.dispose();
  await assert.rejects(reader.readSegment(3), /SPOOL_READER_DISPOSED/);
});

test('memory live segment spool builds the whole blob lazily for a zero-copy handoff', async () => {
  const spool = await createLiveSegmentSpool('live_mem2', { storageApi: {} });
  await fillSpool(spool);
  const reader = await spool.finalize('video/mp4');
  const blob = reader.blob;
  assert.equal(blob.type, 'video/mp4');
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0xaa, 0xbb, 1, 2, 3, 4, 5, 6]);
  assert.equal(reader.blob, blob);
  await assert.rejects(reader.readSegment(0), /SPOOL_READER_CONSUMED/);
});

test('live segment spool ignores an init segment that arrives after a segment', async () => {
  const spool = await createLiveSegmentSpool('live_order', { storageApi: {} });
  await spool.appendSegment(new Uint8Array([1]));
  await spool.appendInit(new Uint8Array([2]));
  assert.equal(spool.getBytesSpooled(), 1);
  const reader = await spool.finalize();
  assert.equal(reader.initSegment, null);
  assert.deepEqual([...new Uint8Array(await reader.blob.arrayBuffer())], [1]);
});

test('live segment spool counts a segment only once its write has completed', async () => {
  let releaseWrite;
  const gate = new Promise((resolve) => {
    releaseWrite = resolve;
  });
  const storage = {
    getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async () => ({
          createWritable: async () => ({
            write: async () => {
              await gate;
            },
            close: async () => {},
            abort: async () => {}
          }),
          getFile: async () => new Blob([])
        }),
        removeEntry: async () => {}
      })
    })
  };
  const spool = await createLiveSegmentSpool('live_pending', { storageApi: storage });
  const pending = spool.appendSegment(new Uint8Array([1, 2, 3]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spool.getSegmentCount(), 0);
  assert.equal(spool.getBytesSpooled(), 0);
  releaseWrite();
  await pending;
  assert.equal(spool.getSegmentCount(), 1);
  assert.equal(spool.getBytesSpooled(), 3);
});

const GIB = 1024 * 1024 * 1024;

test('resolveLiveSpoolCapBytes keeps the memory cap off disk and for unknown or exhausted headroom', () => {
  const memoryCap = LIMITS.MAX_HLS_BUFFER_BYTES;
  assert.equal(resolveLiveSpoolCapBytes({ diskBacked: false, headroomBytes: 100 * GIB, concurrentRecordings: 1 }), memoryCap);
  assert.equal(resolveLiveSpoolCapBytes({ diskBacked: true, headroomBytes: null, concurrentRecordings: 1 }), memoryCap);
  assert.equal(resolveLiveSpoolCapBytes({ diskBacked: true, headroomBytes: 0, concurrentRecordings: 1 }), memoryCap);
  assert.equal(resolveLiveSpoolCapBytes({ diskBacked: true, headroomBytes: -5, concurrentRecordings: 1 }), memoryCap);
  assert.equal(resolveLiveSpoolCapBytes({ diskBacked: true, headroomBytes: Number.NaN, concurrentRecordings: 1 }), memoryCap);
});

test('resolveLiveSpoolCapBytes never exceeds the memory cap, whatever the headroom', () => {
  const base = { diskBacked: true, concurrentRecordings: 1 };
  assert.equal(LIMITS.LIVE_DISK_SPOOL_MAX_BYTES, LIMITS.MAX_HLS_BUFFER_BYTES);
  assert.equal(resolveLiveSpoolCapBytes({ ...base, headroomBytes: 100 * GIB }), LIMITS.MAX_HLS_BUFFER_BYTES);
  assert.equal(resolveLiveSpoolCapBytes({ ...base, headroomBytes: 2 * GIB }), LIMITS.MAX_HLS_BUFFER_BYTES);
  assert.equal(resolveLiveSpoolCapBytes({ ...base, headroomBytes: 1 * GIB }), LIMITS.MAX_HLS_BUFFER_BYTES);
  assert.equal(resolveLiveSpoolCapBytes({ ...base, headroomBytes: 5 * GIB, concurrentRecordings: 2 }), LIMITS.MAX_HLS_BUFFER_BYTES);
  assert.equal(resolveLiveSpoolCapBytes({ ...base, headroomBytes: 5 * GIB, concurrentRecordings: 0 }), LIMITS.MAX_HLS_BUFFER_BYTES);
  assert.equal(resolveLiveSpoolCapBytes({ ...base, headroomBytes: 5 * GIB, concurrentRecordings: undefined }), LIMITS.MAX_HLS_BUFFER_BYTES);
});

test('finalized readers expose the byte length of the recording, on disk and in memory', async () => {
  const disk = await createLiveSegmentSpool('live_len_d', { storageApi: createRecordingStorage().storage });
  await fillSpool(disk);
  const diskReader = await disk.finalize();
  assert.equal(diskReader.byteLength, 8);
  const memory = await createLiveSegmentSpool('live_len_m', { storageApi: {} });
  await fillSpool(memory);
  const memoryReader = await memory.finalize();
  assert.equal(memoryReader.byteLength, 8);
});
