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

import { LIMITS } from '../config/constants.js';
import { createOpfsSpool } from './opfs_spool.js';

const RAW_SPOOL_MIME_TYPE = 'application/octet-stream';
const READER_DISPOSED_ERROR = 'SPOOL_READER_DISPOSED';
const READER_CONSUMED_ERROR = 'SPOOL_READER_CONSUMED';

/**
 * @param {ArrayBuffer | Uint8Array} bytes
 * @returns {Uint8Array}
 */
function toUint8(bytes) {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

/**
 * Decides how many bytes a live recording may spool. A recording whose spool lives in memory keeps
 * LIMITS.MAX_HLS_BUFFER_BYTES. A disk-backed one may use a share of the free storage quota (split
 * between the recordings running at the same time), never less than the memory cap and never more
 * than LIMITS.LIVE_DISK_SPOOL_MAX_BYTES.
 * @param {{ diskBacked: boolean, headroomBytes: number | null, concurrentRecordings: number }} args
 * @returns {number}
 */
export function resolveLiveSpoolCapBytes({ diskBacked, headroomBytes, concurrentRecordings }) {
  const memoryCap = LIMITS.MAX_HLS_BUFFER_BYTES;
  if (!diskBacked || !Number.isFinite(headroomBytes) || headroomBytes <= 0) {
    return memoryCap;
  }
  const recordings = Number.isFinite(concurrentRecordings) && concurrentRecordings >= 1
    ? Math.floor(concurrentRecordings)
    : 1;
  const share = Math.floor((headroomBytes * LIMITS.LIVE_DISK_SPOOL_QUOTA_SHARE) / recordings);
  return Math.max(memoryCap, Math.min(LIMITS.LIVE_DISK_SPOOL_MAX_BYTES, share));
}

/**
 * Raw per-track segment spool for live recordings. The init segment (if any) is written first and
 * the segments follow in order, so the spooled bytes are exactly `init + seg0 + seg1 + ...`.
 * Segment bytes live on disk (OPFS) when available; only a small index stays in memory.
 * Without OPFS the segments stay in memory as the very buffers that were appended (no copy) and
 * the reader releases each one as soon as it has been read.
 * @param {string} requestId
 * @param {{ storageApi?: object, role?: string }} [options={}]
 * @returns {Promise<{
 *   isDiskBacked: boolean,
 *   appendInit: (bytes: ArrayBuffer | Uint8Array) => Promise<void>,
 *   appendSegment: (bytes: ArrayBuffer | Uint8Array, meta?: { discontinuity?: boolean }) => Promise<void>,
 *   getBytesSpooled: () => number,
 *   getSegmentCount: () => number,
 *   finalize: (mimeType?: string) => Promise<{
 *     blob: Blob,
 *     headBytes: Uint8Array,
 *     initSegment: Uint8Array | null,
 *     count: number,
 *     byteLength: number,
 *     discontinuityIndices: Set<number>,
 *     readSegment: (index: number) => Promise<Uint8Array>,
 *     dispose: () => Promise<void>
 *   }>,
 *   dispose: () => Promise<void>
 * }>}
 */
export async function createLiveSegmentSpool(requestId, options = {}) {
  const base = await createOpfsSpool(requestId, RAW_SPOOL_MIME_TYPE, {
    storageApi: options.storageApi,
    role: options.role
  });
  const isDiskBacked = base.isDiskBacked;

  /** @type {Array<{ offset: number, length: number, discontinuity: boolean }>} */
  const index = [];
  let initBytes = null;
  let totalBytes = 0;
  let finalized = false;
  let disposed = false;
  /** In-memory fallback storage, one slot per segment (aligned with `index`). */
  let memorySlots = [];

  const head = new Uint8Array(LIMITS.LIVE_SPOOL_HEAD_SNIFF_BYTES);
  let headLength = 0;
  const captureHead = (bytes) => {
    if (headLength >= LIMITS.LIVE_SPOOL_HEAD_SNIFF_BYTES || bytes.byteLength === 0) {
      return;
    }
    const take = Math.min(LIMITS.LIVE_SPOOL_HEAD_SNIFF_BYTES - headLength, bytes.byteLength);
    head.set(bytes.subarray(0, take), headLength);
    headLength += take;
  };

  const writeBytes = async (bytes) => {
    if (isDiskBacked) {
      await base.append(bytes);
    }
  };

  return {
    isDiskBacked,
    async appendInit(bytes) {
      if (finalized || initBytes || index.length > 0) {
        // A late init cannot precede segments already spooled: ignore it.
        return;
      }
      const view = toUint8(bytes);
      await writeBytes(view);
      initBytes = view;
      captureHead(view);
      totalBytes += view.byteLength;
    },
    async appendSegment(bytes, meta = {}) {
      if (finalized) {
        throw new Error('SPOOL_FINALIZED');
      }
      const view = toUint8(bytes);
      const entry = { offset: totalBytes, length: view.byteLength, discontinuity: Boolean(meta.discontinuity) };
      if (isDiskBacked) {
        await base.append(view);
      } else {
        memorySlots.push(view);
      }
      captureHead(view);
      index.push(entry);
      totalBytes += view.byteLength;
    },
    getBytesSpooled: () => totalBytes,
    getSegmentCount: () => index.length,
    async finalize(mimeType = RAW_SPOOL_MIME_TYPE) {
      if (finalized) {
        throw new Error('SPOOL_FINALIZED');
      }
      finalized = true;
      const discontinuityIndices = new Set();
      index.forEach((entry, i) => {
        if (entry.discontinuity) {
          discontinuityIndices.add(i);
        }
      });
      const count = index.length;
      const readerDispose = async () => {
        disposed = true;
        memorySlots = [];
        await base.dispose();
      };

      if (isDiskBacked) {
        const finalizedFile = await base.finalize();
        const diskBlob = finalizedFile.blob;
        const typedBlob = diskBlob.type === mimeType ? diskBlob : diskBlob.slice(0, diskBlob.size, mimeType);
        return {
          blob: typedBlob,
          headBytes: head.slice(0, headLength),
          initSegment: initBytes,
          count,
          byteLength: totalBytes,
          discontinuityIndices,
          async readSegment(i) {
            if (disposed) {
              throw new Error(READER_DISPOSED_ERROR);
            }
            const entry = index[i];
            if (!entry) {
              throw new Error('SEGMENT_OUT_OF_RANGE');
            }
            const slice = typedBlob.slice(entry.offset, entry.offset + entry.length);
            return new Uint8Array(await slice.arrayBuffer());
          },
          dispose: readerDispose
        };
      }

      // Memory fallback: segments are released one by one as they are read. The whole-recording
      // `blob` is only built on demand (zero-copy handoff) and then owns the bytes.
      const segmentSlots = memorySlots;
      memorySlots = [];
      let cachedBlob = null;
      return {
        get blob() {
          if (disposed) {
            throw new Error(READER_DISPOSED_ERROR);
          }
          if (!cachedBlob) {
            if (segmentSlots.some((slot) => slot === null)) {
              throw new Error(READER_CONSUMED_ERROR);
            }
            const parts = initBytes ? [initBytes, ...segmentSlots] : segmentSlots;
            cachedBlob = new Blob(parts, { type: mimeType });
            segmentSlots.length = 0;
          }
          return cachedBlob;
        },
        headBytes: head.slice(0, headLength),
        initSegment: initBytes,
        count,
        byteLength: totalBytes,
        discontinuityIndices,
        async readSegment(i) {
          if (disposed) {
            throw new Error(READER_DISPOSED_ERROR);
          }
          if (!index[i]) {
            throw new Error('SEGMENT_OUT_OF_RANGE');
          }
          const slot = segmentSlots[i];
          if (!slot) {
            throw new Error(READER_CONSUMED_ERROR);
          }
          segmentSlots[i] = null;
          return slot;
        },
        dispose: readerDispose
      };
    },
    async dispose() {
      disposed = true;
      memorySlots = [];
      await base.dispose();
    }
  };
}
