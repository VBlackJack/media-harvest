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
 * Minimal container readers used by the end-to-end checks to prove that an output file is
 * structurally plausible: WebM (EBML) track and cluster counts, GIF block walk and frame hashes,
 * the RIFF chunk list of a WebP file. Only Node built-ins are used; nothing here decodes media.
 */

import { createHash } from 'node:crypto';

const EBML_HEADER_ID = 0x1a45dfa3;
const EBML_SEGMENT_ID = 0x18538067;
const EBML_TRACKS_ID = 0x1654ae6b;
const EBML_TRACK_ENTRY_ID = 0xae;
const EBML_TRACK_TYPE_ID = 0x83;
const EBML_TRACK_NUMBER_ID = 0xd7;
const EBML_SIMPLE_BLOCK_ID = 0xa3;
const EBML_BLOCK_GROUP_ID = 0xa0;
const EBML_BLOCK_ID = 0xa1;
const EBML_CLUSTER_ID = 0x1f43b675;
const EBML_MAX_VINT_BYTES = 8;
const EBML_FIRST_BYTE_MASK = 0x80;
const EBML_UNKNOWN_SIZE_FLAG = -1;
const EBML_MAX_ID_LENGTH = 4;

/** Matroska TrackType value of a video track. */
export const WEBM_TRACK_TYPE_VIDEO = 1;
/** Matroska TrackType value of an audio track. */
export const WEBM_TRACK_TYPE_AUDIO = 2;

/** Signature of the GIF89a files written by the extension encoder. */
export const GIF_SIGNATURE = 'GIF89a';
const GIF_HEADER_BYTES = 6;
const GIF_LSD_BYTES = 7;
const GIF_LSD_FLAGS_OFFSET = 4;
const GIF_COLOR_TABLE_FLAG = 0x80;
const GIF_COLOR_TABLE_SIZE_MASK = 0x07;
const GIF_COLOR_ENTRY_BYTES = 3;
const GIF_BLOCK_EXTENSION = 0x21;
const GIF_BLOCK_IMAGE = 0x2c;
const GIF_BLOCK_TRAILER = 0x3b;
const GIF_IMAGE_DESCRIPTOR_BYTES = 9;
const GIF_IMAGE_FLAGS_OFFSET = 8;
const GIF_WIDTH_OFFSET = 6;
const GIF_HEIGHT_OFFSET = 8;
/** Image descriptor field offsets, counted from the byte after the 0x2C separator. */
const GIF_IMAGE_LEFT_OFFSET = 0;
const GIF_IMAGE_TOP_OFFSET = 2;
const GIF_IMAGE_WIDTH_OFFSET = 4;
const GIF_IMAGE_HEIGHT_OFFSET = 6;
const GIF_FRAME_HASH_ALGORITHM = 'sha1';

const RIFF_HEADER_BYTES = 12;
const RIFF_CHUNK_HEADER_BYTES = 8;
const RIFF_TAG_LENGTH = 4;

/**
 * Reads an EBML element id (the length marker bits are kept, as in the Matroska spec).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ id: number, length: number }|null} Null when the buffer is truncated or invalid.
 */
function readEbmlId(bytes, offset) {
  if (offset >= bytes.length) {
    return null;
  }
  const first = bytes[offset];
  let length = 1;
  let mask = EBML_FIRST_BYTE_MASK;
  while (length <= EBML_MAX_ID_LENGTH && !(first & mask)) {
    length += 1;
    mask >>= 1;
  }
  if (length > EBML_MAX_ID_LENGTH || offset + length > bytes.length) {
    return null;
  }
  let id = 0;
  for (let i = 0; i < length; i += 1) {
    id = id * 256 + bytes[offset + i];
  }
  return { id, length };
}

/**
 * Reads an EBML data size. An all-ones size is reported as EBML_UNKNOWN_SIZE_FLAG.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ size: number, length: number }|null}
 */
function readEbmlSize(bytes, offset) {
  if (offset >= bytes.length) {
    return null;
  }
  const first = bytes[offset];
  let length = 1;
  let mask = EBML_FIRST_BYTE_MASK;
  while (length <= EBML_MAX_VINT_BYTES && !(first & mask)) {
    length += 1;
    mask >>= 1;
  }
  if (length > EBML_MAX_VINT_BYTES || offset + length > bytes.length) {
    return null;
  }
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + bytes[offset + i];
    allOnes = allOnes && bytes[offset + i] === 0xff;
  }
  return { size: allOnes ? EBML_UNKNOWN_SIZE_FLAG : value, length };
}

/**
 * Checks that a buffer starts with the EBML magic number (WebM and Matroska files).
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function hasEbmlHeader(bytes) {
  const parsed = readEbmlId(bytes, 0);
  return Boolean(parsed) && parsed.id === EBML_HEADER_ID;
}

/**
 * Walks a WebM file and reports its tracks, clusters and the blocks of each track. Segment,
 * Tracks, Cluster and BlockGroup are descended into. An unknown-size Segment or Cluster (as
 * written by MediaRecorder) is read as if its children were siblings.
 * @param {Uint8Array} bytes
 * @returns {{ trackTypes: Array<number>, clusterCount: number, tracks: Array<{ number: number, type: number, blockCount: number }> }}
 *   `tracks` follows the TrackEntry order; `blockCount` counts the SimpleBlock and Block
 *   elements whose track number matches the entry.
 * @throws {Error} When the buffer is not an EBML file.
 */
export function describeWebm(bytes) {
  if (!hasEbmlHeader(bytes)) {
    throw new Error('missing EBML header');
  }
  const entries = [];
  const blockCounts = new Map();
  let clusterCount = 0;

  const countBlock = (start, end) => {
    const trackNumber = readEbmlSize(bytes, start);
    if (trackNumber && start + trackNumber.length <= end) {
      blockCounts.set(trackNumber.size, (blockCounts.get(trackNumber.size) || 0) + 1);
    }
  };

  const walk = (start, end) => {
    let offset = start;
    while (offset < end) {
      const idInfo = readEbmlId(bytes, offset);
      if (!idInfo) {
        return;
      }
      const sizeInfo = readEbmlSize(bytes, offset + idInfo.length);
      if (!sizeInfo) {
        return;
      }
      const dataStart = offset + idInfo.length + sizeInfo.length;
      const known = sizeInfo.size !== EBML_UNKNOWN_SIZE_FLAG;
      const dataEnd = known ? Math.min(end, dataStart + sizeInfo.size) : end;
      if (idInfo.id === EBML_CLUSTER_ID) {
        clusterCount += 1;
        if (known) {
          walk(dataStart, dataEnd);
          offset = dataEnd;
        } else {
          offset = dataStart;
        }
      } else if (idInfo.id === EBML_SEGMENT_ID || idInfo.id === EBML_TRACKS_ID || idInfo.id === EBML_BLOCK_GROUP_ID) {
        walk(dataStart, dataEnd);
        offset = dataEnd;
      } else if (idInfo.id === EBML_TRACK_ENTRY_ID) {
        entries.push(readTrackEntry(bytes, dataStart, dataEnd));
        offset = dataEnd;
      } else if (idInfo.id === EBML_SIMPLE_BLOCK_ID || idInfo.id === EBML_BLOCK_ID) {
        countBlock(dataStart, dataEnd);
        offset = dataEnd;
      } else if (!known) {
        return;
      } else {
        offset = dataEnd;
      }
    }
  };
  walk(0, bytes.length);
  const tracks = entries.map((entry) => ({ ...entry, blockCount: blockCounts.get(entry.number) || 0 }));
  return { trackTypes: tracks.map((track) => track.type), clusterCount, tracks };
}

/**
 * Reads an unsigned big-endian integer element payload.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} size
 * @returns {number}
 */
function readUint(bytes, start, size) {
  let value = 0;
  for (let i = 0; i < size; i += 1) {
    value = value * 256 + bytes[start + i];
  }
  return value;
}

/**
 * Reads the TrackNumber and TrackType children of a TrackEntry.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {{ number: number, type: number }} Each field is 0 when the entry carries none.
 */
function readTrackEntry(bytes, start, end) {
  const entry = { number: 0, type: 0 };
  let offset = start;
  while (offset < end) {
    const idInfo = readEbmlId(bytes, offset);
    const sizeInfo = idInfo ? readEbmlSize(bytes, offset + idInfo.length) : null;
    if (!idInfo || !sizeInfo || sizeInfo.size === EBML_UNKNOWN_SIZE_FLAG) {
      return entry;
    }
    const dataStart = offset + idInfo.length + sizeInfo.length;
    if (idInfo.id === EBML_TRACK_TYPE_ID) {
      entry.type = readUint(bytes, dataStart, sizeInfo.size);
    } else if (idInfo.id === EBML_TRACK_NUMBER_ID) {
      entry.number = readUint(bytes, dataStart, sizeInfo.size);
    }
    offset = dataStart + sizeInfo.size;
  }
  return entry;
}

/**
 * Walks every block of a GIF file and counts the image frames.
 * @param {Uint8Array} bytes
 * @returns {{ signature: string, width: number, height: number, frameCount: number, terminated: boolean }}
 * @throws {Error} When the block structure is invalid.
 */
export function describeGif(bytes) {
  return walkGif(bytes, () => {});
}

/**
 * Lists the image frames of a GIF file. The hash covers the bytes of the image itself: its
 * descriptor (position and size included), its local color table when present and its LZW data
 * sub-blocks; the Graphic Control Extension (delay, disposal) is left out.
 *
 * The extension GIF encoder (encodeGif in src/shared/animated_encoders.js) writes every frame as
 * a full-canvas image at (0, 0) with the logical screen size and the global palette, never a
 * sub-rectangle or a frame delta: two frames whose palette indices differ therefore always have
 * different hashes, and equal hashes mean equal pictures. Source pixels that quantize to the same
 * palette entries do produce equal frames.
 * @param {Uint8Array} bytes
 * @returns {Array<{ left: number, top: number, width: number, height: number, hash: string }>}
 * @throws {Error} When the block structure is invalid.
 */
export function describeGifFrames(bytes) {
  const frames = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  walkGif(bytes, (descriptorStart, end) => {
    frames.push({
      left: view.getUint16(descriptorStart + GIF_IMAGE_LEFT_OFFSET, true),
      top: view.getUint16(descriptorStart + GIF_IMAGE_TOP_OFFSET, true),
      width: view.getUint16(descriptorStart + GIF_IMAGE_WIDTH_OFFSET, true),
      height: view.getUint16(descriptorStart + GIF_IMAGE_HEIGHT_OFFSET, true),
      hash: createHash(GIF_FRAME_HASH_ALGORITHM).update(bytes.subarray(descriptorStart, end)).digest('hex')
    });
  });
  return frames;
}

/**
 * Counts the GIF image frames whose bytes differ from every other frame (see describeGifFrames).
 * @param {Uint8Array} bytes
 * @returns {number}
 * @throws {Error} When the block structure is invalid.
 */
export function countDistinctGifFrames(bytes) {
  return new Set(describeGifFrames(bytes).map((frame) => frame.hash)).size;
}

/**
 * Walks every block of a GIF file.
 * @param {Uint8Array} bytes
 * @param {(descriptorStart: number, end: number) => void} onImage Called for each image with the
 *   offset of its descriptor (just after the 0x2C separator) and the offset just past its data
 *   sub-block terminator (clamped to the buffer length).
 * @returns {{ signature: string, width: number, height: number, frameCount: number, terminated: boolean }}
 * @throws {Error} When the block structure is invalid.
 */
function walkGif(bytes, onImage) {
  const signature = String.fromCharCode(...bytes.subarray(0, GIF_HEADER_BYTES));
  if (signature !== GIF_SIGNATURE) {
    throw new Error(`bad GIF signature "${signature}"`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint16(GIF_HEADER_BYTES, true);
  const height = view.getUint16(GIF_HEADER_BYTES + 2, true);
  const lsdFlags = bytes[GIF_HEADER_BYTES + GIF_LSD_FLAGS_OFFSET];
  let offset = GIF_HEADER_BYTES + GIF_LSD_BYTES;
  if (lsdFlags & GIF_COLOR_TABLE_FLAG) {
    offset += GIF_COLOR_ENTRY_BYTES * (2 ** ((lsdFlags & GIF_COLOR_TABLE_SIZE_MASK) + 1));
  }
  const skipSubBlocks = () => {
    while (offset < bytes.length && bytes[offset] !== 0) {
      offset += bytes[offset] + 1;
    }
    offset += 1;
  };
  let frameCount = 0;
  let terminated = false;
  while (offset < bytes.length) {
    const block = bytes[offset];
    offset += 1;
    if (block === GIF_BLOCK_TRAILER) {
      terminated = true;
      break;
    }
    if (block === GIF_BLOCK_EXTENSION) {
      offset += 1;
      skipSubBlocks();
    } else if (block === GIF_BLOCK_IMAGE) {
      frameCount += 1;
      const descriptorStart = offset;
      const imageFlags = bytes[offset + GIF_IMAGE_FLAGS_OFFSET];
      offset += GIF_IMAGE_DESCRIPTOR_BYTES;
      if (imageFlags & GIF_COLOR_TABLE_FLAG) {
        offset += GIF_COLOR_ENTRY_BYTES * (2 ** ((imageFlags & GIF_COLOR_TABLE_SIZE_MASK) + 1));
      }
      offset += 1;
      skipSubBlocks();
      onImage(descriptorStart, Math.min(offset, bytes.length));
    } else {
      throw new Error(`unknown GIF block 0x${block.toString(16)} at offset ${offset - 1}`);
    }
  }
  return { signature, width, height, frameCount, terminated };
}

/**
 * Checks that a buffer is a complete animated GIF: GIF89a signature, trailer block, a
 * non-zero logical screen size and at least a minimum number of image frames.
 * @param {Uint8Array} bytes
 * @param {number} minFrames
 * @param {string} label Prefix of the error messages.
 * @returns {{ signature: string, width: number, height: number, frameCount: number, terminated: boolean }}
 * @throws {Error} When any of the checks fails.
 */
export function checkAnimatedGif(bytes, minFrames, label) {
  if (!bytes || bytes.length < GIF_HEADER_BYTES + GIF_LSD_BYTES) {
    throw new Error(`${label}: ${bytes ? bytes.length : 0} B is too short for a GIF`);
  }
  const gif = describeGif(bytes);
  if (!gif.terminated) {
    throw new Error(`${label}: GIF has no trailer block`);
  }
  if (!(gif.width > 0 && gif.height > 0)) {
    throw new Error(`${label}: GIF logical screen is ${gif.width}x${gif.height}`);
  }
  if (gif.frameCount < minFrames) {
    throw new Error(`${label}: GIF has ${gif.frameCount} frame(s), expected at least ${minFrames}`);
  }
  return gif;
}

/**
 * Lists the chunks of a RIFF/WEBP file.
 * @param {Uint8Array} bytes
 * @returns {{ chunkTypes: Array<string>, declaredSize: number }}
 * @throws {Error} When the RIFF header is not a WebP one or a chunk overruns the buffer.
 */
export function describeWebp(bytes) {
  const tag = (offset) => String.fromCharCode(...bytes.subarray(offset, offset + RIFF_TAG_LENGTH));
  if (bytes.length < RIFF_HEADER_BYTES || tag(0) !== 'RIFF' || tag(RIFF_TAG_LENGTH + RIFF_TAG_LENGTH) !== 'WEBP') {
    throw new Error('missing RIFF....WEBP header');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declaredSize = view.getUint32(RIFF_TAG_LENGTH, true);
  const chunkTypes = [];
  let offset = RIFF_HEADER_BYTES;
  while (offset + RIFF_CHUNK_HEADER_BYTES <= bytes.length) {
    const chunkSize = view.getUint32(offset + RIFF_TAG_LENGTH, true);
    chunkTypes.push(tag(offset));
    const padded = chunkSize + (chunkSize % 2);
    if (offset + RIFF_CHUNK_HEADER_BYTES + padded > bytes.length) {
      throw new Error(`RIFF chunk "${tag(offset)}" overruns the file`);
    }
    offset += RIFF_CHUNK_HEADER_BYTES + padded;
  }
  return { chunkTypes, declaredSize };
}
