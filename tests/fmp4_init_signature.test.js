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
import { buildIsoBox } from '../src/shared/fmp4_muxer.js';
import { computeInitSignature, sameInitSignature } from '../src/shared/fmp4_init_signature.js';

const FULL_BOX_HEADER_BYTES = 4;
const HDLR_RESERVED_BYTES = 12;
const WEBM_EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01];

function ascii(text) {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

function u32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function mdhdBox(timescale, version = 0) {
  // version/flags, creation, modification, timescale, duration, language, pre_defined
  const times = version === 1
    ? concat(new Uint8Array(16), u32(timescale), new Uint8Array(8))
    : concat(new Uint8Array(8), u32(timescale), new Uint8Array(4));
  return buildIsoBox('mdhd', [Uint8Array.of(version, 0, 0, 0), times, new Uint8Array(4)]);
}

function hdlrBox(handler) {
  return buildIsoBox('hdlr', [new Uint8Array(FULL_BOX_HEADER_BYTES + 4), ascii(handler), new Uint8Array(HDLR_RESERVED_BYTES + 1)]);
}

function stsdBox(sampleEntryBytes) {
  return buildIsoBox('stsd', [new Uint8Array(FULL_BOX_HEADER_BYTES), u32(1), sampleEntryBytes]);
}

function trakBox({ handler = 'vide', timescale = 90000, entry = ascii('avc1-config-A'), mdhdVersion = 0 } = {}) {
  const stbl = buildIsoBox('stbl', [stsdBox(entry)]);
  const minf = buildIsoBox('minf', [stbl]);
  const mdia = buildIsoBox('mdia', [mdhdBox(timescale, mdhdVersion), hdlrBox(handler), minf]);
  return buildIsoBox('trak', [buildIsoBox('tkhd', [new Uint8Array(84)]), mdia]);
}

function initSegment(traks, { prefix = [buildIsoBox('ftyp', [ascii('isom'), new Uint8Array(4)])] } = {}) {
  return concat(...prefix, buildIsoBox('moov', [buildIsoBox('mvhd', [new Uint8Array(100)]), ...traks]));
}

test('computeInitSignature is stable for the same init and independent of the bytes container', () => {
  const init = initSegment([trakBox()]);
  const first = computeInitSignature(init);
  assert.equal(typeof first, 'string');
  assert.ok(first.length > 0);
  assert.equal(computeInitSignature(init), first);
  assert.equal(computeInitSignature(init.slice().buffer), first);
  assert.equal(computeInitSignature(initSegment([trakBox()])), first);
});

test('the same codec with another timescale gives another signature', () => {
  const a = computeInitSignature(initSegment([trakBox({ timescale: 90000 })]));
  const b = computeInitSignature(initSegment([trakBox({ timescale: 48000 })]));
  assert.notEqual(a, b);
});

test('different stsd bytes give another signature', () => {
  const a = computeInitSignature(initSegment([trakBox({ entry: ascii('avc1-config-A') })]));
  const b = computeInitSignature(initSegment([trakBox({ entry: ascii('avc1-config-B') })]));
  assert.notEqual(a, b);
});

test('a different handler type gives another signature', () => {
  const a = computeInitSignature(initSegment([trakBox({ handler: 'vide' })]));
  const b = computeInitSignature(initSegment([trakBox({ handler: 'soun' })]));
  assert.notEqual(a, b);
});

test('mdhd version 1 timescales are read at their own offset', () => {
  const v0 = computeInitSignature(initSegment([trakBox({ timescale: 12800, mdhdVersion: 0 })]));
  const v1 = computeInitSignature(initSegment([trakBox({ timescale: 12800, mdhdVersion: 1 })]));
  const other = computeInitSignature(initSegment([trakBox({ timescale: 24000, mdhdVersion: 1 })]));
  assert.equal(v0, v1);
  assert.notEqual(v1, other);
});

test('every trak contributes, in order', () => {
  const video = trakBox({ handler: 'vide' });
  const audio = trakBox({ handler: 'soun', timescale: 44100, entry: ascii('mp4a-config') });
  const both = computeInitSignature(initSegment([video, audio]));
  const swapped = computeInitSignature(initSegment([audio, video]));
  const videoOnly = computeInitSignature(initSegment([video]));
  assert.ok(both);
  assert.notEqual(both, swapped);
  assert.notEqual(both, videoOnly);
});

test('boxes with a 64-bit size are walked', () => {
  const trak = trakBox();
  const moovPayload = concat(buildIsoBox('mvhd', [new Uint8Array(100)]), trak);
  const largeSize = new Uint8Array(8);
  new DataView(largeSize.buffer).setUint32(4, 16 + moovPayload.byteLength, false);
  const largeMoov = concat(u32(1), ascii('moov'), largeSize, moovPayload);
  const ftyp = buildIsoBox('ftyp', [ascii('isom'), new Uint8Array(4)]);
  assert.equal(computeInitSignature(concat(ftyp, largeMoov)), computeInitSignature(initSegment([trak])));
});

test('truncated, garbage and empty input return null', () => {
  const init = initSegment([trakBox()]);
  assert.equal(computeInitSignature(init.subarray(0, init.byteLength - 5)), null);
  assert.equal(computeInitSignature(init.subarray(0, 12)), null);
  assert.equal(computeInitSignature(new Uint8Array(0)), null);
  assert.equal(computeInitSignature(Uint8Array.from({ length: 64 }, (_, i) => (i * 37 + 11) & 0xff)), null);
  assert.equal(computeInitSignature(null), null);
  assert.equal(computeInitSignature('moov'), null);
});

test('zero and out-of-range box sizes return null without looping', () => {
  const zeroSize = concat(u32(0), ascii('moov'), new Uint8Array(32));
  const tinySize = concat(u32(4), ascii('moov'), new Uint8Array(32));
  const hugeSize = concat(u32(0xffffff00), ascii('moov'), new Uint8Array(32));
  const zeroChild = concat(u32(8 + 8), ascii('moov'), u32(0), ascii('trak'));
  const hugeLarge = concat(u32(1), ascii('moov'), Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0), new Uint8Array(16));
  for (const bytes of [zeroSize, tinySize, hugeSize, zeroChild, hugeLarge]) {
    assert.equal(computeInitSignature(bytes), null);
  }
});

test('an init without any trak or without stsd returns null', () => {
  assert.equal(computeInitSignature(initSegment([])), null);
  const noStsd = buildIsoBox('trak', [buildIsoBox('mdia', [mdhdBox(1000), hdlrBox('vide')])]);
  assert.equal(computeInitSignature(initSegment([noStsd])), null);
});

test('WebM bytes return null', () => {
  assert.equal(computeInitSignature(Uint8Array.from(WEBM_EBML_MAGIC)), null);
  assert.equal(computeInitSignature(Uint8Array.from([...WEBM_EBML_MAGIC, ...new Array(64).fill(0)])), null);
});

test('sameInitSignature is true only for two equal non-null signatures', () => {
  const a = computeInitSignature(initSegment([trakBox()]));
  const same = computeInitSignature(initSegment([trakBox()]));
  const other = computeInitSignature(initSegment([trakBox({ timescale: 1000 })]));
  assert.equal(sameInitSignature(a, same), true);
  assert.equal(sameInitSignature(a, other), false);
  assert.equal(sameInitSignature(a, null), false);
  assert.equal(sameInitSignature(null, a), false);
});

test('unknown signatures compare as different unless the bytes are identical', () => {
  const webmA = Uint8Array.from(WEBM_EBML_MAGIC);
  const webmB = Uint8Array.from(WEBM_EBML_MAGIC);
  const webmC = Uint8Array.from([...WEBM_EBML_MAGIC, 0]);
  assert.equal(sameInitSignature(null, null), false);
  assert.equal(sameInitSignature(null, null, webmA, webmC), false);
  assert.equal(sameInitSignature(null, null, webmA, webmB), true);
  assert.equal(sameInitSignature(null, null, webmA.buffer.slice(0), webmB), true);
  assert.equal(sameInitSignature(null, null, new Uint8Array(0), new Uint8Array(0)), false);
  assert.equal(sameInitSignature(null, null, webmA, null), false);
});
