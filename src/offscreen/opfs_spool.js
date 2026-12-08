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

const OPFS_SPOOL_DIR = 'media-harvest-spool';
/** Monotonic counter that keeps temp file names unique even for the same request id and millisecond. */
let spoolFileCounter = 0;

/** In-flight (or settled) orphan prune of this context; created lazily, shared by every caller. */
let prunePromise = null;

async function runPrune() {
  if (
    typeof navigator === 'undefined'
    || !navigator.storage
    || typeof navigator.storage.getDirectory !== 'function'
  ) {
    return;
  }
  try {
    const root = await navigator.storage.getDirectory();
    const spoolDir = await root.getDirectoryHandle(OPFS_SPOOL_DIR);
    if (typeof spoolDir.keys === 'function') {
      for await (const name of spoolDir.keys()) {
        if (typeof name === 'string' && name.endsWith('.bin')) {
          await spoolDir.removeEntry(name).catch(() => {});
        }
      }
    }
  } catch {
    // Directory may not exist yet or OPFS may be unavailable
  }
}

/**
 * Removes leftover OPFS spool files from prior offscreen crashes or forced teardowns.
 * Runs at most once per context: later calls return the same promise, so a prune can never delete
 * the files of a spool created after the first call. `createOpfsSpool` awaits this promise.
 * @returns {Promise<void>}
 */
export function pruneOrphanedOpfsSpools() {
  if (!prunePromise) {
    prunePromise = runPrune();
  }
  return prunePromise;
}

/**
 * Estimates the free space left in the origin storage quota.
 * @param {{ estimate?: () => Promise<{ quota?: number, usage?: number }> } | null} [storageApi]
 *   Defaults to `navigator.storage`.
 * @returns {Promise<number | null>} `quota - usage` when both are finite numbers and the quota is larger
 *   than the usage; null when the estimate is unavailable, invalid, exhausted or throws.
 */
export async function estimateStorageHeadroomBytes(storageApi) {
  try {
    const api = storageApi === undefined
      ? (typeof navigator !== 'undefined' && navigator.storage ? navigator.storage : null)
      : storageApi;
    if (!api || typeof api.estimate !== 'function') {
      return null;
    }
    const estimate = await api.estimate();
    const quota = estimate ? estimate.quota : undefined;
    const usage = estimate ? estimate.usage : undefined;
    if (!Number.isFinite(quota) || !Number.isFinite(usage) || quota <= usage) {
      return null;
    }
    return quota - usage;
  } catch {
    return null;
  }
}

/**
 * Creates a streaming chunk spool backed by the Origin Private File System (OPFS)
 * when available, falling back transparently to in-memory chunk accumulation.
 * Keeps long Tab Capture and Live DVR recordings off the JS heap.
 *
 * Lifecycle: `append` any number of chunks, then either `finalize` (returns the blob; its
 * `cleanup` removes the temp file) or `abort`. `abort` is a no-op once `finalize` has run, so
 * `dispose` is the one call that always removes the temp file, before or after `finalize`, and is
 * safe to call repeatedly. Every spool gets its own unique temp file name.
 * @param {string} requestId
 * @param {string} [mimeType='video/webm']
 * @param {{
 *   storageApi?: { getDirectory?: () => Promise<any> },
 *   role?: string
 * }} [options={}] `role` is an optional short tag added to the temp file name (for example 'v', 'a', 'out').
 * @returns {Promise<{
 *   isDiskBacked: boolean,
 *   append: (chunk: Blob | Uint8Array | ArrayBuffer) => Promise<number>,
 *   finalize: () => Promise<{ blob: Blob, byteLength: number, cleanup: () => Promise<void> }>,
 *   abort: () => Promise<void>,
 *   dispose: () => Promise<void>,
 *   getBytesWritten: () => number
 * }>}
 */
export async function createOpfsSpool(requestId, mimeType = 'video/webm', options = {}) {
  const safeId = String(requestId || `spool_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeRole = options.role ? `${String(options.role).replace(/[^a-zA-Z0-9-]/g, '')}_` : '';
  spoolFileCounter += 1;
  // A prune still listing the directory must finish before a new temp file appears in it
  if (prunePromise) {
    await prunePromise;
  }
  const fileName = `${safeId}_${safeRole}${Date.now()}${spoolFileCounter}.bin`;
  const storageApi = options.storageApi
    || (typeof navigator !== 'undefined' && navigator.storage ? navigator.storage : null);

  let dirHandle = null;
  let fileHandle = null;
  let writable = null;
  let isDiskBacked = false;

  if (storageApi && typeof storageApi.getDirectory === 'function') {
    try {
      const rootDir = await storageApi.getDirectory();
      dirHandle = await rootDir.getDirectoryHandle(OPFS_SPOOL_DIR, { create: true });
      fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
      writable = await fileHandle.createWritable();
      isDiskBacked = true;
    } catch {
      dirHandle = null;
      fileHandle = null;
      writable = null;
      isDiskBacked = false;
    }
  }

  const memoryChunks = [];
  let bytesWritten = 0;
  let writeChain = Promise.resolve();
  let closed = false;

  let tempFileRemoved = false;
  const removeTempFile = async () => {
    if (tempFileRemoved) {
      return;
    }
    tempFileRemoved = true;
    if (dirHandle && typeof dirHandle.removeEntry === 'function') {
      await dirHandle.removeEntry(fileName).catch(() => {});
    }
  };

  function resolveChunkSize(chunk) {
    if (!chunk) {
      return 0;
    }
    if (typeof chunk.size === 'number') {
      return chunk.size;
    }
    if (typeof chunk.byteLength === 'number') {
      return chunk.byteLength;
    }
    return 0;
  }

  function append(chunk) {
    const size = resolveChunkSize(chunk);
    if (closed || size === 0) {
      return Promise.resolve(bytesWritten);
    }
    bytesWritten += size;
    if (!isDiskBacked) {
      memoryChunks.push(chunk);
      return Promise.resolve(bytesWritten);
    }
    writeChain = writeChain.then(async () => {
      if (closed || !writable) {
        return;
      }
      await writable.write(chunk);
    });
    return writeChain.then(() => bytesWritten);
  }

  async function finalize() {
    if (closed) {
      return {
        blob: new Blob([], { type: mimeType }),
        byteLength: 0,
        cleanup: async () => {}
      };
    }
    try {
      await writeChain;
      closed = true;
      if (isDiskBacked && writable && fileHandle) {
        await writable.close();
        writable = null;
        const diskFile = await fileHandle.getFile();
        const typedBlob = diskFile.type === mimeType
          ? diskFile
          : diskFile.slice(0, diskFile.size, mimeType);
        return {
          blob: typedBlob,
          byteLength: typedBlob.size,
          cleanup: removeTempFile
        };
      }
      const blob = new Blob(memoryChunks, { type: mimeType });
      memoryChunks.length = 0;
      return {
        blob,
        byteLength: blob.size,
        cleanup: async () => {}
      };
    } catch (err) {
      closed = false;
      await abort();
      throw err;
    }
  }

  async function abort() {
    if (closed) {
      return;
    }
    closed = true;
    memoryChunks.length = 0;
    await writeChain.catch(() => {});
    if (writable) {
      if (typeof writable.abort === 'function') {
        await writable.abort().catch(() => {});
      } else if (typeof writable.close === 'function') {
        await writable.close().catch(() => {});
      }
      writable = null;
    }
    await removeTempFile();
  }

  let disposePromise = null;

  /**
   * Always removes the temp file, whatever the spool state; idempotent.
   * @returns {Promise<void>}
   */
  function dispose() {
    if (!disposePromise) {
      disposePromise = (async () => {
        await abort();
        memoryChunks.length = 0;
        await removeTempFile();
      })();
    }
    return disposePromise;
  }

  return {
    isDiskBacked,
    append,
    finalize,
    abort,
    dispose,
    getBytesWritten: () => bytesWritten
  };
}
