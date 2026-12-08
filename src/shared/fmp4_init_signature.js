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
 * Compatibility signature of a fragmented MP4 init segment.
 *
 * Two init segments are interchangeable for one output file when every track has the same handler
 * type, the same media timescale and byte-identical sample descriptions (stsd). The signature is built
 * from exactly those three things per trak, never from URLs. Parsing is pure, bounded and strict: a
 * box whose size is zero, smaller than its header, or larger than its parent makes the whole input
 * "unknown" (null), so a hostile or truncated buffer cannot loop or read out of range. The shared
 * walker in fmp4_muxer.js only understands 32-bit sizes, so this module keeps its own small walker.
 */

const BOX_HEADER_SIZE = 8;
const LARGE_BOX_HEADER_SIZE = 16;
const LARGE_SIZE_MARKER = 1;
const LARGE_SIZE_OFFSET = 8;
const UINT32_RANGE = 0x100000000;
const MAX_SAFE_HIGH_WORD = 0x1fffff;
const FULL_BOX_VERSION_OFFSET = 0;
const MDHD_V0_TIMESCALE_OFFSET = 12;
const MDHD_V1_TIMESCALE_OFFSET = 20;
const MDHD_TIMESCALE_BYTES = 4;
const HDLR_HANDLER_OFFSET = 8;
const HDLR_HANDLER_BYTES = 4;
const STSD_MIN_PAYLOAD_BYTES = 8;
const VERSION_ONE = 1;
const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;
const TRAK_FIELD_SEPARATOR = ':';
const TRAK_SEPARATOR = '|';

/**
 * @param {unknown} input
 * @returns {Uint8Array | null}
 */
function toBytes(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return null;
}

/**
 * Lists the boxes of [start, end). Returns null as soon as one box is malformed.
 * A box carries its type and the byte range of its payload.
 * @param {Uint8Array} bytes
 * @param {DataView} view
 * @param {number} start
 * @param {number} end
 * @param {string} [stopAfter] When set, stops after the first box of that type.
 * @returns {Array<{ type: string, payloadStart: number, end: number }> | null}
 */
function listBoxes(bytes, view, start, end, stopAfter = '') {
  const boxes = [];
  let cursor = start;
  while (cursor < end) {
    if (cursor + BOX_HEADER_SIZE > end) {
      return null;
    }
    let size = view.getUint32(cursor, false);
    let headerSize = BOX_HEADER_SIZE;
    if (size === LARGE_SIZE_MARKER) {
      if (cursor + LARGE_BOX_HEADER_SIZE > end) {
        return null;
      }
      const high = view.getUint32(cursor + LARGE_SIZE_OFFSET, false);
      if (high > MAX_SAFE_HIGH_WORD) {
        return null;
      }
      size = (high * UINT32_RANGE) + view.getUint32(cursor + LARGE_SIZE_OFFSET + 4, false);
      headerSize = LARGE_BOX_HEADER_SIZE;
    }
    if (size < headerSize || cursor + size > end) {
      return null;
    }
    const type = String.fromCharCode(bytes[cursor + 4], bytes[cursor + 5], bytes[cursor + 6], bytes[cursor + 7]);
    boxes.push({ type, payloadStart: cursor + headerSize, end: cursor + size });
    if (type === stopAfter) {
      break;
    }
    cursor += size;
  }
  return boxes;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function toHex(bytes, start, end) {
  let out = '';
  for (let i = start; i < end; i += 1) {
    out += bytes[i].toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, '0');
  }
  return out;
}

/**
 * Builds "handler:timescale:stsdHex" for one trak, or null when a required box is missing.
 * @param {Uint8Array} bytes
 * @param {DataView} view
 * @param {{ payloadStart: number, end: number }} trak
 * @returns {string | null}
 */
function trakSignature(bytes, view, trak) {
  const trakChildren = listBoxes(bytes, view, trak.payloadStart, trak.end);
  const mdia = trakChildren && trakChildren.find((box) => box.type === 'mdia');
  if (!mdia) {
    return null;
  }
  const mdiaChildren = listBoxes(bytes, view, mdia.payloadStart, mdia.end);
  const mdhd = mdiaChildren && mdiaChildren.find((box) => box.type === 'mdhd');
  const hdlr = mdiaChildren && mdiaChildren.find((box) => box.type === 'hdlr');
  const minf = mdiaChildren && mdiaChildren.find((box) => box.type === 'minf');
  if (!mdhd || !hdlr || !minf) {
    return null;
  }

  const timescaleOffset = mdhd.payloadStart
    + (bytes[mdhd.payloadStart + FULL_BOX_VERSION_OFFSET] === VERSION_ONE ? MDHD_V1_TIMESCALE_OFFSET : MDHD_V0_TIMESCALE_OFFSET);
  if (timescaleOffset + MDHD_TIMESCALE_BYTES > mdhd.end) {
    return null;
  }
  const timescale = view.getUint32(timescaleOffset, false);

  const handlerOffset = hdlr.payloadStart + HDLR_HANDLER_OFFSET;
  if (handlerOffset + HDLR_HANDLER_BYTES > hdlr.end) {
    return null;
  }
  const handler = String.fromCharCode(
    bytes[handlerOffset],
    bytes[handlerOffset + 1],
    bytes[handlerOffset + 2],
    bytes[handlerOffset + 3]
  );

  const minfChildren = listBoxes(bytes, view, minf.payloadStart, minf.end);
  const stbl = minfChildren && minfChildren.find((box) => box.type === 'stbl');
  const stblChildren = stbl && listBoxes(bytes, view, stbl.payloadStart, stbl.end);
  const stsd = stblChildren && stblChildren.find((box) => box.type === 'stsd');
  if (!stsd || stsd.end - stsd.payloadStart < STSD_MIN_PAYLOAD_BYTES) {
    return null;
  }

  return [handler, String(timescale), toHex(bytes, stsd.payloadStart, stsd.end)].join(TRAK_FIELD_SEPARATOR);
}

/**
 * Computes the compatibility signature of an fMP4 init segment.
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {string | null} Null when the bytes are not a parseable fMP4 init (WebM included): "unknown".
 */
export function computeInitSignature(input) {
  const bytes = toBytes(input);
  if (!bytes || bytes.byteLength < BOX_HEADER_SIZE) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const topLevel = listBoxes(bytes, view, 0, bytes.byteLength, 'moov');
  const moov = topLevel && topLevel.find((box) => box.type === 'moov');
  if (!moov) {
    return null;
  }
  const moovChildren = listBoxes(bytes, view, moov.payloadStart, moov.end);
  if (!moovChildren) {
    return null;
  }
  const signatures = [];
  for (const trak of moovChildren) {
    if (trak.type !== 'trak') {
      continue;
    }
    const signature = trakSignature(bytes, view, trak);
    if (signature === null) {
      return null;
    }
    signatures.push(signature);
  }
  return signatures.length > 0 ? signatures.join(TRAK_SEPARATOR) : null;
}

/**
 * @param {Uint8Array | ArrayBuffer | null | undefined} a
 * @param {Uint8Array | ArrayBuffer | null | undefined} b
 * @returns {boolean} True when both are non-empty and byte-identical.
 */
function sameBytes(a, b) {
  const left = toBytes(a);
  const right = toBytes(b);
  if (!left || !right || left.byteLength === 0 || left.byteLength !== right.byteLength) {
    return false;
  }
  for (let i = 0; i < left.byteLength; i += 1) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Tells whether two init segments can feed one output file.
 * Known signatures must be equal. An unknown signature (null) never matches, unless the caller passes
 * both raw init byte arrays and they are identical.
 * @param {string | null} signatureA
 * @param {string | null} signatureB
 * @param {Uint8Array | ArrayBuffer | null} [bytesA] Only used for the identical-bytes fallback.
 * @param {Uint8Array | ArrayBuffer | null} [bytesB]
 * @returns {boolean}
 */
export function sameInitSignature(signatureA, signatureB, bytesA = null, bytesB = null) {
  if (typeof signatureA === 'string' && typeof signatureB === 'string') {
    return signatureA === signatureB;
  }
  if (typeof signatureA === 'string' || typeof signatureB === 'string') {
    return false;
  }
  return sameBytes(bytesA, bytesB);
}
