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

/*
 * Minimal top-level ISO BMFF (MP4) box walker used by the end-to-end checks.
 */

const BOX_HEADER_BYTES = 8;
const BOX_LARGE_HEADER_BYTES = 16;
const BOX_SIZE_LARGE_MARKER = 1;
const BOX_SIZE_TO_END_MARKER = 0;
const BOX_TYPE_OFFSET = 4;
const BOX_TYPE_LENGTH = 4;
const BOX_LARGE_SIZE_OFFSET = 8;

/**
 * @typedef {object} Mp4Box
 * @property {string} type Four-character box type.
 * @property {number} offset Byte offset of the box header in the source buffer.
 * @property {number} size Total box size in bytes, header included.
 * @property {number} headerSize Header length in bytes (8, or 16 for a 64-bit size).
 */

/**
 * Walks the top-level boxes of an ISO BMFF buffer.
 * Supports 32-bit sizes, 64-bit largesize (size field 1) and size 0 (box extends to the end).
 * @param {Uint8Array} bytes
 * @returns {Array<Mp4Box>}
 * @throws {Error} When a box is truncated, overruns the buffer or declares an impossible size.
 */
export function parseTopLevelBoxes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    const remaining = bytes.byteLength - offset;
    if (remaining < BOX_HEADER_BYTES) {
      throw new Error(`Truncated box header at offset ${offset}: ${remaining} byte(s) left`);
    }
    const declaredSize = view.getUint32(offset);
    let type = '';
    for (let i = 0; i < BOX_TYPE_LENGTH; i += 1) {
      type += String.fromCharCode(bytes[offset + BOX_TYPE_OFFSET + i]);
    }
    let headerSize = BOX_HEADER_BYTES;
    let size = declaredSize;
    if (declaredSize === BOX_SIZE_LARGE_MARKER) {
      if (remaining < BOX_LARGE_HEADER_BYTES) {
        throw new Error(`Truncated 64-bit box header at offset ${offset}: ${remaining} byte(s) left`);
      }
      const largeSize = view.getBigUint64(offset + BOX_LARGE_SIZE_OFFSET);
      if (largeSize > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`Box "${type}" at offset ${offset} declares an unsupported 64-bit size`);
      }
      headerSize = BOX_LARGE_HEADER_BYTES;
      size = Number(largeSize);
    } else if (declaredSize === BOX_SIZE_TO_END_MARKER) {
      size = remaining;
    }
    if (size < headerSize) {
      throw new Error(`Box "${type}" at offset ${offset} has invalid size ${size} (minimum ${headerSize})`);
    }
    if (offset + size > bytes.byteLength) {
      throw new Error(
        `Box "${type}" at offset ${offset} overruns the buffer: size ${size}, ${remaining} byte(s) available`
      );
    }
    boxes.push({ type, offset, size, headerSize });
    offset += size;
  }
  return boxes;
}

/**
 * Returns the payload of a box (the bytes after its header) as a view on the source buffer.
 * @param {Uint8Array} bytes Buffer the box was parsed from.
 * @param {Mp4Box} box
 * @returns {Uint8Array}
 */
export function boxPayload(bytes, box) {
  return bytes.subarray(box.offset + box.headerSize, box.offset + box.size);
}
