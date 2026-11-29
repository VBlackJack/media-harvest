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

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_TRANSPARENT_INDEX = 255;
const GIF_ALPHA_THRESHOLD = 128;
const GIF_MIN_DELAY_CS = 2;
const WEBP_MIN_DELAY_MS = 10;
const APNG_MIN_DELAY_MS = 10;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes IEEE 802.3 CRC-32 checksum over a byte slice.
 * @param {Uint8Array} bytes
 * @param {number} [start=0]
 * @param {number} [end=bytes.length]
 * @returns {number}
 */
export function computeCrc32(bytes, start = 0, end = bytes.length) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Writes an ASCII 4-character FourCC code into a target buffer.
 * @param {Uint8Array} target
 * @param {number} offset
 * @param {string} fourcc
 */
function writeFourCC(target, offset, fourcc) {
  target[offset] = fourcc.charCodeAt(0) & 0xff;
  target[offset + 1] = fourcc.charCodeAt(1) & 0xff;
  target[offset + 2] = fourcc.charCodeAt(2) & 0xff;
  target[offset + 3] = fourcc.charCodeAt(3) & 0xff;
}

/**
 * Reads an ASCII 4-character FourCC code from a buffer.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {string}
 */
function readFourCC(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function writeUint16LE(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
}

function writeUint24LE(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
}

function writeUint32LE(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
  out[offset + 3] = (value >>> 24) & 0xff;
}

function readUint32LE(bytes, offset) {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)
  ) >>> 0;
}

function writeUint16BE(out, offset, value) {
  out[offset] = (value >>> 8) & 0xff;
  out[offset + 1] = value & 0xff;
}

function writeUint32BE(out, offset, value) {
  out[offset] = (value >>> 24) & 0xff;
  out[offset + 1] = (value >>> 16) & 0xff;
  out[offset + 2] = (value >>> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

function readUint32BE(bytes, offset) {
  return (
    (bytes[offset] << 24)
    | (bytes[offset + 1] << 16)
    | (bytes[offset + 2] << 8)
    | bytes[offset + 3]
  ) >>> 0;
}

function concatUint8Arrays(parts) {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const merged = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    merged.set(part, cursor);
    cursor += part.length;
  }
  return merged;
}

/**
 * Builds the 256-entry GIF global color table:
 * 6x7x6 uniform RGB cube (252 entries) + 3 mid-gray entries + index 255 reserved for transparency.
 * @returns {Uint8Array}
 */
function buildUniformGifPalette() {
  const palette = new Uint8Array(256 * 3);
  let idx = 0;
  for (let r = 0; r < 6; r += 1) {
    const rv = Math.round((r * 255) / 5);
    for (let g = 0; g < 7; g += 1) {
      const gv = Math.round((g * 255) / 6);
      for (let b = 0; b < 6; b += 1) {
        const bv = Math.round((b * 255) / 5);
        palette[idx++] = rv;
        palette[idx++] = gv;
        palette[idx++] = bv;
      }
    }
  }
  const grays = [64, 128, 192];
  for (const gray of grays) {
    palette[idx++] = gray;
    palette[idx++] = gray;
    palette[idx++] = gray;
  }
  palette[idx++] = 0;
  palette[idx++] = 0;
  palette[idx++] = 0;
  return palette;
}

const UNIFORM_GIF_PALETTE = buildUniformGifPalette();

const BAYER_2X2 = Object.freeze([
  [-6, 6],
  [2, -2]
]);
const ADAPTIVE_PALETTE_MAX_COLORS = 255;
const ADAPTIVE_SAMPLE_BUDGET = 24000;

/**
 * Builds an adaptive 256-entry GIF palette via median-cut quantization across sampled opaque pixels
 * (entries 0..254) with index 255 reserved for transparency.
 * @param {Array<{ rgba: Uint8Array | Uint8ClampedArray }>} frames
 * @param {number} pixelCount
 * @returns {{ palette: Uint8Array, colorCount: number }}
 */
export function buildAdaptiveGifPalette(frames, pixelCount) {
  const totalPixels = frames.length * pixelCount;
  const stride = Math.max(1, Math.floor(totalPixels / ADAPTIVE_SAMPLE_BUDGET));
  const samples = [];

  let globalCursor = 0;
  for (const frame of frames) {
    const rgba = frame.rgba;
    for (let i = 0; i < pixelCount; i += 1) {
      if (globalCursor % stride === 0) {
        const p = i * 4;
        if (rgba[p + 3] >= GIF_ALPHA_THRESHOLD) {
          samples.push((rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2]);
        }
      }
      globalCursor += 1;
    }
  }

  if (samples.length === 0) {
    return { palette: UNIFORM_GIF_PALETTE, colorCount: ADAPTIVE_PALETTE_MAX_COLORS };
  }

  const makeBox = (arr) => {
    let rMin = 255;
    let rMax = 0;
    let gMin = 255;
    let gMax = 0;
    let bMin = 255;
    let bMax = 0;
    for (let i = 0; i < arr.length; i += 1) {
      const c = arr[i];
      const r = (c >>> 16) & 0xff;
      const g = (c >>> 8) & 0xff;
      const b = c & 0xff;
      if (r < rMin) rMin = r;
      if (r > rMax) rMax = r;
      if (g < gMin) gMin = g;
      if (g > gMax) gMax = g;
      if (b < bMin) bMin = b;
      if (b > bMax) bMax = b;
    }
    const rRange = rMax - rMin;
    const gRange = gMax - gMin;
    const bRange = bMax - bMin;
    const maxRange = Math.max(rRange, gRange, bRange);
    const channel = maxRange === gRange ? 1 : (maxRange === rRange ? 0 : 2);
    return { arr, maxRange, channel };
  };

  const boxes = [makeBox(samples)];
  while (boxes.length < ADAPTIVE_PALETTE_MAX_COLORS) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      const b = boxes[i];
      if (b.arr.length < 2 || b.maxRange === 0) {
        continue;
      }
      const score = b.maxRange * b.arr.length;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const box = boxes[bestIdx];
    const shift = box.channel === 0 ? 16 : (box.channel === 1 ? 8 : 0);
    box.arr.sort((a, b) => ((a >>> shift) & 0xff) - ((b >>> shift) & 0xff));
    const mid = box.arr.length >>> 1;
    boxes.splice(bestIdx, 1, makeBox(box.arr.slice(0, mid)), makeBox(box.arr.slice(mid)));
  }

  const palette = new Uint8Array(256 * 3);
  const colorCount = Math.min(ADAPTIVE_PALETTE_MAX_COLORS, boxes.length);
  for (let i = 0; i < colorCount; i += 1) {
    const arr = boxes[i].arr;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    for (let j = 0; j < arr.length; j += 1) {
      const c = arr[j];
      rSum += (c >>> 16) & 0xff;
      gSum += (c >>> 8) & 0xff;
      bSum += c & 0xff;
    }
    palette[i * 3] = Math.round(rSum / arr.length);
    palette[i * 3 + 1] = Math.round(gSum / arr.length);
    palette[i * 3 + 2] = Math.round(bSum / arr.length);
  }
  return { palette, colorCount };
}

/**
 * Maps an RGBA frame onto an adaptive palette using a lazy 5-5-5 RGB LUT and light ordered Bayer 2x2 dithering.
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} palette
 * @param {number} colorCount
 * @param {Int16Array} lutCache
 * @returns {{ indices: Uint8Array, hasTransparency: boolean }}
 */
function quantizeRgbaToAdaptivePalette(rgba, width, height, palette, colorCount, lutCache) {
  const pixelCount = width * height;
  const indices = new Uint8Array(pixelCount);
  let hasTransparency = false;

  for (let y = 0; y < height; y += 1) {
    const bayerRow = BAYER_2X2[y & 1];
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      const i = rowOffset + x;
      const p = i * 4;
      if (rgba[p + 3] < GIF_ALPHA_THRESHOLD) {
        indices[i] = GIF_TRANSPARENT_INDEX;
        hasTransparency = true;
        continue;
      }
      const dither = bayerRow[x & 1];
      const r = Math.max(0, Math.min(255, rgba[p] + dither));
      const g = Math.max(0, Math.min(255, rgba[p + 1] + dither));
      const b = Math.max(0, Math.min(255, rgba[p + 2] + dither));
      const lutKey = ((r >>> 3) << 10) | ((g >>> 3) << 5) | (b >>> 3);
      let bestIdx = lutCache[lutKey];
      if (bestIdx < 0) {
        let bestDist = Infinity;
        bestIdx = 0;
        for (let c = 0; c < colorCount; c += 1) {
          const dr = r - palette[c * 3];
          const dg = g - palette[c * 3 + 1];
          const db = b - palette[c * 3 + 2];
          const dist = dr * dr + dg * dg + db * db;
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = c;
            if (dist === 0) {
              break;
            }
          }
        }
        lutCache[lutKey] = bestIdx;
      }
      indices[i] = bestIdx;
    }
  }
  return { indices, hasTransparency };
}

/**
 * Maps an RGBA pixel array onto the 6x7x6 uniform palette with index 255 for transparent pixels.
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} pixelCount
 * @returns {{ indices: Uint8Array, hasTransparency: boolean }}
 */
function quantizeRgbaToUniformPalette(rgba, pixelCount) {
  const indices = new Uint8Array(pixelCount);
  let hasTransparency = false;
  for (let i = 0, p = 0; i < pixelCount; i += 1, p += 4) {
    if (rgba[p + 3] < GIF_ALPHA_THRESHOLD) {
      indices[i] = GIF_TRANSPARENT_INDEX;
      hasTransparency = true;
      continue;
    }
    const r = Math.min(5, Math.round((rgba[p] * 5) / 255));
    const g = Math.min(6, Math.round((rgba[p + 1] * 6) / 255));
    const b = Math.min(5, Math.round((rgba[p + 2] * 5) / 255));
    indices[i] = r * 42 + g * 6 + b;
  }
  return { indices, hasTransparency };
}

/**
 * Compresses indexed pixel data using GIF LZW encoding with 8-bit minimum code size.
 * Returns sub-block-framed bytes including the initial minCodeSize byte and terminating 0x00.
 * @param {Uint8Array} indices
 * @returns {Uint8Array}
 */
function lzwEncodeGifPixels(indices) {
  const minCodeSize = 8;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  const maxCode = 4096;

  const outBytes = [minCodeSize];
  const subBlock = new Uint8Array(255);
  let subBlockLen = 0;

  let bitBuffer = 0;
  let bitCount = 0;

  const flushSubBlock = () => {
    if (subBlockLen > 0) {
      outBytes.push(subBlockLen);
      for (let i = 0; i < subBlockLen; i += 1) {
        outBytes.push(subBlock[i]);
      }
      subBlockLen = 0;
    }
  };

  const emitCode = (code, codeSize) => {
    bitBuffer |= code << bitCount;
    bitCount += codeSize;
    while (bitCount >= 8) {
      subBlock[subBlockLen++] = bitBuffer & 0xff;
      bitBuffer >>>= 8;
      bitCount -= 8;
      if (subBlockLen === 255) {
        flushSubBlock();
      }
    }
  };

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let dict = new Map();

  emitCode(clearCode, codeSize);

  if (indices.length > 0) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i += 1) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const hit = dict.get(key);
      if (hit !== undefined) {
        prefix = hit;
      } else {
        emitCode(prefix, codeSize);
        if (nextCode < maxCode) {
          dict.set(key, nextCode);
          nextCode += 1;
          if (nextCode > (1 << codeSize) && codeSize < 12) {
            codeSize += 1;
          }
        } else {
          emitCode(clearCode, codeSize);
          dict = new Map();
          codeSize = minCodeSize + 1;
          nextCode = eoiCode + 1;
        }
        prefix = k;
      }
    }
    emitCode(prefix, codeSize);
  }

  emitCode(eoiCode, codeSize);
  if (bitCount > 0) {
    subBlock[subBlockLen++] = bitBuffer & 0xff;
    if (subBlockLen === 255) {
      flushSubBlock();
    }
  }
  flushSubBlock();
  outBytes.push(0x00);
  return new Uint8Array(outBytes);
}

/**
 * Encodes an array of RGBA frames into a looping GIF89a binary buffer.
 * @param {Array<{ rgba: Uint8Array | Uint8ClampedArray, delayMs?: number }>} frames
 * @param {number} width
 * @param {number} height
 * @param {{ loopCount?: number }} [options={}]
 * @returns {Uint8Array}
 */
export function encodeGif(frames, width, height, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('NO_FRAMES');
  }
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const expectedRgbaLen = w * h * 4;
  const loopCount = Number.isInteger(options.loopCount) && options.loopCount >= 0 ? options.loopCount : 0;
  const useAdaptive = options.adaptivePalette !== false;

  for (const frame of frames) {
    if (!frame || !frame.rgba || frame.rgba.length < expectedRgbaLen) {
      throw new Error('INVALID_FRAME_BUFFER');
    }
  }

  const { palette, colorCount } = useAdaptive
    ? buildAdaptiveGifPalette(frames, w * h)
    : { palette: UNIFORM_GIF_PALETTE, colorCount: ADAPTIVE_PALETTE_MAX_COLORS };
  const lutCache = useAdaptive ? new Int16Array(32768).fill(-1) : null;

  const parts = [];

  // GIF89a Header (6 bytes) + Logical Screen Descriptor (7 bytes)
  const header = new Uint8Array(13);
  header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  writeUint16LE(header, 6, w);
  writeUint16LE(header, 8, h);
  header[10] = 0xf7; // Global Color Table flag=1, color res=7, sort=0, size=7 (256 colors)
  header[11] = GIF_TRANSPARENT_INDEX;
  header[12] = 0;
  parts.push(header);
  parts.push(palette);

  // NETSCAPE2.0 looping extension when animated
  if (frames.length > 1) {
    const netscape = new Uint8Array([
      0x21, 0xff, 0x0b,
      0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
      0x03, 0x01, loopCount & 0xff, (loopCount >>> 8) & 0xff,
      0x00
    ]);
    parts.push(netscape);
  }

  for (const frame of frames) {
    const { indices, hasTransparency } = useAdaptive
      ? quantizeRgbaToAdaptivePalette(frame.rgba, w, h, palette, colorCount, lutCache)
      : quantizeRgbaToUniformPalette(frame.rgba, w * h);
    const delayCs = Math.max(GIF_MIN_DELAY_CS, Math.round((Number(frame.delayMs) || 80) / 10));

    // Graphic Control Extension (8 bytes)
    const gce = new Uint8Array(8);
    gce[0] = 0x21;
    gce[1] = 0xf9;
    gce[2] = 0x04;
    // Disposal 2 (restore to background) when transparent, else 1 (do not dispose)
    gce[3] = hasTransparency ? 0x09 : 0x04;
    writeUint16LE(gce, 4, delayCs);
    gce[6] = hasTransparency ? GIF_TRANSPARENT_INDEX : 0x00;
    gce[7] = 0x00;
    parts.push(gce);

    // Image Descriptor (10 bytes)
    const imgDesc = new Uint8Array(10);
    imgDesc[0] = 0x2c;
    writeUint16LE(imgDesc, 1, 0);
    writeUint16LE(imgDesc, 3, 0);
    writeUint16LE(imgDesc, 5, w);
    writeUint16LE(imgDesc, 7, h);
    imgDesc[9] = 0x00;
    parts.push(imgDesc);

    parts.push(lzwEncodeGifPixels(indices));
  }

  parts.push(new Uint8Array([0x3b]));
  return concatUint8Arrays(parts);
}

/**
 * Extracts raw VP8/VP8L/ALPH chunks from a single-frame RIFF WEBP buffer.
 * @param {Uint8Array} webpBytes
 * @returns {{ chunks: Array<{ fourcc: string, payload: Uint8Array }>, hasAlpha: boolean }}
 */
function extractWebpFrameChunks(webpBytes) {
  if (!(webpBytes instanceof Uint8Array) || webpBytes.length < 16) {
    throw new Error('INVALID_WEBP_FRAME');
  }
  if (readFourCC(webpBytes, 0) !== 'RIFF' || readFourCC(webpBytes, 8) !== 'WEBP') {
    throw new Error('INVALID_WEBP_FRAME');
  }
  const chunks = [];
  let hasAlpha = false;
  let offset = 12;
  while (offset + 8 <= webpBytes.length) {
    const fourcc = readFourCC(webpBytes, offset);
    const size = readUint32LE(webpBytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > webpBytes.length) {
      break;
    }
    if (fourcc === 'ALPH') {
      hasAlpha = true;
      chunks.push({ fourcc, payload: webpBytes.subarray(dataStart, dataEnd) });
    } else if (fourcc === 'VP8 ' || fourcc === 'VP8L') {
      if (fourcc === 'VP8L') {
        hasAlpha = true;
      }
      chunks.push({ fourcc, payload: webpBytes.subarray(dataStart, dataEnd) });
    }
    offset = dataEnd + (size & 1);
  }
  if (chunks.length === 0) {
    throw new Error('INVALID_WEBP_FRAME');
  }
  return { chunks, hasAlpha };
}

/**
 * Wraps a chunk payload with its 4-byte FourCC, 4-byte LE size, and optional even-byte padding.
 * @param {string} fourcc
 * @param {Uint8Array} payload
 * @returns {Uint8Array}
 */
function buildRiffChunk(fourcc, payload) {
  const paddedLen = payload.length + (payload.length & 1);
  const chunk = new Uint8Array(8 + paddedLen);
  writeFourCC(chunk, 0, fourcc);
  writeUint32LE(chunk, 4, payload.length);
  chunk.set(payload, 8);
  return chunk;
}

/**
 * Assembles individual static WebP frames into an animated WebP container (VP8X + ANIM + ANMF).
 * @param {Array<{ webpBytes: Uint8Array, delayMs?: number }>} frames
 * @param {number} width
 * @param {number} height
 * @param {{ loopCount?: number }} [options={}]
 * @returns {Uint8Array}
 */
export function assembleAnimatedWebp(frames, width, height, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('NO_FRAMES');
  }
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const loopCount = Number.isInteger(options.loopCount) && options.loopCount >= 0 ? options.loopCount : 0;

  let anyAlpha = false;
  const anmfChunks = [];

  for (const frame of frames) {
    const { chunks, hasAlpha } = extractWebpFrameChunks(frame.webpBytes);
    if (hasAlpha) {
      anyAlpha = true;
    }
    const rawSubChunks = chunks.map((c) => buildRiffChunk(c.fourcc, c.payload));
    const frameBody = concatUint8Arrays(rawSubChunks);
    const delayMs = Math.max(WEBP_MIN_DELAY_MS, Math.round(Number(frame.delayMs) || 80));

    const anmfPayload = new Uint8Array(16 + frameBody.length);
    writeUint24LE(anmfPayload, 0, 0); // Frame X / 2
    writeUint24LE(anmfPayload, 3, 0); // Frame Y / 2
    writeUint24LE(anmfPayload, 6, w - 1);
    writeUint24LE(anmfPayload, 9, h - 1);
    writeUint24LE(anmfPayload, 12, delayMs);
    anmfPayload[15] = 0x03; // Blending=do not blend (bit 1), Disposal=background (bit 0)
    anmfPayload.set(frameBody, 16);
    anmfChunks.push(buildRiffChunk('ANMF', anmfPayload));
  }

  // VP8X chunk (10-byte payload)
  const vp8xPayload = new Uint8Array(10);
  vp8xPayload[0] = 0x02 | (anyAlpha ? 0x10 : 0x00); // ANIM bit + optional ALPHA bit
  writeUint24LE(vp8xPayload, 4, w - 1);
  writeUint24LE(vp8xPayload, 7, h - 1);
  const vp8xChunk = buildRiffChunk('VP8X', vp8xPayload);

  // ANIM chunk (6-byte payload: 4-byte BGRA background + 2-byte loop count)
  const animPayload = new Uint8Array(6);
  writeUint32LE(animPayload, 0, 0x00000000);
  writeUint16LE(animPayload, 4, loopCount);
  const animChunk = buildRiffChunk('ANIM', animPayload);

  const webpBody = concatUint8Arrays([vp8xChunk, animChunk, ...anmfChunks]);
  const riff = new Uint8Array(12 + webpBody.length);
  writeFourCC(riff, 0, 'RIFF');
  writeUint32LE(riff, 4, 4 + webpBody.length);
  writeFourCC(riff, 8, 'WEBP');
  riff.set(webpBody, 12);
  return riff;
}

/**
 * Builds one PNG chunk with 4-byte BE length, 4-byte type, data, and 4-byte BE CRC-32.
 * @param {string} type
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
function buildPngChunk(type, data) {
  const chunk = new Uint8Array(12 + data.length);
  writeUint32BE(chunk, 0, data.length);
  writeFourCC(chunk, 4, type);
  chunk.set(data, 8);
  const crc = computeCrc32(chunk, 4, 8 + data.length);
  writeUint32BE(chunk, 8 + data.length, crc);
  return chunk;
}

/**
 * Extracts IHDR and concatenated IDAT payload bytes from a standard PNG buffer.
 * @param {Uint8Array} pngBytes
 * @returns {{ ihdr: Uint8Array, idat: Uint8Array }}
 */
function parsePngFrameChunks(pngBytes) {
  if (!(pngBytes instanceof Uint8Array) || pngBytes.length < 33) {
    throw new Error('INVALID_PNG_FRAME');
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (pngBytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error('INVALID_PNG_FRAME');
    }
  }
  let ihdr = null;
  const idatParts = [];
  let offset = 8;
  while (offset + 12 <= pngBytes.length) {
    const length = readUint32BE(pngBytes, offset);
    const type = readFourCC(pngBytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBytes.length) {
      break;
    }
    if (type === 'IHDR') {
      ihdr = pngBytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(pngBytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!ihdr || idatParts.length === 0) {
    throw new Error('INVALID_PNG_FRAME');
  }
  return { ihdr, idat: concatUint8Arrays(idatParts) };
}

/**
 * Assembles individual static PNG frames into a looping APNG (IHDR + acTL + fcTL/IDAT/fdAT + IEND).
 * @param {Array<{ pngBytes: Uint8Array, delayMs?: number }>} frames
 * @param {number} width
 * @param {number} height
 * @param {{ loopCount?: number }} [options={}]
 * @returns {Uint8Array}
 */
export function assembleApng(frames, width, height, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('NO_FRAMES');
  }
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const loopCount = Number.isInteger(options.loopCount) && options.loopCount >= 0 ? options.loopCount : 0;

  const parsedFrames = frames.map((frame) => ({
    ...parsePngFrameChunks(frame.pngBytes),
    delayMs: Math.max(APNG_MIN_DELAY_MS, Math.round(Number(frame.delayMs) || 80))
  }));

  const parts = [PNG_SIGNATURE];
  parts.push(buildPngChunk('IHDR', parsedFrames[0].ihdr));

  // acTL chunk (8 bytes: num_frames, num_plays)
  const actlData = new Uint8Array(8);
  writeUint32BE(actlData, 0, parsedFrames.length);
  writeUint32BE(actlData, 4, loopCount);
  parts.push(buildPngChunk('acTL', actlData));

  let sequenceNumber = 0;
  for (let i = 0; i < parsedFrames.length; i += 1) {
    const frame = parsedFrames[i];
    const fctlData = new Uint8Array(26);
    writeUint32BE(fctlData, 0, sequenceNumber++);
    writeUint32BE(fctlData, 4, w);
    writeUint32BE(fctlData, 8, h);
    writeUint32BE(fctlData, 12, 0); // x_offset
    writeUint32BE(fctlData, 16, 0); // y_offset
    writeUint16BE(fctlData, 20, Math.min(65535, frame.delayMs)); // delay_num
    writeUint16BE(fctlData, 22, 1000); // delay_den
    fctlData[24] = 1; // APNG_DISPOSE_OP_BACKGROUND
    fctlData[25] = 0; // APNG_BLEND_OP_SOURCE
    parts.push(buildPngChunk('fcTL', fctlData));

    if (i === 0) {
      parts.push(buildPngChunk('IDAT', frame.idat));
    } else {
      const fdatData = new Uint8Array(4 + frame.idat.length);
      writeUint32BE(fdatData, 0, sequenceNumber++);
      fdatData.set(frame.idat, 4);
      parts.push(buildPngChunk('fdAT', fdatData));
    }
  }

  parts.push(buildPngChunk('IEND', new Uint8Array(0)));
  return concatUint8Arrays(parts);
}

/**
 * Compresses raw bytes into a zlib stream using the browser built-in CompressionStream('deflate').
 * @param {Uint8Array} rawBytes
 * @returns {Promise<Uint8Array>}
 */
async function deflateZlibBytes(rawBytes) {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  writer.write(rawBytes);
  writer.close();
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Encodes RGBA frames into a compact 8-bit indexed looping APNG (IHDR colorType=3 + PLTE + tRNS + acTL + fcTL/IDAT/fdAT + IEND).
 * Reduces Signal sticker size 4x-6x compared to 32-bit RGBA PNG while preserving full transparency.
 * @param {Array<{ rgba: Uint8Array | Uint8ClampedArray, delayMs?: number }>} frames
 * @param {number} width
 * @param {number} height
 * @param {{ loopCount?: number }} [options={}]
 * @returns {Promise<Uint8Array>}
 */
export async function assembleIndexedApng(frames, width, height, options = {}) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error('NO_FRAMES');
  }
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const loopCount = Number.isInteger(options.loopCount) && options.loopCount >= 0 ? options.loopCount : 0;

  const { palette, colorCount } = buildAdaptiveGifPalette(frames, w * h);
  const lutCache = new Int16Array(32768).fill(-1);

  const quantizedFrames = [];
  let anyTransparency = false;
  for (const frame of frames) {
    const { indices, hasTransparency } = quantizeRgbaToAdaptivePalette(
      frame.rgba,
      w,
      h,
      palette,
      colorCount,
      lutCache
    );
    if (hasTransparency) {
      anyTransparency = true;
    }
    const scanlines = new Uint8Array((w + 1) * h);
    for (let y = 0; y < h; y += 1) {
      const dstRow = y * (w + 1);
      scanlines[dstRow] = 0; // PNG filter type 0 (None)
      scanlines.set(indices.subarray(y * w, (y + 1) * w), dstRow + 1);
    }
    const compressed = await deflateZlibBytes(scanlines);
    quantizedFrames.push({
      idat: compressed,
      delayMs: Math.max(APNG_MIN_DELAY_MS, Math.round(Number(frame.delayMs) || 80))
    });
  }

  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, w);
  writeUint32BE(ihdr, 4, h);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 3; // indexed-color (PLTE)
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  const parts = [PNG_SIGNATURE, buildPngChunk('IHDR', ihdr), buildPngChunk('PLTE', palette)];
  if (anyTransparency) {
    const trns = new Uint8Array(256);
    trns.fill(0xff);
    trns[GIF_TRANSPARENT_INDEX] = 0x00;
    parts.push(buildPngChunk('tRNS', trns));
  }

  if (quantizedFrames.length === 1) {
    parts.push(buildPngChunk('IDAT', quantizedFrames[0].idat));
    parts.push(buildPngChunk('IEND', new Uint8Array(0)));
    return concatUint8Arrays(parts);
  }

  const actlData = new Uint8Array(8);
  writeUint32BE(actlData, 0, quantizedFrames.length);
  writeUint32BE(actlData, 4, loopCount);
  parts.push(buildPngChunk('acTL', actlData));

  let sequenceNumber = 0;
  for (let i = 0; i < quantizedFrames.length; i += 1) {
    const frame = quantizedFrames[i];
    const fctlData = new Uint8Array(26);
    writeUint32BE(fctlData, 0, sequenceNumber++);
    writeUint32BE(fctlData, 4, w);
    writeUint32BE(fctlData, 8, h);
    writeUint32BE(fctlData, 12, 0);
    writeUint32BE(fctlData, 16, 0);
    writeUint16BE(fctlData, 20, Math.min(65535, frame.delayMs));
    writeUint16BE(fctlData, 22, 1000);
    fctlData[24] = 1; // APNG_DISPOSE_OP_BACKGROUND
    fctlData[25] = 0; // APNG_BLEND_OP_SOURCE
    parts.push(buildPngChunk('fcTL', fctlData));

    if (i === 0) {
      parts.push(buildPngChunk('IDAT', frame.idat));
    } else {
      const fdatData = new Uint8Array(4 + frame.idat.length);
      writeUint32BE(fdatData, 0, sequenceNumber++);
      fdatData.set(frame.idat, 4);
      parts.push(buildPngChunk('fdAT', fdatData));
    }
  }

  parts.push(buildPngChunk('IEND', new Uint8Array(0)));
  return concatUint8Arrays(parts);
}
