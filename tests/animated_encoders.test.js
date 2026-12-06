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

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANIMATED_EXPORT_PRESETS,
  ANIMATED_FIT_MODES
} from '../src/config/constants.js';
import {
  assembleAnimatedWebp,
  assembleApng,
  assembleIndexedApng,
  buildAdaptiveGifPalette,
  computeCrc32,
  encodeGif
} from '../src/shared/animated_encoders.js';
import { crc32 } from '../src/shared/zip_builder.js';
import {
  computeCanvasLayout,
  resolvePresetSpec
} from '../src/offscreen/animated_processor.js';

function ascii(bytes, start, len) {
  return String.fromCharCode(...bytes.subarray(start, start + len));
}

function buildMinimalWebpFrame(fourcc = 'VP8L', payloadBytes = [0x2f, 0x00, 0x00, 0x00, 0x00]) {
  const payload = new Uint8Array(payloadBytes);
  const paddedLen = payload.length + (payload.length & 1);
  const out = new Uint8Array(12 + 8 + paddedLen);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  const riffSize = 4 + 8 + paddedLen;
  out[4] = riffSize & 0xff;
  out[5] = (riffSize >>> 8) & 0xff;
  out[6] = (riffSize >>> 16) & 0xff;
  out[7] = (riffSize >>> 24) & 0xff;
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  for (let i = 0; i < 4; i += 1) {
    out[12 + i] = fourcc.charCodeAt(i);
  }
  out[16] = payload.length & 0xff;
  out[17] = (payload.length >>> 8) & 0xff;
  out[18] = (payload.length >>> 16) & 0xff;
  out[19] = (payload.length >>> 24) & 0xff;
  out.set(payload, 20);
  return out;
}

function buildMinimalPngFrame(width = 4, height = 4, idatPayload = [0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]) {
  const makeChunk = (type, data) => {
    const buf = new Uint8Array(12 + data.length);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i += 1) {
      buf[4 + i] = type.charCodeAt(i);
    }
    buf.set(data, 8);
    dv.setUint32(8 + data.length, computeCrc32(buf, 4, 8 + data.length), false);
    return buf;
  };
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const chunks = [
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', new Uint8Array(idatPayload)),
    makeChunk('IEND', new Uint8Array(0))
  ];
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return merged;
}

test('encodeGif outputs valid looping GIF89a with NETSCAPE2.0 and transparency support', () => {
  const w = 4;
  const h = 4;
  const frame1 = new Uint8Array(w * h * 4);
  const frame2 = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    frame1[i * 4] = 255;
    frame1[i * 4 + 3] = 255;
    frame2[i * 4 + 2] = 255;
    frame2[i * 4 + 3] = i === 0 ? 0 : 255; // transparent corner pixel
  }
  const gif = encodeGif(
    [{ rgba: frame1, delayMs: 80 }, { rgba: frame2, delayMs: 120 }],
    w,
    h,
    { loopCount: 0 }
  );
  assert.equal(ascii(gif, 0, 6), 'GIF89a');
  assert.equal(gif[gif.length - 1], 0x3b);
  const fullText = Buffer.from(gif).toString('latin1');
  assert.ok(fullText.includes('NETSCAPE2.0'));
  assert.throws(() => encodeGif([], w, h), /NO_FRAMES/);
});

test('assembleAnimatedWebp wraps static WebP frames into RIFF WEBP VP8X + ANIM + ANMF', () => {
  const f1 = buildMinimalWebpFrame('VP8L', [0x2f, 0x01, 0x02, 0x03, 0x04]);
  const f2 = buildMinimalWebpFrame('VP8 ', [0x10, 0x20, 0x30, 0x40]);
  const webp = assembleAnimatedWebp(
    [{ webpBytes: f1, delayMs: 83 }, { webpBytes: f2, delayMs: 83 }],
    512,
    512,
    { loopCount: 0 }
  );
  assert.equal(ascii(webp, 0, 4), 'RIFF');
  assert.equal(ascii(webp, 8, 4), 'WEBP');
  assert.equal(ascii(webp, 12, 4), 'VP8X');
  // VP8X flags should have ANIM (0x02) + ALPHA (0x10)
  assert.equal(webp[20] & 0x12, 0x12);
  const bodyStr = Buffer.from(webp).toString('latin1');
  assert.ok(bodyStr.includes('ANIM'));
  assert.equal(bodyStr.split('ANMF').length - 1, 2);
  assert.throws(() => assembleAnimatedWebp([{ webpBytes: new Uint8Array(8) }], 10, 10), /INVALID_WEBP_FRAME/);
});

test('assembleApng builds valid APNG with IHDR, acTL, fcTL, IDAT, fdAT, and valid CRCs', () => {
  const p1 = buildMinimalPngFrame(16, 16, [0x01, 0x02, 0x03]);
  const p2 = buildMinimalPngFrame(16, 16, [0x04, 0x05, 0x06, 0x07]);
  const apng = assembleApng(
    [{ pngBytes: p1, delayMs: 100 }, { pngBytes: p2, delayMs: 100 }],
    16,
    16,
    { loopCount: 0 }
  );
  assert.deepEqual(Array.from(apng.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const chunkTypes = [];
  const dv = new DataView(apng.buffer, apng.byteOffset, apng.byteLength);
  let offset = 8;
  while (offset + 12 <= apng.length) {
    const len = dv.getUint32(offset, false);
    const type = ascii(apng, offset + 4, 4);
    const expectedCrc = computeCrc32(apng, offset + 4, offset + 8 + len);
    const actualCrc = dv.getUint32(offset + 8 + len, false);
    assert.equal(actualCrc, expectedCrc, `CRC mismatch on chunk ${type}`);
    chunkTypes.push(type);
    offset += 12 + len;
  }
  assert.deepEqual(chunkTypes, ['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'IEND']);
});

test('computeCanvasLayout enforces WhatsApp 512x512 exact square, Signal 16px padding, and GIF aspect ratio', () => {
  const waSpec = resolvePresetSpec(ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER);
  const waLayout = computeCanvasLayout(1920, 1080, waSpec, 1);
  assert.equal(waLayout.canvasWidth, 512);
  assert.equal(waLayout.canvasHeight, 512);
  assert.equal(waLayout.drawW, 512);
  assert.equal(waLayout.drawH, 288);
  assert.equal(waLayout.drawY, 112);

  const sigSpec = resolvePresetSpec(ANIMATED_EXPORT_PRESETS.SIGNAL_STICKER);
  const sigLayout = computeCanvasLayout(1000, 1000, sigSpec, 1);
  assert.equal(sigLayout.canvasWidth, 512);
  assert.equal(sigLayout.canvasHeight, 512);
  assert.equal(sigLayout.drawW, 480);
  assert.equal(sigLayout.drawH, 480);
  assert.equal(sigLayout.drawX, 16);
  assert.equal(sigLayout.drawY, 16);

  const gifSpec = resolvePresetSpec(ANIMATED_EXPORT_PRESETS.GIF);
  const gifLayout = computeCanvasLayout(1280, 720, gifSpec, 1);
  assert.equal(gifLayout.canvasWidth, 480);
  assert.equal(gifLayout.canvasHeight, 270);

  const waCover = computeCanvasLayout(1920, 1080, waSpec, 1, ANIMATED_FIT_MODES.COVER);
  assert.equal(waCover.canvasWidth, 512);
  assert.equal(waCover.canvasHeight, 512);
  assert.equal(waCover.srcW, 1080);
  assert.equal(waCover.srcH, 1080);
  assert.equal(waCover.srcX, 420);
  assert.equal(waCover.drawW, 512);
  assert.equal(waCover.drawH, 512);

  const sigCover = computeCanvasLayout(1920, 1080, sigSpec, 1, ANIMATED_FIT_MODES.COVER);
  assert.equal(sigCover.canvasWidth, 512);
  assert.equal(sigCover.drawX, 16);
  assert.equal(sigCover.drawY, 16);
  assert.equal(sigCover.drawW, 480);
  assert.equal(sigCover.drawH, 480);
});

test('buildAdaptiveGifPalette extracts dominant colors via median-cut quantization', () => {
  const rgba = new Uint8Array(16 * 4);
  for (let i = 0; i < 8; i += 1) {
    rgba[i * 4] = 220;
    rgba[i * 4 + 1] = 40;
    rgba[i * 4 + 2] = 20;
    rgba[i * 4 + 3] = 255;
  }
  for (let i = 8; i < 16; i += 1) {
    rgba[i * 4] = 10;
    rgba[i * 4 + 1] = 180;
    rgba[i * 4 + 2] = 240;
    rgba[i * 4 + 3] = 255;
  }
  const { palette, colorCount } = buildAdaptiveGifPalette([{ rgba }], 16);
  assert.equal(palette.length, 256 * 3);
  assert.ok(colorCount >= 2);
});

test('assembleIndexedApng builds compact 8-bit indexed APNG with PLTE, tRNS, acTL, fcTL, IDAT, and fdAT', async () => {
  const frame1 = new Uint8Array(4 * 4 * 4);
  const frame2 = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i += 1) {
    frame1[i * 4] = i < 8 ? 220 : 0;
    frame1[i * 4 + 1] = i < 8 ? 50 : 0;
    frame1[i * 4 + 2] = i < 8 ? 30 : 0;
    frame1[i * 4 + 3] = i < 8 ? 255 : 0;
    frame2[i * 4] = 30;
    frame2[i * 4 + 1] = 180;
    frame2[i * 4 + 2] = 240;
    frame2[i * 4 + 3] = 255;
  }
  const apng = await assembleIndexedApng(
    [{ rgba: frame1, delayMs: 100 }, { rgba: frame2, delayMs: 100 }],
    4,
    4,
    { loopCount: 0 }
  );
  assert.equal(apng[0], 0x89);
  assert.equal(apng[1], 0x50);
  const view = new DataView(apng.buffer, apng.byteOffset, apng.byteLength);
  const chunkTypes = [];
  let offset = 8;
  while (offset + 12 <= apng.length) {
    const len = view.getUint32(offset, false);
    const type = String.fromCharCode(apng[offset + 4], apng[offset + 5], apng[offset + 6], apng[offset + 7]);
    chunkTypes.push(type);
    offset += 12 + len;
  }
  assert.deepEqual(chunkTypes, ['IHDR', 'PLTE', 'tRNS', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'IEND']);
});

function readPngChunks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset, false);
    const type = ascii(bytes, offset + 4, 4);
    chunks.push({
      type,
      len,
      dataStart: offset + 8,
      storedCrc: view.getUint32(offset + 8 + len, false),
      expectedCrc: crc32(bytes.subarray(offset + 4, offset + 8 + len))
    });
    offset += 12 + len;
  }
  assert.equal(offset, bytes.length, 'chunks must exactly cover the file');
  return { chunks, view };
}

function assertValidPngStructure(bytes, width, height, colorType) {
  assert.deepEqual(Array.from(bytes.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const { chunks, view } = readPngChunks(bytes);
  for (const chunk of chunks) {
    assert.equal(chunk.storedCrc, chunk.expectedCrc, `CRC mismatch on chunk ${chunk.type}`);
  }
  const ihdr = chunks[0];
  assert.equal(ihdr.type, 'IHDR');
  assert.equal(ihdr.len, 13);
  assert.equal(view.getUint32(ihdr.dataStart, false), width);
  assert.equal(view.getUint32(ihdr.dataStart + 4, false), height);
  assert.equal(bytes[ihdr.dataStart + 8], 8, 'bit depth');
  assert.equal(bytes[ihdr.dataStart + 9], colorType, 'colour type');
  const actl = chunks.find((c) => c.type === 'acTL');
  assert.ok(actl, 'acTL present');
  return {
    chunks,
    numFrames: view.getUint32(actl.dataStart, false),
    fctlCount: chunks.filter((c) => c.type === 'fcTL').length
  };
}

test('assembleApng writes PNG signature, RGBA IHDR, valid CRCs and matching acTL num_frames and fcTL count', () => {
  const frames = [
    { pngBytes: buildMinimalPngFrame(16, 16, [0x01, 0x02, 0x03]), delayMs: 100 },
    { pngBytes: buildMinimalPngFrame(16, 16, [0x04, 0x05]), delayMs: 100 },
    { pngBytes: buildMinimalPngFrame(16, 16, [0x06]), delayMs: 100 }
  ];
  const apng = assembleApng(frames, 16, 16, { loopCount: 0 });
  const info = assertValidPngStructure(apng, 16, 16, 6);
  assert.equal(info.numFrames, 3);
  assert.equal(info.fctlCount, 3);
});

test('assembleIndexedApng writes indexed IHDR, valid CRCs and matching acTL num_frames and fcTL count', async () => {
  const makeFrame = (r, g, b) => {
    const rgba = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i += 1) {
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = 255;
    }
    return rgba;
  };
  const apng = await assembleIndexedApng(
    [
      { rgba: makeFrame(200, 20, 20), delayMs: 100 },
      { rgba: makeFrame(20, 200, 20), delayMs: 100 },
      { rgba: makeFrame(20, 20, 200), delayMs: 100 }
    ],
    4,
    4,
    { loopCount: 0 }
  );
  const info = assertValidPngStructure(apng, 4, 4, 3);
  assert.equal(info.numFrames, 3);
  assert.equal(info.fctlCount, 3);
  assert.ok(info.chunks.some((c) => c.type === 'PLTE'));
});

test('encodeGif palette size is a power of two within 2..256 and header fields match the canvas', () => {
  const w = 4;
  const h = 4;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = (i * 16) & 0xff;
    rgba[i * 4 + 1] = (255 - i * 8) & 0xff;
    rgba[i * 4 + 2] = (i * 4) & 0xff;
    rgba[i * 4 + 3] = 255;
  }
  const gif = encodeGif([{ rgba, delayMs: 100 }], w, h, { loopCount: 0 });
  assert.equal(ascii(gif, 0, 6), 'GIF89a');
  const view = new DataView(gif.buffer, gif.byteOffset, gif.byteLength);
  assert.equal(view.getUint16(6, true), w);
  assert.equal(view.getUint16(8, true), h);
  const packed = gif[10];
  assert.ok((packed & 0x80) !== 0, 'global colour table flag');
  const paletteSize = 2 ** ((packed & 0x07) + 1);
  assert.ok(paletteSize >= 2 && paletteSize <= 256);
  assert.equal(paletteSize & (paletteSize - 1), 0, 'power of two');
  // Header (13) + global colour table must fit before the trailer
  assert.ok(gif.length > 13 + paletteSize * 3);
  const { palette } = buildAdaptiveGifPalette([{ rgba }], 16);
  assert.equal(palette.length % 3, 0);
  assert.ok(palette.length / 3 <= 256);
});

test('assembleAnimatedWebp has consistent RIFF size, VP8X canvas, ANIM chunk and one ANMF per frame', () => {
  const frames = [
    { webpBytes: buildMinimalWebpFrame('VP8L', [0x2f, 0x01, 0x02, 0x03, 0x04]), delayMs: 80 },
    { webpBytes: buildMinimalWebpFrame('VP8 ', [0x10, 0x20, 0x30, 0x40]), delayMs: 80 },
    { webpBytes: buildMinimalWebpFrame('VP8L', [0x2f, 0x05, 0x06, 0x07, 0x08]), delayMs: 80 }
  ];
  const webp = assembleAnimatedWebp(frames, 320, 200, { loopCount: 0 });
  const view = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  assert.equal(ascii(webp, 0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), webp.length - 8, 'RIFF size covers the rest of the file');
  assert.equal(ascii(webp, 8, 4), 'WEBP');
  assert.equal(ascii(webp, 12, 4), 'VP8X');
  // VP8X canvas width and height are stored minus one in 24 bits
  const canvasW = (webp[24] | (webp[25] << 8) | (webp[26] << 16)) + 1;
  const canvasH = (webp[27] | (webp[28] << 8) | (webp[29] << 16)) + 1;
  assert.equal(canvasW, 320);
  assert.equal(canvasH, 200);
  const fourccs = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    fourccs.push(ascii(webp, offset, 4));
    const len = view.getUint32(offset + 4, true);
    offset += 8 + len + (len & 1);
  }
  assert.equal(offset, webp.length, 'top-level chunks exactly cover the file');
  assert.deepEqual(fourccs, ['VP8X', 'ANIM', 'ANMF', 'ANMF', 'ANMF']);
});
