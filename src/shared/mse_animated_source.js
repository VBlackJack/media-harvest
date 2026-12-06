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
 * Turns the raw video bytes of an MSE capture (fragmented MP4 or WebM) into a small, self-contained
 * file that a <video> element can decode for an animated export: keeps only the media around the
 * requested window, rebases the timeline to zero and strips the durations and indexes the capture
 * no longer matches.
 */

import { LIMITS } from '../config/constants.js';
import {
  buildIsoBox,
  parseIsoBoxes,
  readHandlerTypeFromTrak,
  readTrackIdFromTrak
} from './fmp4_muxer.js';
import {
  buildEbmlElement,
  encodeEbmlId,
  encodeUintPayload,
  encodeVintValue,
  readUintPayload,
  readVintValue
} from './webm_muxer.js';

const ERROR_SOURCE_UNAVAILABLE = 'ANIMATED_SOURCE_UNAVAILABLE';
const ERROR_DRM_PROTECTED = 'DRM_PROTECTED';
const PUBLIC_ERRORS = new Set([ERROR_SOURCE_UNAVAILABLE, ERROR_DRM_PROTECTED]);

const MIME_MP4 = 'video/mp4';
const MIME_WEBM = 'video/webm';
const CONTAINER_FMP4 = 'fmp4';
const CONTAINER_WEBM = 'webm';

/** Codec identifiers (RFC 6381 style prefixes) that denote a video stream in a codecs parameter. */
const VIDEO_CODEC_PREFIXES = Object.freeze([
  'avc1', 'avc3', 'hev1', 'hvc1', 'vp8', 'vp08', 'vp9', 'vp09', 'av01', 'theora'
]);
const VIDEO_MIME_PREFIX = 'video/';
const CODECS_PARAM_PATTERN = /(?:^|;)\s*codecs\s*=\s*(?:"([^"]*)"|([^;]*))/i;

/* ---------------------------------------------------------------- ISO BMFF layout */

const BOX_HEADER_SIZE = 8;
const FULL_BOX_VERSION_OFFSET = 8;
const FULL_BOX_FLAGS_OFFSET = 9;
const FULL_BOX_FLAGS_BYTES = 3;
const FULL_BOX_VERSION_64 = 1;
const UINT32_BYTES = 4;
const UINT64_BYTES = 8;
const UINT32_RANGE = 0x100000000;
const BYTE_SHIFT = 8;
const BYTE_MASK = 0xff;

const MVHD_MDHD_V0_TIMESCALE_OFFSET = 20;
const MVHD_MDHD_V1_TIMESCALE_OFFSET = 28;
const MVHD_MDHD_V0_DURATION_OFFSET = 24;
const MVHD_MDHD_V1_DURATION_OFFSET = 32;
const TKHD_V0_DURATION_OFFSET = 28;
const TKHD_V1_DURATION_OFFSET = 36;

const TREX_TRACK_ID_OFFSET = 12;
const TREX_DEFAULT_DURATION_OFFSET = 20;
const TREX_DEFAULT_FLAGS_OFFSET = 28;

const TFHD_TRACK_ID_OFFSET = 12;
const TFHD_OPTIONAL_FIELDS_OFFSET = 16;
const TFHD_BASE_DATA_OFFSET_FLAG = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_INDEX_FLAG = 0x000002;
const TFHD_DEFAULT_DURATION_FLAG = 0x000008;
const TFHD_DEFAULT_SIZE_FLAG = 0x000010;
const TFHD_DEFAULT_FLAGS_FLAG = 0x000020;

const TFDT_VALUE_OFFSET = 12;

const TRUN_SAMPLE_COUNT_OFFSET = 12;
const TRUN_OPTIONAL_FIELDS_OFFSET = 16;
const TRUN_DATA_OFFSET_FLAG = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS_FLAG = 0x000004;
const TRUN_SAMPLE_DURATION_FLAG = 0x000100;
const TRUN_SAMPLE_SIZE_FLAG = 0x000200;
const TRUN_SAMPLE_FLAGS_FLAG = 0x000400;
const TRUN_SAMPLE_CTO_FLAG = 0x000800;

const SAMPLE_NON_SYNC_FLAG = 0x00010000;

/** stsd: box header, version/flags, entry_count. */
const STSD_ENTRIES_OFFSET = 16;
/** VisualSampleEntry: box header + 78 bytes of fixed fields before its child boxes. */
const VISUAL_SAMPLE_ENTRY_CHILDREN_OFFSET = 86;
const PROTECTION_CONTAINER_TYPES = new Set(['trak', 'mdia', 'minf', 'stbl']);

/* ---------------------------------------------------------------- Matroska layout */

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CONTENT_ENCODINGS = 0x6d80;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_CLUSTER_POSITION = 0xa7;
const ID_CLUSTER_PREV_SIZE = 0xab;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_REFERENCE_BLOCK = 0xfb;
const ID_CUES = 0x1c53bb6b;
const ID_TAGS = 0x1254c367;
const ID_CHAPTERS = 0x1043a770;
const ID_ATTACHMENTS = 0x1941a469;

/** IDs that can only start a Segment-level (or file-level) element: they end an unknown-size Cluster. */
const SEGMENT_LEVEL_IDS = new Set([
  ID_CLUSTER, ID_CUES, ID_TAGS, ID_CHAPTERS, ID_ATTACHMENTS, ID_SEEK_HEAD, ID_INFO, ID_TRACKS, ID_EBML, ID_SEGMENT
]);
/** Cluster children that describe the original file layout and become wrong once clusters move. */
const CLUSTER_LAYOUT_IDS = new Set([ID_CLUSTER_TIMESTAMP, ID_CLUSTER_POSITION, ID_CLUSTER_PREV_SIZE]);

const EBML_MAX_ID_LENGTH = 4;
const EBML_ID_FIRST_MARKER = 0x80;
const TRACK_TYPE_VIDEO = 1;
const SIMPLE_BLOCK_KEYFRAME_FLAG = 0x80;
const BLOCK_TIMECODE_BYTES = 2;
const BLOCK_FLAGS_BYTES = 1;
const FLOAT64_BYTES = 8;
const DEFAULT_TIMESTAMP_SCALE_NS = 1000000;
const NANOSECONDS_PER_SECOND = 1e9;
const MEDIAN_DIVISOR = 2;

/* ---------------------------------------------------------------- shared helpers */

/**
 * Builds one of the two public errors.
 * @param {string} code
 * @returns {Error}
 */
function codeError(code) {
  return new Error(code);
}

/**
 * Wraps a byte range in a DataView.
 * @param {Uint8Array} bytes
 * @returns {DataView}
 */
function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Reads a big-endian uint32, throwing a RangeError when out of bounds.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
function readU32(bytes, offset) {
  return viewOf(bytes).getUint32(offset, false);
}

/**
 * Reads a big-endian uint64 as a Number (exact up to 2^53).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {number}
 */
function readU64(bytes, offset) {
  const view = viewOf(bytes);
  return (view.getUint32(offset, false) * UINT32_RANGE) + view.getUint32(offset + UINT32_BYTES, false);
}

/**
 * Reads the 24-bit flags field of a full box.
 * @param {Uint8Array} boxData
 * @returns {number}
 */
function readFullBoxFlags(boxData) {
  if (boxData.byteLength < FULL_BOX_FLAGS_OFFSET + FULL_BOX_FLAGS_BYTES) {
    throw new RangeError('FULL_BOX_TOO_SHORT');
  }
  let flags = 0;
  for (let i = 0; i < FULL_BOX_FLAGS_BYTES; i += 1) {
    flags = (flags << BYTE_SHIFT) | boxData[FULL_BOX_FLAGS_OFFSET + i];
  }
  return flags;
}

/**
 * Normalizes one input chunk to a Uint8Array view.
 * @param {ArrayBuffer | ArrayBufferView} chunk
 * @returns {Uint8Array}
 */
function toBytes(chunk) {
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw codeError(ERROR_SOURCE_UNAVAILABLE);
}

/**
 * Concatenates the MSE appends (which may split boxes or elements anywhere) into one buffer.
 * @param {ArrayBuffer | Uint8Array | Array<ArrayBuffer | Uint8Array>} input
 * @returns {Uint8Array}
 */
function normalizeInput(input) {
  if (!Array.isArray(input)) {
    return toBytes(input);
  }
  const parts = input.map(toBytes);
  if (parts.length === 1) {
    return parts[0];
  }
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

/**
 * Median of a list of positive numbers, or null when empty.
 * @param {Array<number>} values
 * @returns {number | null}
 */
function median(values) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / MEDIAN_DIVISOR);
  return sorted.length % MEDIAN_DIVISOR === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / MEDIAN_DIVISOR;
}

/**
 * Largest value of a non-empty list. A loop, not Math.max(...values): spreading a long list into
 * call arguments throws a RangeError past the engine argument limit.
 * @param {Array<number>} values
 * @returns {number}
 */
function maxOf(values) {
  let max = -Infinity;
  for (const value of values) {
    if (value > max) {
      max = value;
    }
  }
  return max;
}

/**
 * Byte-for-byte equality of two ranges.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {boolean}
 */
function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Positive deltas between consecutive distinct values of a sorted list.
 * @param {Array<number>} sortedValues
 * @returns {Array<number>}
 */
function positiveDeltas(sortedValues) {
  const deltas = [];
  for (let i = 1; i < sortedValues.length; i += 1) {
    const delta = sortedValues[i] - sortedValues[i - 1];
    if (delta > 0) {
      deltas.push(delta);
    }
  }
  return deltas;
}

/**
 * Sorts timeline items by their raw time and drops exact duplicates (first occurrence wins).
 * Array.prototype.sort is stable, so the first appended copy stays first among equal times.
 * @template T
 * @param {Array<T & { time: number }>} items
 * @returns {Array<T & { time: number }>}
 */
function sortAndDedupe(items) {
  const sorted = [...items].sort((a, b) => a.time - b.time);
  return sorted.filter((item, index) => index === 0 || item.time !== sorted[index - 1].time);
}

/**
 * Picks the kept range of a sorted timeline: from the last item starting at or before startSec,
 * walked back to the nearest item that starts on a sync sample (else the earliest), up to the
 * last item starting before startSec + windowSec.
 * @param {Array<{ start: number, sync: boolean }>} items relative starts, first one at 0
 * @param {number} startSec
 * @param {number} windowSec
 * @param {number} mediaEndSec end of the last item
 * @returns {{ first: number, last: number }}
 */
function selectWindow(items, startSec, windowSec, mediaEndSec) {
  if (items.length === 0 || startSec >= mediaEndSec) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  let anchor = 0;
  for (let i = 0; i < items.length && items[i].start <= startSec; i += 1) {
    anchor = i;
  }
  let first = anchor;
  while (first > 0 && !items[first].sync) {
    first -= 1;
  }
  const windowEnd = startSec + windowSec;
  let last = anchor;
  while (last + 1 < items.length && items[last + 1].start < windowEnd) {
    last += 1;
  }
  return { first, last };
}

/* ---------------------------------------------------------------- fMP4 */

/**
 * Finds the first direct child box of a given type inside a box.
 * @param {Uint8Array} boxData
 * @param {string} type
 * @returns {{ type: string, start: number, end: number, data: Uint8Array } | undefined}
 */
function findChild(boxData, type) {
  return parseIsoBoxes(boxData, BOX_HEADER_SIZE).find((box) => box.type === type);
}

/**
 * Detects a protected video track: an 'encv' sample entry or a 'sinf' box anywhere under the trak.
 * @param {Uint8Array} boxData
 * @returns {boolean}
 */
function containsProtection(boxData) {
  for (const child of parseIsoBoxes(boxData, BOX_HEADER_SIZE)) {
    if (child.type === 'sinf') {
      return true;
    }
    if (child.type === 'stsd') {
      for (const entry of parseIsoBoxes(child.data, STSD_ENTRIES_OFFSET)) {
        if (entry.type === 'encv') {
          return true;
        }
        if (parseIsoBoxes(entry.data, VISUAL_SAMPLE_ENTRY_CHILDREN_OFFSET).some((box) => box.type === 'sinf')) {
          return true;
        }
      }
    } else if (PROTECTION_CONTAINER_TYPES.has(child.type) && containsProtection(child.data)) {
      return true;
    }
  }
  return false;
}

/**
 * Reads the media timescale of a trak from mdia/mdhd.
 * @param {Uint8Array} trakData
 * @returns {number}
 */
function readTrakTimescale(trakData) {
  const mdia = findChild(trakData, 'mdia');
  const mdhd = mdia ? findChild(mdia.data, 'mdhd') : undefined;
  if (!mdhd) {
    return 0;
  }
  const offset = mdhd.data[FULL_BOX_VERSION_OFFSET] === FULL_BOX_VERSION_64
    ? MVHD_MDHD_V1_TIMESCALE_OFFSET
    : MVHD_MDHD_V0_TIMESCALE_OFFSET;
  return readU32(mdhd.data, offset);
}

/**
 * Reads the trex defaults of every track declared in moov/mvex.
 * @param {Array<{ type: string, data: Uint8Array }>} moovChildren
 * @returns {Map<number, { duration: number, flags: number }>}
 */
function readTrexDefaults(moovChildren) {
  const defaults = new Map();
  const mvex = moovChildren.find((box) => box.type === 'mvex');
  if (!mvex) {
    return defaults;
  }
  for (const trex of parseIsoBoxes(mvex.data, BOX_HEADER_SIZE)) {
    if (trex.type !== 'trex' || trex.data.byteLength < TREX_DEFAULT_FLAGS_OFFSET + UINT32_BYTES) {
      continue;
    }
    defaults.set(readU32(trex.data, TREX_TRACK_ID_OFFSET), {
      duration: readU32(trex.data, TREX_DEFAULT_DURATION_OFFSET),
      flags: readU32(trex.data, TREX_DEFAULT_FLAGS_OFFSET)
    });
  }
  return defaults;
}

/**
 * Zeroes the duration field of a full box (32-bit in version 0, 64-bit in version 1) in place.
 * @param {Uint8Array} bytes buffer holding the box
 * @param {number} boxStart offset of the box in bytes
 * @param {number} boxEnd end offset of the box in bytes
 * @param {number} v0Offset
 * @param {number} v1Offset
 */
function zeroDurationInPlace(bytes, boxStart, boxEnd, v0Offset, v1Offset) {
  const isV1 = bytes[boxStart + FULL_BOX_VERSION_OFFSET] === FULL_BOX_VERSION_64;
  const offset = boxStart + (isV1 ? v1Offset : v0Offset);
  const width = isV1 ? UINT64_BYTES : UINT32_BYTES;
  if (offset + width > boxEnd) {
    throw new RangeError('DURATION_FIELD_OUT_OF_BOX');
  }
  bytes.fill(0, offset, offset + width);
}

/**
 * Rebuilds a trak without 'edts' and with zeroed tkhd and mdhd durations.
 * @param {Uint8Array} trakData
 * @returns {Uint8Array}
 */
function rewriteTrak(trakData) {
  const clone = new Uint8Array(trakData);
  const children = parseIsoBoxes(clone, BOX_HEADER_SIZE);
  for (const child of children) {
    if (child.type === 'tkhd') {
      zeroDurationInPlace(clone, child.start, child.end, TKHD_V0_DURATION_OFFSET, TKHD_V1_DURATION_OFFSET);
    } else if (child.type === 'mdia') {
      for (const mdiaChild of parseIsoBoxes(clone, child.start + BOX_HEADER_SIZE, child.end)) {
        if (mdiaChild.type === 'mdhd') {
          zeroDurationInPlace(
            clone,
            mdiaChild.start,
            mdiaChild.end,
            MVHD_MDHD_V0_DURATION_OFFSET,
            MVHD_MDHD_V1_DURATION_OFFSET
          );
        }
      }
    }
  }
  return buildIsoBox('trak', children.filter((child) => child.type !== 'edts').map((child) => child.data));
}

/**
 * Rebuilds moov for an open-ended capture: no edit lists, no mehd, zero declared durations.
 * @param {Array<{ type: string, start: number, end: number, data: Uint8Array }>} moovChildren
 * @returns {Uint8Array}
 */
function rewriteMoov(moovChildren) {
  const parts = moovChildren.map((child) => {
    if (child.type === 'mvhd') {
      const clone = new Uint8Array(child.data);
      zeroDurationInPlace(
        clone,
        0,
        clone.byteLength,
        MVHD_MDHD_V0_DURATION_OFFSET,
        MVHD_MDHD_V1_DURATION_OFFSET
      );
      return clone;
    }
    if (child.type === 'trak') {
      return rewriteTrak(child.data);
    }
    if (child.type === 'mvex') {
      const kept = parseIsoBoxes(child.data, BOX_HEADER_SIZE).filter((box) => box.type !== 'mehd');
      return buildIsoBox('mvex', kept.map((box) => box.data));
    }
    return child.data;
  });
  return buildIsoBox('moov', parts);
}

/**
 * Reads the sample count, total duration and first-sample flags of one trun.
 * @param {Uint8Array} trunData
 * @param {number | null} defaultDuration
 * @returns {{ count: number, duration: number | null, firstFlags: number | null }}
 */
function readTrun(trunData, defaultDuration) {
  const flags = readFullBoxFlags(trunData);
  const count = readU32(trunData, TRUN_SAMPLE_COUNT_OFFSET);
  let pos = TRUN_OPTIONAL_FIELDS_OFFSET;
  if (flags & TRUN_DATA_OFFSET_FLAG) {
    pos += UINT32_BYTES;
  }
  let firstFlags = null;
  if (flags & TRUN_FIRST_SAMPLE_FLAGS_FLAG) {
    firstFlags = readU32(trunData, pos);
    pos += UINT32_BYTES;
  }
  const hasDuration = (flags & TRUN_SAMPLE_DURATION_FLAG) !== 0;
  const hasSize = (flags & TRUN_SAMPLE_SIZE_FLAG) !== 0;
  const hasFlags = (flags & TRUN_SAMPLE_FLAGS_FLAG) !== 0;
  const hasCto = (flags & TRUN_SAMPLE_CTO_FLAG) !== 0;
  const sampleBytes = UINT32_BYTES * [hasDuration, hasSize, hasFlags, hasCto].filter(Boolean).length;
  if (pos + (count * sampleBytes) > trunData.byteLength) {
    throw new RangeError('TRUN_TABLE_OUT_OF_BOX');
  }
  if (firstFlags === null && hasFlags && count > 0) {
    const flagsOffset = (hasDuration ? UINT32_BYTES : 0) + (hasSize ? UINT32_BYTES : 0);
    firstFlags = readU32(trunData, pos + flagsOffset);
  }
  let duration = null;
  if (hasDuration) {
    duration = 0;
    for (let i = 0; i < count; i += 1) {
      duration += readU32(trunData, pos + (i * sampleBytes));
    }
  } else if (defaultDuration !== null) {
    duration = defaultDuration * count;
  } else if (count === 0) {
    duration = 0;
  }
  return { count, duration, firstFlags };
}

/**
 * Parses one traf: track, decode time, data-offset mode, duration and first-sample sync state.
 * @param {Uint8Array} bytes whole capture
 * @param {{ start: number, end: number, data: Uint8Array }} traf
 * @param {number} fragmentStart
 * @param {Map<number, { duration: number, flags: number }>} trexDefaults
 * @returns {{ trackId: number, tfdt: number | null, tfdtVersion: number, tfdtOffset: number,
 *   hasBaseDataOffset: boolean, durationTicks: number | null, sync: boolean }}
 */
function parseTraf(bytes, traf, fragmentStart, trexDefaults) {
  const children = parseIsoBoxes(bytes, traf.start + BOX_HEADER_SIZE, traf.end);
  const tfhd = children.find((box) => box.type === 'tfhd');
  if (!tfhd) {
    throw new RangeError('TRAF_WITHOUT_TFHD');
  }
  const tfhdFlags = readFullBoxFlags(tfhd.data);
  const trackId = readU32(tfhd.data, TFHD_TRACK_ID_OFFSET);
  const trex = trexDefaults.get(trackId);
  let pos = TFHD_OPTIONAL_FIELDS_OFFSET;
  const hasBaseDataOffset = (tfhdFlags & TFHD_BASE_DATA_OFFSET_FLAG) !== 0;
  if (hasBaseDataOffset) {
    pos += UINT64_BYTES;
  }
  if (tfhdFlags & TFHD_SAMPLE_DESCRIPTION_INDEX_FLAG) {
    pos += UINT32_BYTES;
  }
  let defaultDuration = trex ? trex.duration : null;
  if (tfhdFlags & TFHD_DEFAULT_DURATION_FLAG) {
    defaultDuration = readU32(tfhd.data, pos);
    pos += UINT32_BYTES;
  }
  if (tfhdFlags & TFHD_DEFAULT_SIZE_FLAG) {
    pos += UINT32_BYTES;
  }
  let defaultFlags = trex ? trex.flags : null;
  if (tfhdFlags & TFHD_DEFAULT_FLAGS_FLAG) {
    defaultFlags = readU32(tfhd.data, pos);
  }

  let tfdt = null;
  let tfdtVersion = 0;
  let tfdtOffset = -1;
  const tfdtBox = children.find((box) => box.type === 'tfdt');
  if (tfdtBox) {
    tfdtVersion = tfdtBox.data[FULL_BOX_VERSION_OFFSET];
    tfdt = tfdtVersion === FULL_BOX_VERSION_64
      ? readU64(tfdtBox.data, TFDT_VALUE_OFFSET)
      : readU32(tfdtBox.data, TFDT_VALUE_OFFSET);
    tfdtOffset = tfdtBox.start + TFDT_VALUE_OFFSET - fragmentStart;
  }

  let durationTicks = 0;
  let firstSampleFlags = null;
  for (const trunBox of children) {
    if (trunBox.type !== 'trun') {
      continue;
    }
    const trun = readTrun(trunBox.data, defaultDuration);
    if (durationTicks !== null) {
      durationTicks = trun.duration === null ? null : durationTicks + trun.duration;
    }
    if (firstSampleFlags === null && trun.count > 0) {
      firstSampleFlags = trun.firstFlags !== null ? trun.firstFlags : defaultFlags;
    }
  }
  const sync = firstSampleFlags === null || (firstSampleFlags & SAMPLE_NON_SYNC_FLAG) === 0;
  return { trackId, tfdt, tfdtVersion, tfdtOffset, hasBaseDataOffset, durationTicks, sync };
}

/**
 * Copies a fragment and rewrites every traf tfdt relative to its track base.
 * @param {Uint8Array} bytes
 * @param {{ start: number, end: number, trafs: Array<object> }} fragment
 * @param {Map<number, number>} baseByTrack
 * @returns {Uint8Array}
 */
function rebaseFragment(bytes, fragment, baseByTrack) {
  const out = bytes.slice(fragment.start, fragment.end);
  const view = viewOf(out);
  for (const traf of fragment.trafs) {
    const base = baseByTrack.has(traf.trackId) ? baseByTrack.get(traf.trackId) : traf.tfdt;
    const value = Math.max(0, traf.tfdt - base);
    if (traf.tfdtVersion === FULL_BOX_VERSION_64) {
      view.setUint32(traf.tfdtOffset, Math.floor(value / UINT32_RANGE), false);
      view.setUint32(traf.tfdtOffset + UINT32_BYTES, value % UINT32_RANGE, false);
    } else {
      view.setUint32(traf.tfdtOffset, value, false);
    }
  }
  return out;
}

/**
 * Builds the animated source from a fragmented MP4 capture.
 * @param {Uint8Array} bytes
 * @param {number} startSec
 * @param {number} windowSec
 * @returns {{ parts: Uint8Array[], startOffsetSec: number, spanSec: number }}
 */
function buildFromFmp4(bytes, startSec, windowSec) {
  const top = parseIsoBoxes(bytes);
  const moovIndex = top.findIndex((box) => box.type === 'moov');
  if (moovIndex < 0) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  const ftyp = top.slice(0, moovIndex).find((box) => box.type === 'ftyp');
  const moovChildren = parseIsoBoxes(bytes, top[moovIndex].start + BOX_HEADER_SIZE, top[moovIndex].end);
  const videoTrak = moovChildren.find((box) => box.type === 'trak' && readHandlerTypeFromTrak(box.data) === 'vide');
  if (!videoTrak) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  if (containsProtection(videoTrak.data)) {
    throw codeError(ERROR_DRM_PROTECTED);
  }
  const videoTrackId = readTrackIdFromTrak(videoTrak.data);
  const timescale = readTrakTimescale(videoTrak.data);
  if (!(timescale > 0)) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  const trexDefaults = readTrexDefaults(moovChildren);
  const firstMoov = top[moovIndex].data;

  // Players re-append the same init segment on a seek or a track switch: a later ftyp and a later
  // moov identical to the first one are skipped. A different moov is a real ABR switch, whose
  // fragments no longer match the kept init, so it ends the kept media.
  const fragments = [];
  for (let i = moovIndex + 1; i < top.length; i += 1) {
    const box = top[i];
    if (box.type === 'ftyp') {
      continue;
    }
    if (box.type === 'moov') {
      if (bytesEqual(box.data, firstMoov)) {
        continue;
      }
      break;
    }
    if (box.type !== 'moof' || i + 1 >= top.length || top[i + 1].type !== 'mdat') {
      continue;
    }
    const trafs = parseIsoBoxes(bytes, box.start + BOX_HEADER_SIZE, box.end)
      .filter((child) => child.type === 'traf')
      .map((traf) => parseTraf(bytes, traf, box.start, trexDefaults));
    const fragment = { start: box.start, end: top[i + 1].end, trafs };
    fragment.video = trafs.find((traf) => traf.trackId === videoTrackId) || null;
    fragments.push(fragment);
    i += 1;
  }
  const videoFragments = fragments.filter((fragment) => fragment.video);
  if (videoFragments.length === 0) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  // base_data_offset is an absolute offset into the original file: the rebuilt output moves every
  // fragment (new moov size, dropped boxes), so its trun data offsets would point at wrong bytes.
  if (fragments.some((fragment) => fragment.trafs.some((traf) => traf.hasBaseDataOffset))) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  const initParts = ftyp ? [ftyp.data.slice(), rewriteMoov(moovChildren)] : [rewriteMoov(moovChildren)];

  const canRebase = fragments.every((fragment) => fragment.trafs.every((traf) => traf.tfdt !== null));
  if (!canRebase) {
    return buildFmp4Untrimmed(bytes, initParts, fragments, videoFragments, timescale, startSec, windowSec);
  }

  const items = sortAndDedupe(videoFragments.map((fragment) => ({
    fragment,
    time: fragment.video.tfdt,
    sync: fragment.video.sync,
    durationSec: fragment.video.durationTicks === null ? null : fragment.video.durationTicks / timescale
  })));
  const minTime = items[0].time;
  for (const item of items) {
    item.start = (item.time - minTime) / timescale;
  }
  const typicalStep = median(positiveDeltas(items.map((item) => item.start)));
  const endOf = (index) => {
    const item = items[index];
    if (item.durationSec !== null && item.durationSec > 0) {
      return item.start + item.durationSec;
    }
    if (index + 1 < items.length) {
      return items[index + 1].start;
    }
    if (typicalStep !== null) {
      return item.start + typicalStep;
    }
    if (Number.isFinite(windowSec)) {
      return item.start + windowSec;
    }
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  };

  const { first, last } = selectWindow(items, startSec, windowSec, endOf(items.length - 1));
  const kept = items.slice(first, last + 1);
  const baseByTrack = new Map();
  for (const item of kept) {
    for (const traf of item.fragment.trafs) {
      if (!baseByTrack.has(traf.trackId)) {
        baseByTrack.set(traf.trackId, traf.tfdt);
      }
    }
  }
  const spanSec = endOf(last) - items[first].start;
  if (!(Number.isFinite(spanSec) && spanSec > 0)) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  return {
    parts: [...initParts, ...kept.map((item) => rebaseFragment(bytes, item.fragment, baseByTrack))],
    startOffsetSec: Math.max(0, startSec - items[first].start),
    spanSec
  };
}

/**
 * Keeps every fragment as-is when the timeline cannot be rebased (a traf without tfdt). The
 * fragments are copied so the output holds no view into the capture buffer.
 * @param {Uint8Array} bytes
 * @param {Uint8Array[]} initParts
 * @param {Array<object>} fragments
 * @param {Array<object>} videoFragments
 * @param {number} timescale
 * @param {number} startSec
 * @param {number} windowSec
 * @returns {{ parts: Uint8Array[], startOffsetSec: number, spanSec: number }}
 */
function buildFmp4Untrimmed(bytes, initParts, fragments, videoFragments, timescale, startSec, windowSec) {
  const durationsKnown = videoFragments.every((fragment) => fragment.video.durationTicks !== null);
  const totalSec = durationsKnown
    ? videoFragments.reduce((sum, fragment) => sum + fragment.video.durationTicks, 0) / timescale
    : 0;
  let spanSec = totalSec;
  if (totalSec > 0) {
    if (startSec >= totalSec) {
      throw codeError(ERROR_SOURCE_UNAVAILABLE);
    }
  } else if (Number.isFinite(windowSec)) {
    spanSec = windowSec;
  } else {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  return {
    parts: [...initParts, ...fragments.map((fragment) => bytes.slice(fragment.start, fragment.end))],
    startOffsetSec: startSec,
    spanSec
  };
}

/* ---------------------------------------------------------------- WebM */

/**
 * Reads an EBML element header (ID with its marker bits, then the VINT data size).
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @param {number} limit
 * @returns {{ id: number, start: number, dataStart: number, size: number, unknown: boolean } | null}
 */
function readElementHeader(bytes, offset, limit) {
  if (offset >= limit) {
    return null;
  }
  const firstByte = bytes[offset];
  let idLength = 1;
  let marker = EBML_ID_FIRST_MARKER;
  while (idLength <= EBML_MAX_ID_LENGTH && (firstByte & marker) === 0) {
    idLength += 1;
    marker >>= 1;
  }
  if (idLength > EBML_MAX_ID_LENGTH || offset + idLength > limit) {
    return null;
  }
  let id = 0;
  for (let i = 0; i < idLength; i += 1) {
    id = (id * (BYTE_MASK + 1)) + bytes[offset + i];
  }
  const sizeInfo = readVintValue(bytes, offset + idLength, limit);
  if (!sizeInfo) {
    return null;
  }
  return {
    id,
    start: offset,
    dataStart: offset + idLength + sizeInfo.length,
    size: sizeInfo.unknown ? -1 : sizeInfo.value,
    unknown: sizeInfo.unknown
  };
}

/**
 * Lists the complete, known-size children of [start, end); stops at the first unreadable,
 * unknown-size or truncated child.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {Array<{ id: number, start: number, dataStart: number, end: number }>}
 */
function listChildren(bytes, start, end) {
  const children = [];
  let cursor = start;
  while (cursor < end) {
    const header = readElementHeader(bytes, cursor, end);
    if (!header || header.unknown || header.dataStart + header.size > end) {
      break;
    }
    const childEnd = header.dataStart + header.size;
    children.push({ id: header.id, start: header.start, dataStart: header.dataStart, end: childEnd });
    cursor = childEnd;
  }
  return children;
}

/**
 * Scans a Cluster whose size may be unknown or larger than the buffer. An unknown-size Cluster ends
 * at the next Segment-level ID; a truncated one keeps only its complete children.
 * @param {Uint8Array} bytes
 * @param {{ dataStart: number, size: number, unknown: boolean }} header
 * @param {number} limit end of the enclosing Segment
 * @returns {{ end: number, children: Array<{ id: number, start: number, dataStart: number, end: number }> }}
 */
function scanCluster(bytes, header, limit) {
  const declaredEnd = header.unknown ? limit : Math.min(limit, header.dataStart + header.size);
  const children = [];
  let cursor = header.dataStart;
  while (cursor < declaredEnd) {
    const child = readElementHeader(bytes, cursor, declaredEnd);
    if (!child) {
      break;
    }
    if (header.unknown && SEGMENT_LEVEL_IDS.has(child.id)) {
      return { end: cursor, children };
    }
    if (child.unknown || child.dataStart + child.size > declaredEnd) {
      break;
    }
    const childEnd = child.dataStart + child.size;
    children.push({ id: child.id, start: child.start, dataStart: child.dataStart, end: childEnd });
    cursor = childEnd;
  }
  return { end: header.unknown && cursor < declaredEnd ? cursor : declaredEnd, children };
}

/**
 * Reads the track number, relative timecode and flags at the start of a (Simple)Block payload.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {{ track: number, relative: number, flags: number } | null}
 */
function readBlockHeader(bytes, start, end) {
  const track = readVintValue(bytes, start, end);
  if (!track || track.unknown) {
    return null;
  }
  const timecodeOffset = start + track.length;
  if (timecodeOffset + BLOCK_TIMECODE_BYTES + BLOCK_FLAGS_BYTES > end) {
    return null;
  }
  return {
    track: track.value,
    relative: viewOf(bytes).getInt16(timecodeOffset, false),
    flags: bytes[timecodeOffset + BLOCK_TIMECODE_BYTES]
  };
}

/**
 * Summarizes a Cluster: raw Timestamp, video block times and whether it starts on a keyframe.
 * @param {Uint8Array} bytes
 * @param {Array<{ id: number, dataStart: number, end: number }>} children
 * @param {number} videoTrack
 * @returns {{ timestamp: number, videoRelatives: number[], sync: boolean }}
 */
function summarizeCluster(bytes, children, videoTrack) {
  let timestamp = null;
  let sync = null;
  const videoRelatives = [];
  for (const child of children) {
    if (child.id === ID_CLUSTER_TIMESTAMP) {
      timestamp = readUintPayload(bytes, child.dataStart, child.end);
    } else if (child.id === ID_SIMPLE_BLOCK) {
      const block = readBlockHeader(bytes, child.dataStart, child.end);
      if (block && block.track === videoTrack) {
        videoRelatives.push(block.relative);
        if (sync === null) {
          sync = (block.flags & SIMPLE_BLOCK_KEYFRAME_FLAG) !== 0;
        }
      }
    } else if (child.id === ID_BLOCK_GROUP) {
      const groupChildren = listChildren(bytes, child.dataStart, child.end);
      const blockEl = groupChildren.find((el) => el.id === ID_BLOCK);
      const block = blockEl ? readBlockHeader(bytes, blockEl.dataStart, blockEl.end) : null;
      if (block && block.track === videoTrack) {
        videoRelatives.push(block.relative);
        if (sync === null) {
          sync = !groupChildren.some((el) => el.id === ID_REFERENCE_BLOCK);
        }
      }
    }
  }
  if (timestamp === null) {
    throw new RangeError('CLUSTER_WITHOUT_TIMESTAMP');
  }
  return { timestamp, videoRelatives, sync: sync === true };
}

/**
 * Finds the video TrackEntry in Tracks and rejects protected ones.
 * @param {Uint8Array} bytes
 * @param {{ dataStart: number, end: number }} tracks
 * @returns {number} the video TrackNumber
 */
function findVideoTrackNumber(bytes, tracks) {
  for (const entry of listChildren(bytes, tracks.dataStart, tracks.end)) {
    if (entry.id !== ID_TRACK_ENTRY) {
      continue;
    }
    const fields = listChildren(bytes, entry.dataStart, entry.end);
    const typeEl = fields.find((el) => el.id === ID_TRACK_TYPE);
    if (!typeEl || readUintPayload(bytes, typeEl.dataStart, typeEl.end) !== TRACK_TYPE_VIDEO) {
      continue;
    }
    if (fields.some((el) => el.id === ID_CONTENT_ENCODINGS)) {
      throw codeError(ERROR_DRM_PROTECTED);
    }
    const numberEl = fields.find((el) => el.id === ID_TRACK_NUMBER);
    if (!numberEl) {
      throw codeError(ERROR_SOURCE_UNAVAILABLE);
    }
    return readUintPayload(bytes, numberEl.dataStart, numberEl.end);
  }
  throw codeError(ERROR_SOURCE_UNAVAILABLE);
}

/**
 * Rebuilds Info without its stale Duration and with the kept span, in TimestampScale units.
 * @param {Uint8Array} bytes
 * @param {{ dataStart: number, end: number } | null} info
 * @param {number} timestampScale
 * @param {number} spanSec
 * @returns {Uint8Array}
 */
function rebuildInfo(bytes, info, timestampScale, spanSec) {
  const kept = info
    ? listChildren(bytes, info.dataStart, info.end)
      .filter((el) => el.id !== ID_DURATION)
      .map((el) => bytes.subarray(el.start, el.end))
    : [buildEbmlElement(ID_TIMESTAMP_SCALE, [encodeUintPayload(timestampScale)])];
  const duration = new Uint8Array(FLOAT64_BYTES);
  viewOf(duration).setFloat64(0, (spanSec * NANOSECONDS_PER_SECOND) / timestampScale, false);
  return buildEbmlElement(ID_INFO, [...kept, buildEbmlElement(ID_DURATION, [duration])]);
}

/**
 * Reads a complete, known-size EBML header at a position and the Segment header that follows it
 * (skipping any other top-level element in between).
 * @param {Uint8Array} bytes
 * @param {number} position
 * @returns {{ ebmlEnd: number, segment: { id: number, start: number, dataStart: number, size: number,
 *   unknown: boolean } } | null}
 */
function locateSegment(bytes, position) {
  const ebml = readElementHeader(bytes, position, bytes.length);
  if (!ebml || ebml.id !== ID_EBML || ebml.unknown || ebml.dataStart + ebml.size > bytes.length) {
    return null;
  }
  const ebmlEnd = ebml.dataStart + ebml.size;
  let cursor = ebmlEnd;
  while (cursor < bytes.length) {
    const header = readElementHeader(bytes, cursor, bytes.length);
    if (header && header.id === ID_SEGMENT) {
      return { ebmlEnd, segment: header };
    }
    if (!header || header.unknown || header.id === ID_EBML) {
      return null;
    }
    cursor = header.dataStart + header.size;
  }
  return null;
}

/**
 * Scans the children of one Segment: its first Info and Tracks and the children of every Cluster.
 * An EBML header inside the Segment (a re-init appended after an unknown-size Segment) or right
 * after a known-size one is reported as the next position to try; a bare Segment header or an
 * unreadable element ends the scan.
 * @param {Uint8Array} bytes
 * @param {{ dataStart: number, size: number, unknown: boolean }} segment
 * @returns {{ info: { start: number, dataStart: number, end: number } | null,
 *   tracks: { start: number, dataStart: number, end: number } | null,
 *   clusters: Array<Array<{ id: number, start: number, dataStart: number, end: number }>>,
 *   next: number | null }}
 */
function scanSegment(bytes, segment) {
  const segmentEnd = segment.unknown ? bytes.length : Math.min(bytes.length, segment.dataStart + segment.size);
  let info = null;
  let tracks = null;
  const clusters = [];
  const stop = (next) => ({ info, tracks, clusters, next });
  let cursor = segment.dataStart;
  while (cursor < segmentEnd) {
    const header = readElementHeader(bytes, cursor, segmentEnd);
    if (header && header.id === ID_EBML) {
      return stop(cursor);
    }
    if (!header || header.id === ID_SEGMENT) {
      return stop(null);
    }
    if (header.id === ID_CLUSTER) {
      const scanned = scanCluster(bytes, header, segmentEnd);
      clusters.push(scanned.children);
      if (scanned.end <= cursor) {
        return stop(null);
      }
      cursor = scanned.end;
      continue;
    }
    const end = header.dataStart + header.size;
    if (header.unknown || end > segmentEnd) {
      return stop(null);
    }
    if (header.id === ID_INFO && !info) {
      info = { start: header.start, dataStart: header.dataStart, end };
    } else if (header.id === ID_TRACKS && !tracks) {
      tracks = { start: header.start, dataStart: header.dataStart, end };
    }
    cursor = end;
  }
  return stop(segment.unknown ? null : segmentEnd);
}

/**
 * Reads the TimestampScale of an Info element, or the Matroska default.
 * @param {Uint8Array} bytes
 * @param {{ dataStart: number, end: number } | null} info
 * @returns {number} nanoseconds per Timestamp unit
 */
function readTimestampScale(bytes, info) {
  if (!info) {
    return DEFAULT_TIMESTAMP_SCALE_NS;
  }
  const scaleEl = listChildren(bytes, info.dataStart, info.end).find((el) => el.id === ID_TIMESTAMP_SCALE);
  const parsed = scaleEl ? readUintPayload(bytes, scaleEl.dataStart, scaleEl.end) : 0;
  return parsed > 0 ? parsed : DEFAULT_TIMESTAMP_SCALE_NS;
}

/**
 * Builds the animated source from a WebM capture.
 * @param {Uint8Array} bytes
 * @param {number} startSec
 * @param {number} windowSec
 * @returns {{ parts: Uint8Array[], startOffsetSec: number, spanSec: number }}
 */
function buildFromWebm(bytes, startSec, windowSec) {
  const located = locateSegment(bytes, 0);
  if (!located) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  const { ebmlEnd } = located;
  const firstScan = scanSegment(bytes, located.segment);
  const { info, tracks } = firstScan;
  if (!tracks) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  const videoTrack = findVideoTrackNumber(bytes, tracks);
  const timestampScale = readTimestampScale(bytes, info);

  // Players re-append the same init (EBML header + Segment with the same Tracks) on a seek or a
  // track switch: its Clusters continue the same run. Different Tracks or a different
  // TimestampScale is a real ABR switch and ends the kept media.
  const firstTracksBytes = bytes.subarray(tracks.start, tracks.end);
  let rawClusters = firstScan.clusters;
  let next = firstScan.next;
  while (next !== null) {
    const reinit = locateSegment(bytes, next);
    if (!reinit) {
      break;
    }
    const scan = scanSegment(bytes, reinit.segment);
    if (!scan.tracks
      || !bytesEqual(bytes.subarray(scan.tracks.start, scan.tracks.end), firstTracksBytes)
      || readTimestampScale(bytes, scan.info) !== timestampScale) {
      break;
    }
    rawClusters = rawClusters.concat(scan.clusters);
    next = scan.next;
  }
  const unitSec = timestampScale / NANOSECONDS_PER_SECOND;

  const clusters = rawClusters
    .filter((children) => children.length > 0)
    .map((children) => {
      const summary = summarizeCluster(bytes, children, videoTrack);
      return { children, time: summary.timestamp, sync: summary.sync, videoRelatives: summary.videoRelatives };
    });
  const items = sortAndDedupe(clusters.filter((cluster) => cluster.videoRelatives.length > 0));
  if (items.length === 0) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
  const minTime = items[0].time;
  for (const item of items) {
    item.start = (item.time - minTime) * unitSec;
    item.lastVideoSec = (item.time + maxOf(item.videoRelatives) - minTime) * unitSec;
  }
  const allVideoTimes = items
    .flatMap((item) => item.videoRelatives.map((relative) => (item.time + relative - minTime) * unitSec))
    .sort((a, b) => a - b);
  const frameSec = median(positiveDeltas(allVideoTimes)) ?? LIMITS.MSE_ANIMATED_FALLBACK_FRAME_SEC;

  const mediaEnd = maxOf(items.map((item) => item.lastVideoSec)) + frameSec;
  const { first, last } = selectWindow(items, startSec, windowSec, mediaEnd);
  const kept = items.slice(first, last + 1);
  const keptEnd = maxOf(kept.map((item) => item.lastVideoSec)) + frameSec;
  const spanSec = keptEnd - items[first].start;
  if (!(Number.isFinite(spanSec) && spanSec > 0)) {
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }

  const baseTimestamp = items[first].time;
  const clusterParts = kept.map((item) => buildEbmlElement(ID_CLUSTER, [
    buildEbmlElement(ID_CLUSTER_TIMESTAMP, [encodeUintPayload(item.time - baseTimestamp)]),
    ...item.children
      .filter((child) => !CLUSTER_LAYOUT_IDS.has(child.id))
      .map((child) => bytes.subarray(child.start, child.end))
  ]));
  const infoPart = rebuildInfo(bytes, info, timestampScale, spanSec);
  const tracksPart = bytes.slice(tracks.start, tracks.end);
  const payloadSize = [infoPart, tracksPart, ...clusterParts].reduce((sum, part) => sum + part.byteLength, 0);
  const segmentIdBytes = encodeEbmlId(ID_SEGMENT);
  const segmentSizeBytes = encodeVintValue(payloadSize);
  const segmentHeader = new Uint8Array(segmentIdBytes.byteLength + segmentSizeBytes.byteLength);
  segmentHeader.set(segmentIdBytes, 0);
  segmentHeader.set(segmentSizeBytes, segmentIdBytes.byteLength);

  return {
    parts: [bytes.slice(0, ebmlEnd), segmentHeader, infoPart, tracksPart, ...clusterParts],
    startOffsetSec: Math.max(0, startSec - items[first].start),
    spanSec
  };
}

/**
 * Detects the EBML magic at the start of a buffer.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function startsWithEbml(bytes) {
  const magic = encodeEbmlId(ID_EBML);
  return bytes.byteLength >= magic.byteLength && magic.every((value, index) => bytes[index] === value);
}

/* ---------------------------------------------------------------- public API */

/**
 * Normalizes and trims the raw video bytes of an MSE capture for an animated export.
 * @param {ArrayBuffer | Uint8Array | Array<ArrayBuffer | Uint8Array>} input MSE appends in order
 * @param {{ startSec?: number, windowSec?: number }} options window of interest, in seconds
 *   relative to the start of the captured media
 * @returns {{ parts: Uint8Array[], mimeType: 'video/mp4' | 'video/webm', container: 'fmp4' | 'webm',
 *   startOffsetSec: number, spanSec: number }} startOffsetSec is where startSec falls inside the
 *   kept media; spanSec is the finite, positive duration of the kept media
 * @throws {Error} 'ANIMATED_SOURCE_UNAVAILABLE' for empty, unknown, malformed, video-less or
 *   out-of-range input and for fMP4 fragments with absolute base data offsets; 'DRM_PROTECTED'
 *   for an encrypted video track
 */
export function buildMseAnimatedSource(input, { startSec = 0, windowSec } = {}) {
  try {
    const bytes = normalizeInput(input);
    if (bytes.byteLength === 0) {
      throw codeError(ERROR_SOURCE_UNAVAILABLE);
    }
    const safeStart = Number.isFinite(startSec) && startSec > 0 ? startSec : 0;
    const safeWindow = Number.isFinite(windowSec) && windowSec > 0 ? windowSec : Infinity;
    const isWebm = startsWithEbml(bytes);
    const built = isWebm
      ? buildFromWebm(bytes, safeStart, safeWindow)
      : buildFromFmp4(bytes, safeStart, safeWindow);
    return {
      parts: built.parts,
      mimeType: isWebm ? MIME_WEBM : MIME_MP4,
      container: isWebm ? CONTAINER_WEBM : CONTAINER_FMP4,
      startOffsetSec: built.startOffsetSec,
      spanSec: built.spanSec
    };
  } catch (error) {
    if (error instanceof Error && PUBLIC_ERRORS.has(error.message)) {
      throw error;
    }
    throw codeError(ERROR_SOURCE_UNAVAILABLE);
  }
}

/**
 * Reduces a SourceBuffer MIME type to its video codecs, for a canPlayType probe.
 * @param {unknown} mime e.g. 'video/mp4; codecs="avc1.64001f,mp4a.40.2"'
 * @returns {string} e.g. 'video/mp4; codecs="avc1.64001f"', or '' when nothing video is declared
 */
export function extractVideoCodecMime(mime) {
  if (typeof mime !== 'string') {
    return '';
  }
  const type = mime.split(';')[0].trim();
  if (!type) {
    return '';
  }
  const codecsMatch = mime.match(CODECS_PARAM_PATTERN);
  if (!codecsMatch) {
    return type.toLowerCase().startsWith(VIDEO_MIME_PREFIX) ? type : '';
  }
  const codecList = (codecsMatch[1] ?? codecsMatch[2] ?? '')
    .split(',')
    .map((codec) => codec.trim())
    .filter((codec) => {
      const lower = codec.toLowerCase();
      return VIDEO_CODEC_PREFIXES.some((prefix) => lower.startsWith(prefix));
    });
  return codecList.length > 0 ? `${type}; codecs="${codecList.join(',')}"` : '';
}
