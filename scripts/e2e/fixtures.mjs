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
 * Deterministic media fixtures and a route handler for the end-to-end checks:
 * fragmented MP4 init/segments, HLS playlists (live, live-with-end, VOD), a direct
 * MP4 and PNG images. Only Node built-ins are used.
 */

import { deflateSync } from 'node:zlib';
import { boxPayload, parseTopLevelBoxes } from './mp4_boxes.mjs';
import { crc32 } from './zip_reader.mjs';

/** Payload size of every media data box produced by buildFmp4Segment. */
export const SEGMENT_PAYLOAD_BYTES = 512;
/** Zero-based playlist GET number from which the "liveend" stream freezes and ends. */
export const LIVE_END_AFTER_GETS = 6;
/** Number of segments listed in every live playlist window. */
const LIVE_WINDOW_SEGMENTS = 3;
/** Number of segments of the VOD stream. */
export const VOD_SEGMENT_COUNT = 4;
/** Default total size of the direct MP4 fixture. */
export const DIRECT_MP4_DEFAULT_BYTES = 3072;

const SEGMENT_MARKER = 'SEG!';
const MARKER_BYTES = 4;
const INDEX_BYTES = 4;
const BOX_HEADER_BYTES = 8;
const MVHD_PAYLOAD_BYTES = 100;
const MVHD_TIMESCALE = 1000;
const MVHD_TIMESCALE_OFFSET = 12;
const MVHD_RATE_OFFSET = 20;
const MVHD_RATE_FIXED = 0x00010000;
const MVHD_VOLUME_OFFSET = 24;
const MVHD_VOLUME_FIXED = 0x0100;
const MVHD_MATRIX_OFFSET = 36;
const MVHD_MATRIX_VALUES = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000];
const MVHD_NEXT_TRACK_OFFSET = 96;
const MVHD_NEXT_TRACK_ID = 1;
const FTYP_MAJOR_BRAND = 'isom';
const FTYP_MINOR_VERSION = 512;
const FTYP_COMPATIBLE_BRANDS = ['isom', 'iso6', 'mp41'];
const FILLER_MULTIPLIER = 13;
const FILLER_SEED = 7;
const FILLER_MODULUS = 256;
const DIRECT_FILLER_MULTIPLIER = 31;
const DIRECT_FILLER_SEED = 17;
const BYTE_MASK = 0xff;

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const PNG_BIT_DEPTH = 8;
const PNG_COLOR_TYPE_RGB = 2;
const PNG_CHANNELS = 3;
const PNG_FILTER_NONE = 0;
const PNG_IHDR_BYTES = 13;
const PNG_CHUNK_OVERHEAD_BYTES = 12;
/** Specification of the first PNG image served at PATH_IMAGE_A. */
export const PNG_IMAGE_A = Object.freeze({ width: 40, height: 30, color: Object.freeze([200, 30, 30]) });
/** Specification of the second PNG image served at PATH_IMAGE_B. */
export const PNG_IMAGE_B = Object.freeze({ width: 64, height: 48, color: Object.freeze([30, 30, 200]) });

const MIME_HLS = 'application/vnd.apple.mpegurl';
const MIME_MP4 = 'video/mp4';
const MIME_PNG = 'image/png';
const CACHE_CONTROL_VALUE = 'no-store';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const ROUTE_BASE_URL = 'http://fixture.invalid';
const STREAM_LIVE = 'live';
const STREAM_LIVE_END = 'liveend';
const LIVE_PLAYLIST_PATH = /^\/live\/(live|liveend)\/index\.m3u8$/;
const LIVE_INIT_PATH = /^\/live\/(live|liveend)\/init\.mp4$/;
const LIVE_SEGMENT_PATH = /^\/live\/(live|liveend)\/seg\/(\d+)\.m4s$/;
const VOD_SEGMENT_PATH = /^\/vod\/seg\/(\d+)\.m4s$/;
const PATH_VOD_INIT = '/vod/init.mp4';

/** Name of the OPFS directory the extension uses for its live spool files. */
export const OPFS_SPOOL_DIR = 'media-harvest-spool';
/** Playlist path of the endless live stream. */
export const PATH_LIVE_PLAYLIST = `/live/${STREAM_LIVE}/index.m3u8`;
/** Playlist path of the live stream that ends by itself. */
export const PATH_LIVE_END_PLAYLIST = `/live/${STREAM_LIVE_END}/index.m3u8`;
export const PATH_VOD_PLAYLIST = '/vod/index.m3u8';
export const PATH_DIRECT_MP4 = '/media/direct.mp4';
export const PATH_IMAGE_A = '/img/a.png';
export const PATH_IMAGE_B = '/img/b.png';
/** Page showing enough direct images for a batch that is still running when its popup closes. */
export const PATH_BATCH_PAGE = '/batch/page.html';
export const BATCH_PAGE_TITLE = 'batch fixture';
export const BATCH_IMAGE_COUNT = 12;
const BATCH_IMAGE_PATH = /^\/batch\/image_(\d+)\.png$/;
/** Above the minimum size the extension lists. */
const BATCH_IMAGE = Object.freeze({ width: 96, height: 80, color: Object.freeze([30, 160, 60]) });
const MIME_HTML = 'text/html; charset=utf-8';

const textEncoder = new TextEncoder();

/**
 * Writes a big-endian unsigned 32-bit integer into a buffer.
 * @param {Uint8Array} target
 * @param {number} offset
 * @param {number} value
 */
function writeUint32(target, offset, value) {
  new DataView(target.buffer, target.byteOffset, target.byteLength).setUint32(offset, value >>> 0);
}

/**
 * Concatenates byte arrays.
 * @param {Array<Uint8Array>} parts
 * @returns {Uint8Array}
 */
function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Builds a plain ISO BMFF box.
 * @param {string} type Four-character box type.
 * @param {Array<Uint8Array>} payloads Payload parts, concatenated.
 * @returns {Uint8Array}
 */
function box(type, payloads = []) {
  const body = concatBytes(payloads);
  const out = new Uint8Array(BOX_HEADER_BYTES + body.byteLength);
  writeUint32(out, 0, out.byteLength);
  out.set(textEncoder.encode(type), MARKER_BYTES);
  out.set(body, BOX_HEADER_BYTES);
  return out;
}

/**
 * Builds a movie header (mvhd, version 0) box.
 * @returns {Uint8Array}
 */
function buildMvhd() {
  const payload = new Uint8Array(MVHD_PAYLOAD_BYTES);
  writeUint32(payload, MVHD_TIMESCALE_OFFSET, MVHD_TIMESCALE);
  writeUint32(payload, MVHD_RATE_OFFSET, MVHD_RATE_FIXED);
  payload[MVHD_VOLUME_OFFSET] = MVHD_VOLUME_FIXED >> 8;
  MVHD_MATRIX_VALUES.forEach((value, i) => {
    writeUint32(payload, MVHD_MATRIX_OFFSET + i * INDEX_BYTES, value);
  });
  writeUint32(payload, MVHD_NEXT_TRACK_OFFSET, MVHD_NEXT_TRACK_ID);
  return box('mvhd', [payload]);
}

/**
 * Builds a file type (ftyp) box.
 * @returns {Uint8Array}
 */
function buildFtyp() {
  const minor = new Uint8Array(INDEX_BYTES);
  writeUint32(minor, 0, FTYP_MINOR_VERSION);
  return box('ftyp', [
    textEncoder.encode(FTYP_MAJOR_BRAND),
    minor,
    ...FTYP_COMPATIBLE_BRANDS.map((brand) => textEncoder.encode(brand))
  ]);
}

/**
 * Builds a minimal fragmented MP4 initialization segment: ftyp + moov(mvhd, empty mvex).
 * @returns {Uint8Array}
 */
export function buildFmp4Init() {
  return concatBytes([buildFtyp(), box('moov', [buildMvhd(), box('mvex')])]);
}

/**
 * Builds a media fragment: moof(mfhd) followed by an mdat whose payload starts with the
 * ASCII marker "SEG!" and the big-endian segment index, then deterministic filler.
 * @param {number} index Zero-based segment index.
 * @returns {Uint8Array}
 */
export function buildFmp4Segment(index) {
  const mfhdPayload = new Uint8Array(INDEX_BYTES + INDEX_BYTES);
  writeUint32(mfhdPayload, INDEX_BYTES, index + 1);
  const moof = box('moof', [box('mfhd', [mfhdPayload])]);

  const payload = new Uint8Array(SEGMENT_PAYLOAD_BYTES);
  payload.set(textEncoder.encode(SEGMENT_MARKER), 0);
  writeUint32(payload, MARKER_BYTES, index);
  for (let i = MARKER_BYTES + INDEX_BYTES; i < SEGMENT_PAYLOAD_BYTES; i += 1) {
    payload[i] = (i * FILLER_MULTIPLIER + index + FILLER_SEED) % FILLER_MODULUS;
  }
  return concatBytes([moof, box('mdat', [payload])]);
}

/**
 * Lists the top-level box types of an MP4 buffer in order.
 * @param {Uint8Array} bytes
 * @returns {Array<string>}
 */
export function describeBoxTypes(bytes) {
  return parseTopLevelBoxes(bytes).map((entry) => entry.type);
}

/**
 * Extracts the segment index recorded in every mdat of a file built from fixture segments.
 * @param {Uint8Array} bytes Recorded file (init + fragments).
 * @returns {Array<number>}
 * @throws {Error} When an mdat does not carry the "SEG!" marker.
 */
export function readSegmentIndices(bytes) {
  const indices = [];
  for (const entry of parseTopLevelBoxes(bytes)) {
    if (entry.type !== 'mdat') {
      continue;
    }
    const payload = boxPayload(bytes, entry);
    const markerOk = payload.byteLength >= MARKER_BYTES + INDEX_BYTES
      && String.fromCharCode(...payload.subarray(0, MARKER_BYTES)) === SEGMENT_MARKER;
    if (!markerOk) {
      throw new Error(`mdat at offset ${entry.offset} has no "${SEGMENT_MARKER}" marker`);
    }
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    indices.push(view.getUint32(MARKER_BYTES));
  }
  return indices;
}

/**
 * Builds a PNG chunk (length, type, data, CRC-32 over type + data).
 * @param {string} type
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
function pngChunk(type, data) {
  const out = new Uint8Array(PNG_CHUNK_OVERHEAD_BYTES + data.byteLength);
  writeUint32(out, 0, data.byteLength);
  out.set(textEncoder.encode(type), INDEX_BYTES);
  out.set(data, BOX_HEADER_BYTES);
  writeUint32(out, BOX_HEADER_BYTES + data.byteLength, crc32(out.subarray(INDEX_BYTES, BOX_HEADER_BYTES + data.byteLength)));
  return out;
}

/**
 * Builds a valid 8-bit RGB PNG filled with a single color.
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number]} color Red, green and blue components (0-255).
 * @returns {Buffer}
 */
export function buildPng(width, height, color) {
  const [r, g, b] = color;
  const header = new Uint8Array(PNG_IHDR_BYTES);
  writeUint32(header, 0, width);
  writeUint32(header, INDEX_BYTES, height);
  header[BOX_HEADER_BYTES] = PNG_BIT_DEPTH;
  header[BOX_HEADER_BYTES + 1] = PNG_COLOR_TYPE_RGB;

  const rowBytes = 1 + width * PNG_CHANNELS;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = PNG_FILTER_NONE;
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * PNG_CHANNELS;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  return Buffer.from(concatBytes([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', new Uint8Array(deflateSync(raw))),
    pngChunk('IEND', new Uint8Array(0))
  ]));
}

/**
 * Builds a deterministic, valid-looking progressive MP4 of an exact size.
 * @param {number} [sizeBytes=DIRECT_MP4_DEFAULT_BYTES]
 * @returns {Buffer}
 */
export function buildDirectMp4(sizeBytes = DIRECT_MP4_DEFAULT_BYTES) {
  const head = concatBytes([buildFtyp(), box('moov', [buildMvhd()])]);
  const mdatBytes = sizeBytes - head.byteLength;
  if (mdatBytes < BOX_HEADER_BYTES) {
    throw new Error(`Direct MP4 size ${sizeBytes} is below the minimum ${head.byteLength + BOX_HEADER_BYTES}`);
  }
  const payload = new Uint8Array(mdatBytes - BOX_HEADER_BYTES);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * DIRECT_FILLER_MULTIPLIER + DIRECT_FILLER_SEED) & BYTE_MASK;
  }
  return Buffer.from(concatBytes([head, box('mdat', [payload])]));
}

/**
 * Builds the expected bytes of a file recorded from the live fixture: init + the given segments.
 * @param {Array<number>} indices Segment indices in recording order.
 * @returns {Uint8Array}
 */
export function expectedLiveFile(indices) {
  return concatBytes([buildFmp4Init(), ...indices.map((index) => buildFmp4Segment(index))]);
}

/**
 * Builds the expected bytes of the full VOD recording (init + segments 0..3).
 * @returns {Uint8Array}
 */
export function expectedVodFile() {
  return expectedLiveFile(Array.from({ length: VOD_SEGMENT_COUNT }, (_, i) => i));
}

/**
 * Renders an HLS media playlist.
 * @param {{ first: number, count: number, extraTags: Array<string>, endList: boolean }} spec
 * @returns {string}
 */
function renderPlaylist({ first, count, extraTags, endList }) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:1',
    `#EXT-X-MEDIA-SEQUENCE:${first}`,
    ...extraTags,
    '#EXT-X-MAP:URI="init.mp4"'
  ];
  for (let i = 0; i < count; i += 1) {
    lines.push('#EXTINF:1.000,', `seg/${first + i}.m4s`);
  }
  if (endList) {
    lines.push('#EXT-X-ENDLIST');
  }
  return `${lines.join('\n')}\n`;
}

/**
 * @typedef {object} LiveStats
 * @property {number} playlistGets Playlist requests served so far.
 * @property {Set<number>} segmentsServed Segment indices answered with 200.
 * @property {number} highestExposed Highest segment index listed by any served playlist (-1 when none).
 */

/**
 * Creates the media route handler used by the end-to-end HTTP server.
 * Live playlists advance per request (not by clock), which keeps runs deterministic.
 * @returns {{
 *   handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean,
 *   stats: { live: LiveStats, liveend: LiveStats, vod: { segmentsServed: Set<number> } },
 *   reset: () => void
 * }}
 */
export function createMediaRoutes() {
  const stats = {
    [STREAM_LIVE]: { playlistGets: 0, segmentsServed: new Set(), highestExposed: -1 },
    [STREAM_LIVE_END]: { playlistGets: 0, segmentsServed: new Set(), highestExposed: -1 },
    vod: { segmentsServed: new Set() }
  };

  function reset() {
    for (const name of [STREAM_LIVE, STREAM_LIVE_END]) {
      stats[name].playlistGets = 0;
      stats[name].segmentsServed.clear();
      stats[name].highestExposed = -1;
    }
    stats.vod.segmentsServed.clear();
  }

  function send(res, status, contentType, body) {
    const headers = { 'Cache-Control': CACHE_CONTROL_VALUE };
    if (contentType) {
      headers['Content-Type'] = contentType;
    }
    if (typeof body !== 'string') {
      headers['Content-Length'] = body.byteLength;
    }
    res.writeHead(status, headers);
    res.end(body);
  }

  function notFound(res) {
    send(res, HTTP_NOT_FOUND, 'text/plain', 'not found');
  }

  function servePlaylist(res, name) {
    const stream = stats[name];
    const getNumber = stream.playlistGets;
    stream.playlistGets += 1;
    const ended = name === STREAM_LIVE_END && getNumber >= LIVE_END_AFTER_GETS;
    const first = ended ? LIVE_END_AFTER_GETS : getNumber;
    stream.highestExposed = Math.max(stream.highestExposed, first + LIVE_WINDOW_SEGMENTS - 1);
    send(res, HTTP_OK, MIME_HLS, renderPlaylist({
      first,
      count: LIVE_WINDOW_SEGMENTS,
      extraTags: [],
      endList: ended
    }));
  }

  function handle(req, res) {
    if (req.method !== 'GET') {
      return false;
    }
    const { pathname } = new URL(req.url, ROUTE_BASE_URL);

    let match = LIVE_PLAYLIST_PATH.exec(pathname);
    if (match) {
      servePlaylist(res, match[1]);
      return true;
    }
    if (LIVE_INIT_PATH.test(pathname) || pathname === PATH_VOD_INIT) {
      send(res, HTTP_OK, MIME_MP4, Buffer.from(buildFmp4Init()));
      return true;
    }
    match = LIVE_SEGMENT_PATH.exec(pathname);
    if (match) {
      const stream = stats[match[1]];
      const index = Number(match[2]);
      if (index > stream.highestExposed) {
        notFound(res);
      } else {
        stream.segmentsServed.add(index);
        send(res, HTTP_OK, MIME_MP4, Buffer.from(buildFmp4Segment(index)));
      }
      return true;
    }
    if (pathname === PATH_VOD_PLAYLIST) {
      send(res, HTTP_OK, MIME_HLS, renderPlaylist({
        first: 0,
        count: VOD_SEGMENT_COUNT,
        extraTags: ['#EXT-X-PLAYLIST-TYPE:VOD'],
        endList: true
      }));
      return true;
    }
    match = VOD_SEGMENT_PATH.exec(pathname);
    if (match) {
      const index = Number(match[1]);
      if (index >= VOD_SEGMENT_COUNT) {
        notFound(res);
      } else {
        stats.vod.segmentsServed.add(index);
        send(res, HTTP_OK, MIME_MP4, Buffer.from(buildFmp4Segment(index)));
      }
      return true;
    }
    if (pathname === PATH_BATCH_PAGE) {
      const images = Array.from({ length: BATCH_IMAGE_COUNT }, (_, i) => `<img src="/batch/image_${i + 1}.png" alt="">`);
      send(res, HTTP_OK, MIME_HTML, Buffer.from(`<!doctype html><title>${BATCH_PAGE_TITLE}</title>${images.join('')}`));
      return true;
    }
    if (BATCH_IMAGE_PATH.test(pathname)) {
      send(res, HTTP_OK, MIME_PNG, buildPng(BATCH_IMAGE.width, BATCH_IMAGE.height, BATCH_IMAGE.color));
      return true;
    }
    if (pathname === PATH_DIRECT_MP4) {
      send(res, HTTP_OK, MIME_MP4, buildDirectMp4());
      return true;
    }
    if (pathname === PATH_IMAGE_A) {
      send(res, HTTP_OK, MIME_PNG, buildPng(PNG_IMAGE_A.width, PNG_IMAGE_A.height, PNG_IMAGE_A.color));
      return true;
    }
    if (pathname === PATH_IMAGE_B) {
      send(res, HTTP_OK, MIME_PNG, buildPng(PNG_IMAGE_B.width, PNG_IMAGE_B.height, PNG_IMAGE_B.color));
      return true;
    }
    return false;
  }

  return { handle, stats, reset };
}
