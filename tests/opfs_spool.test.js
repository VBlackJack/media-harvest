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
import { createOpfsSpool, estimateStorageHeadroomBytes } from '../src/offscreen/opfs_spool.js';

test('createOpfsSpool streams chunks to OPFS disk handle and cleans up temp file on revoke', async () => {
  const writtenChunks = [];
  let closed = false;
  let removedFile = '';

  const fakeStorage = {
    getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async (name) => ({
          createWritable: async () => ({
            write: async (chunk) => {
              writtenChunks.push(chunk);
            },
            close: async () => {
              closed = true;
            }
          }),
          getFile: async () => new Blob(writtenChunks, { type: 'video/webm' })
        }),
        removeEntry: async (name) => {
          removedFile = name;
        }
      })
    })
  };

  const spool = await createOpfsSpool('rec_123', 'video/webm', { storageApi: fakeStorage });
  assert.equal(spool.isDiskBacked, true);
  await spool.append(new Uint8Array([1, 2, 3, 4]));
  await spool.append(new Uint8Array([5, 6]));
  assert.equal(spool.getBytesWritten(), 6);

  const { blob, byteLength, cleanup } = await spool.finalize();
  assert.equal(closed, true);
  assert.equal(byteLength, 6);
  assert.equal(blob.size, 6);

  await cleanup();
  assert.match(removedFile, /^rec_123_\d+\.bin$/);
});

test('createOpfsSpool falls back cleanly to in-memory accumulation when OPFS is unavailable', async () => {
  const spool = await createOpfsSpool('mem_1', 'video/mp4', { storageApi: {} });
  assert.equal(spool.isDiskBacked, false);
  await spool.append(new Uint8Array([10, 20, 30]));
  const { blob, byteLength } = await spool.finalize();
  assert.equal(byteLength, 3);
  assert.equal(blob.type, 'video/mp4');
});

test('createOpfsSpool surfaces a rejected OPFS write on append and fails finalize clearly while removing the temp file', async () => {
  let removedFile = '';
  let aborted = false;
  const failingStorage = {
    getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async () => ({
          createWritable: async () => ({
            write: async () => {
              throw new Error('QuotaExceededError');
            },
            abort: async () => {
              aborted = true;
            },
            close: async () => {}
          })
        }),
        removeEntry: async (name) => {
          removedFile = name;
        }
      })
    })
  };

  const spool = await createOpfsSpool('rec_fail', 'video/webm', { storageApi: failingStorage });
  assert.equal(spool.isDiskBacked, true);
  await assert.rejects(spool.append(new Uint8Array([1, 2, 3])), /QuotaExceededError/);
  // The chain stays rejected: later appends keep rejecting instead of silently dropping data
  await assert.rejects(spool.append(new Uint8Array([4])), /QuotaExceededError/);
  // Finalize must not report a partial recording as complete
  await assert.rejects(spool.finalize(), /QuotaExceededError/);
  assert.equal(aborted, true);
  assert.match(removedFile, /^rec_fail_\d+\.bin$/);
});

/** Minimal OPFS fake that records every created and removed file name. */
function createRecordingStorage() {
  const created = [];
  const removed = [];
  const files = new Map();
  const dir = {
    getFileHandle: async (name) => {
      created.push(name);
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
  return {
    created,
    removed,
    storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) }
  };
}

test('createOpfsSpool gives every spool of the same request id its own temp file, with an optional role tag', async () => {
  const { created, storage } = createRecordingStorage();
  await createOpfsSpool('same_id', 'video/webm', { storageApi: storage });
  await createOpfsSpool('same_id', 'video/webm', { storageApi: storage });
  await createOpfsSpool('same_id', 'video/webm', { storageApi: storage, role: 'v' });
  await createOpfsSpool('same_id', 'video/webm', { storageApi: storage, role: 'a' });
  assert.equal(new Set(created).size, 4);
  assert.match(created[2], /^same_id_v_\d+\.bin$/);
  assert.match(created[3], /^same_id_a_\d+\.bin$/);
});

test('createOpfsSpool dispose removes the temp file after finalize, where abort is a no-op', async () => {
  const { removed, storage } = createRecordingStorage();
  const spool = await createOpfsSpool('rec_dispose', 'video/mp4', { storageApi: storage });
  await spool.append(new Uint8Array([1, 2, 3]));
  const { blob } = await spool.finalize();
  assert.equal(blob.size, 3);
  await spool.abort();
  assert.equal(removed.length, 0);
  await spool.dispose();
  assert.equal(removed.length, 1);
  assert.match(removed[0], /^rec_dispose_\d+\.bin$/);
});

test('createOpfsSpool dispose is idempotent and also removes a spool that was never finalized', async () => {
  const { removed, storage } = createRecordingStorage();
  const spool = await createOpfsSpool('rec_idem', 'video/mp4', { storageApi: storage });
  await spool.append(new Uint8Array([9]));
  await Promise.all([spool.dispose(), spool.dispose()]);
  await spool.dispose();
  assert.equal(removed.length, 1);
  const memorySpool = await createOpfsSpool('mem_dispose', 'video/mp4', { storageApi: {} });
  await memorySpool.append(new Uint8Array([1]));
  await memorySpool.dispose();
  await memorySpool.dispose();
});

test('createOpfsSpool waits for the orphan prune started by pruneOrphanedOpfsSpools before creating its temp file', async () => {
  // Fresh module instance: the prune promise is module state
  const fresh = await import('../src/offscreen/opfs_spool.js?prune-order');
  const events = [];
  let releaseKeys;
  const keysGate = new Promise((resolve) => { releaseKeys = resolve; });
  const spoolDir = {
    keys: async function* keys() {
      await keysGate;
      events.push('prune-listed');
      yield 'old_1.bin';
    },
    removeEntry: async (name) => { events.push(`remove:${name}`); },
    getFileHandle: async () => {
      events.push('spool-file-created');
      return { createWritable: async () => ({ write: async () => {}, close: async () => {} }) };
    }
  };
  const storage = {
    getDirectory: async () => ({ getDirectoryHandle: async () => spoolDir })
  };
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { storage }, configurable: true, writable: true });
  try {
    const prunePromise = fresh.pruneOrphanedOpfsSpools();
    const spoolPromise = fresh.createOpfsSpool('rec_p28', 'video/webm', { storageApi: storage });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, [], 'spool must not touch OPFS while the prune is still listing');
    releaseKeys();
    await prunePromise;
    const spool = await spoolPromise;
    assert.deepEqual(events, ['prune-listed', 'remove:old_1.bin', 'spool-file-created']);
    await spool.dispose();
  } finally {
    if (realNavigator) {
      Object.defineProperty(globalThis, 'navigator', realNavigator);
    } else {
      delete globalThis.navigator;
    }
  }
});

test('pruneOrphanedOpfsSpools runs once per context and returns the same promise', async () => {
  const fresh = await import('../src/offscreen/opfs_spool.js?prune-once');
  const first = fresh.pruneOrphanedOpfsSpools();
  const second = fresh.pruneOrphanedOpfsSpools();
  assert.equal(first, second);
  await first;
});

test('estimateStorageHeadroomBytes returns quota minus usage when both are finite and quota is larger', async () => {
  assert.equal(await estimateStorageHeadroomBytes({ estimate: async () => ({ quota: 1000, usage: 250 }) }), 750);
});

test('estimateStorageHeadroomBytes returns null for missing, invalid or exhausted estimates and for errors', async () => {
  assert.equal(await estimateStorageHeadroomBytes({}), null);
  assert.equal(await estimateStorageHeadroomBytes(null), null);
  assert.equal(await estimateStorageHeadroomBytes({ estimate: async () => ({}) }), null);
  assert.equal(await estimateStorageHeadroomBytes({ estimate: async () => ({ quota: 'x', usage: 1 }) }), null);
  assert.equal(await estimateStorageHeadroomBytes({ estimate: async () => ({ quota: 100, usage: 100 }) }), null);
  assert.equal(await estimateStorageHeadroomBytes({ estimate: async () => ({ quota: 100, usage: 200 }) }), null);
  assert.equal(await estimateStorageHeadroomBytes({ estimate: async () => ({ quota: Infinity, usage: 1 }) }), null);
  assert.equal(await estimateStorageHeadroomBytes({ estimate: async () => { throw new Error('boom'); } }), null);
  assert.equal(await estimateStorageHeadroomBytes({ estimate: () => { throw new Error('sync boom'); } }), null);
});
