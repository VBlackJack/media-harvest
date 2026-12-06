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
 * Independent ZIP reader used by the end-to-end checks. It deliberately shares no
 * code with the extension so that it can validate archives the extension produced.
 */

import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 0xffff;
const EOCD_ENTRY_COUNT_OFFSET = 10;
const EOCD_CENTRAL_OFFSET_OFFSET = 16;
const CENTRAL_HEADER_BYTES = 46;
const CENTRAL_METHOD_OFFSET = 10;
const CENTRAL_CRC_OFFSET = 16;
const CENTRAL_COMPRESSED_SIZE_OFFSET = 20;
const CENTRAL_SIZE_OFFSET = 24;
const CENTRAL_NAME_LENGTH_OFFSET = 28;
const CENTRAL_EXTRA_LENGTH_OFFSET = 30;
const CENTRAL_COMMENT_LENGTH_OFFSET = 32;
const CENTRAL_LOCAL_OFFSET_OFFSET = 42;
const LOCAL_HEADER_BYTES = 30;
const LOCAL_NAME_LENGTH_OFFSET = 26;
const LOCAL_EXTRA_LENGTH_OFFSET = 28;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const CRC_TABLE_SIZE = 256;
const CRC_BITS_PER_BYTE = 8;
const CRC_POLYNOMIAL = 0xedb88320;
const CRC_INITIAL = 0xffffffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(CRC_TABLE_SIZE);
  for (let i = 0; i < CRC_TABLE_SIZE; i += 1) {
    let c = i;
    for (let k = 0; k < CRC_BITS_PER_BYTE; k += 1) {
      c = (c & 1) ? (CRC_POLYNOMIAL ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const utf8Decoder = new TextDecoder('utf-8');

/**
 * Computes the IEEE 802.3 CRC-32 of a byte buffer.
 * @param {Uint8Array} bytes
 * @returns {number} Unsigned 32-bit checksum.
 */
export function crc32(bytes) {
  let crc = CRC_INITIAL;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> CRC_BITS_PER_BYTE);
  }
  return (crc ^ CRC_INITIAL) >>> 0;
}

/**
 * Finds the End Of Central Directory record by scanning backwards from the end of the buffer.
 * @param {DataView} view
 * @returns {number} Offset of the record.
 */
function findEndOfCentralDirectory(view) {
  const lowest = Math.max(0, view.byteLength - EOCD_MIN_BYTES - EOCD_MAX_COMMENT_BYTES);
  for (let pos = view.byteLength - EOCD_MIN_BYTES; pos >= lowest; pos -= 1) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      return pos;
    }
  }
  throw new Error('ZIP end of central directory record not found');
}

/**
 * Reads the entries of a ZIP archive, decompressing each one and verifying its CRC-32.
 * Supports STORE (method 0) and DEFLATE (method 8).
 * @param {Uint8Array} bytes
 * @returns {Array<{
 *   name: string,
 *   method: number,
 *   compressedSize: number,
 *   size: number,
 *   crc32: number,
 *   data: Uint8Array,
 *   crcOk: boolean
 * }>}
 * @throws {Error} When the archive is malformed or uses an unsupported method.
 */
export function readZipEntries(bytes) {
  if (bytes.byteLength < EOCD_MIN_BYTES) {
    throw new Error('ZIP buffer is too small to contain an end of central directory record');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);
  const entryCount = view.getUint16(eocdOffset + EOCD_ENTRY_COUNT_OFFSET, true);
  let centralOffset = view.getUint32(eocdOffset + EOCD_CENTRAL_OFFSET_OFFSET, true);
  const entries = [];

  for (let index = 0; index < entryCount; index += 1) {
    if (centralOffset + CENTRAL_HEADER_BYTES > bytes.byteLength) {
      throw new Error(`ZIP central directory entry ${index} is truncated`);
    }
    if (view.getUint32(centralOffset, true) !== CENTRAL_SIGNATURE) {
      throw new Error(`ZIP central directory entry ${index} has a bad signature`);
    }
    const method = view.getUint16(centralOffset + CENTRAL_METHOD_OFFSET, true);
    const expectedCrc = view.getUint32(centralOffset + CENTRAL_CRC_OFFSET, true);
    const compressedSize = view.getUint32(centralOffset + CENTRAL_COMPRESSED_SIZE_OFFSET, true);
    const size = view.getUint32(centralOffset + CENTRAL_SIZE_OFFSET, true);
    const nameLength = view.getUint16(centralOffset + CENTRAL_NAME_LENGTH_OFFSET, true);
    const extraLength = view.getUint16(centralOffset + CENTRAL_EXTRA_LENGTH_OFFSET, true);
    const commentLength = view.getUint16(centralOffset + CENTRAL_COMMENT_LENGTH_OFFSET, true);
    const localOffset = view.getUint32(centralOffset + CENTRAL_LOCAL_OFFSET_OFFSET, true);
    const nameStart = centralOffset + CENTRAL_HEADER_BYTES;
    if (nameStart + nameLength > bytes.byteLength) {
      throw new Error(`ZIP central directory entry ${index} name is truncated`);
    }
    const name = utf8Decoder.decode(bytes.subarray(nameStart, nameStart + nameLength));

    if (localOffset + LOCAL_HEADER_BYTES > bytes.byteLength) {
      throw new Error(`ZIP local header for "${name}" is out of range`);
    }
    if (view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      throw new Error(`ZIP local header for "${name}" has a bad signature`);
    }
    const localNameLength = view.getUint16(localOffset + LOCAL_NAME_LENGTH_OFFSET, true);
    const localExtraLength = view.getUint16(localOffset + LOCAL_EXTRA_LENGTH_OFFSET, true);
    const dataStart = localOffset + LOCAL_HEADER_BYTES + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.byteLength) {
      throw new Error(`ZIP data for "${name}" overruns the buffer`);
    }
    const payload = bytes.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === METHOD_STORE) {
      data = payload.slice();
    } else if (method === METHOD_DEFLATE) {
      try {
        data = new Uint8Array(inflateRawSync(payload));
      } catch (err) {
        throw new Error(`ZIP entry "${name}" failed to inflate: ${err.message}`);
      }
    } else {
      throw new Error(`ZIP entry "${name}" uses unsupported compression method ${method}`);
    }

    entries.push({
      name,
      method,
      compressedSize,
      size,
      crc32: expectedCrc,
      data,
      crcOk: data.byteLength === size && crc32(data) === expectedCrc
    });
    centralOffset = nameStart + nameLength + extraLength + commentLength;
  }
  return entries;
}
