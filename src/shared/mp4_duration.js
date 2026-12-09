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

/**
 * Reads the presentation duration of a progressive (non-fragmented) MP4 from its movie header (mvhd)
 * box, so a caller without a playlist can still estimate the decoded size before decoding. A fragmented
 * file (moov with mvex) gives no duration: its header may describe more than the bytes at hand.
 */

// ISO/IEC 14496-12 box layout.
const BOX_HEADER_BYTES = 8;
const BOX_LARGE_HEADER_BYTES = 16;
const BOX_SIZE_TO_END = 0;
const BOX_SIZE_LARGE = 1;
const BOX_TYPE_MOOV = 0x6D6F6F76;
const BOX_TYPE_MVHD = 0x6D766864;
const BOX_TYPE_MVEX = 0x6D766578;
const FULL_BOX_HEADER_BYTES = 4;
const MVHD_VERSION_0 = 0;
const MVHD_VERSION_1 = 1;
// Body offsets after the version/flags field: creation time, modification time, timescale, duration.
const MVHD_V0_TIMESCALE_OFFSET = 8;
const MVHD_V0_MIN_BODY_BYTES = 16;
const MVHD_V1_TIMESCALE_OFFSET = 16;
const MVHD_V1_MIN_BODY_BYTES = 28;
const UINT32_UNKNOWN_DURATION = 0xFFFFFFFF;
const TWO_POW_32 = 0x100000000;

/**
 * Finds a box of the given type among the sibling boxes of a byte range.
 * @param {DataView} view
 * @param {number} start
 * @param {number} end
 * @param {number} type
 * @returns {{ bodyStart: number, bodyEnd: number } | null}
 */
function findBox(view, start, end, type) {
  let offset = start;
  while (offset + BOX_HEADER_BYTES <= end) {
    let size = view.getUint32(offset, false);
    const boxType = view.getUint32(offset + 4, false);
    let headerBytes = BOX_HEADER_BYTES;
    if (size === BOX_SIZE_LARGE) {
      if (offset + BOX_LARGE_HEADER_BYTES > end) {
        return null;
      }
      const high = view.getUint32(offset + BOX_HEADER_BYTES, false);
      const low = view.getUint32(offset + BOX_HEADER_BYTES + 4, false);
      size = high * TWO_POW_32 + low;
      headerBytes = BOX_LARGE_HEADER_BYTES;
    } else if (size === BOX_SIZE_TO_END) {
      size = end - offset;
    }
    if (size < headerBytes) {
      return null;
    }
    const boxEnd = Math.min(offset + size, end);
    if (boxType === type) {
      return { bodyStart: offset + headerBytes, bodyEnd: boxEnd };
    }
    offset += size;
  }
  return null;
}

/**
 * @param {ArrayBuffer | Uint8Array | null | undefined} input
 * @returns {number | null} The duration in seconds, or null when there is no usable mvhd duration
 *   (not an MP4, truncated or invalid boxes, unknown timescale or duration, or any fragmented file).
 */
export function readMp4DurationSec(input) {
  try {
    let bytes = null;
    if (input instanceof Uint8Array) {
      bytes = input;
    } else if (input instanceof ArrayBuffer) {
      bytes = new Uint8Array(input);
    }
    if (!bytes || bytes.byteLength < BOX_HEADER_BYTES) {
      return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const moov = findBox(view, 0, view.byteLength, BOX_TYPE_MOOV);
    if (!moov) {
      return null;
    }
    if (findBox(view, moov.bodyStart, moov.bodyEnd, BOX_TYPE_MVEX)) {
      // A fragmented file: its mvhd may carry the duration of the whole presentation while the bytes
      // hold only a part of it (a partial capture), so it is no usable size hint.
      return null;
    }
    const mvhd = findBox(view, moov.bodyStart, moov.bodyEnd, BOX_TYPE_MVHD);
    if (!mvhd || mvhd.bodyEnd - mvhd.bodyStart < FULL_BOX_HEADER_BYTES) {
      return null;
    }
    const version = view.getUint8(mvhd.bodyStart);
    const body = mvhd.bodyStart + FULL_BOX_HEADER_BYTES;
    const available = mvhd.bodyEnd - body;
    let timescale;
    let duration;
    if (version === MVHD_VERSION_1) {
      if (available < MVHD_V1_MIN_BODY_BYTES) {
        return null;
      }
      timescale = view.getUint32(body + MVHD_V1_TIMESCALE_OFFSET, false);
      const high = view.getUint32(body + MVHD_V1_TIMESCALE_OFFSET + 4, false);
      const low = view.getUint32(body + MVHD_V1_TIMESCALE_OFFSET + 8, false);
      if (high === UINT32_UNKNOWN_DURATION && low === UINT32_UNKNOWN_DURATION) {
        return null;
      }
      duration = high * TWO_POW_32 + low;
    } else if (version === MVHD_VERSION_0) {
      if (available < MVHD_V0_MIN_BODY_BYTES) {
        return null;
      }
      timescale = view.getUint32(body + MVHD_V0_TIMESCALE_OFFSET, false);
      duration = view.getUint32(body + MVHD_V0_TIMESCALE_OFFSET + 4, false);
      if (duration === UINT32_UNKNOWN_DURATION) {
        return null;
      }
    } else {
      return null;
    }
    if (timescale <= 0 || duration <= 0) {
      return null;
    }
    const seconds = duration / timescale;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}
