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
import { readMp4DurationSec } from '../src/shared/mp4_duration.js';

const MVHD_V0_BODY_BYTES = 100;
const MVHD_V1_BODY_BYTES = 112;
const BOX_HEADER_BYTES = 8;

function box(type, ...payloads) {
  const total = BOX_HEADER_BYTES + payloads.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, total, false);
  for (let i = 0; i < 4; i += 1) {
    out[4 + i] = type.charCodeAt(i);
  }
  let offset = BOX_HEADER_BYTES;
  for (const part of payloads) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function mvhd({ version, timescale, duration }) {
  const body = new Uint8Array(version === 1 ? MVHD_V1_BODY_BYTES : MVHD_V0_BODY_BYTES);
  const view = new DataView(body.buffer);
  view.setUint8(0, version);
  if (version === 1) {
    view.setUint32(20, timescale, false);
    // Infinity stands for the all-ones "unknown" duration
    const unknown = duration === Infinity;
    view.setUint32(24, unknown ? 0xFFFFFFFF : Math.floor(duration / 0x100000000), false);
    view.setUint32(28, unknown ? 0xFFFFFFFF : duration >>> 0, false);
  } else {
    view.setUint32(12, timescale, false);
    view.setUint32(16, duration, false);
  }
  return box('mvhd', body);
}

function mp4With(mvhdBox) {
  return new Uint8Array([...box('ftyp', new Uint8Array(8)), ...box('moov', mvhdBox), ...box('mdat', new Uint8Array(4))]);
}

test('mvhd version 0 duration is read in seconds', () => {
  const file = mp4With(mvhd({ version: 0, timescale: 1000, duration: 90500 }));
  assert.equal(readMp4DurationSec(file), 90.5);
  assert.equal(readMp4DurationSec(file.buffer), 90.5);
});

test('mvhd version 1 duration above 32 bits is read in seconds', () => {
  const duration = 0x100000000 + 2000;
  assert.equal(readMp4DurationSec(mp4With(mvhd({ version: 1, timescale: 1000, duration }))), duration / 1000);
});

test('a fragmented file with a zero mvhd duration gives no hint', () => {
  assert.equal(readMp4DurationSec(mp4With(mvhd({ version: 0, timescale: 1000, duration: 0 }))), null);
  assert.equal(readMp4DurationSec(mp4With(mvhd({ version: 1, timescale: 1000, duration: 0 }))), null);
  assert.equal(readMp4DurationSec(mp4With(mvhd({ version: 0, timescale: 0, duration: 5 }))), null);
});

test('invalid, truncated or non-MP4 input never throws and gives no hint', () => {
  const good = mp4With(mvhd({ version: 0, timescale: 1000, duration: 5000 }));
  for (const input of [null, undefined, 'x', {}, new Uint8Array(0), new Uint8Array([0, 1, 2, 3]), new Uint8Array(64)]) {
    assert.equal(readMp4DurationSec(input), null);
  }
  for (let cut = 0; cut < good.byteLength; cut += 1) {
    assert.doesNotThrow(() => readMp4DurationSec(good.slice(0, cut)));
  }
  assert.equal(readMp4DurationSec(good.slice(0, 40)), null);
  const badSize = good.slice();
  new DataView(badSize.buffer).setUint32(0, 3, false);
  assert.equal(readMp4DurationSec(badSize), null);
});

test('a version 1 mvhd with the all-ones unknown duration gives no hint', () => {
  assert.equal(readMp4DurationSec(mp4With(mvhd({ version: 1, timescale: 1000, duration: Infinity }))), null);
});

test('a fragmented init that carries the presentation duration gives no hint (mvex present)', () => {
  const ftyp = box('ftyp', new Uint8Array(8));
  const mvexAfter = box('moov', mvhd({ version: 0, timescale: 1000, duration: 7200000 }), box('mvex', new Uint8Array(8)));
  assert.equal(readMp4DurationSec(new Uint8Array([...ftyp, ...mvexAfter])), null);
  const mvexFirst = box('moov', box('mvex', new Uint8Array(8)), mvhd({ version: 0, timescale: 1000, duration: 7200000 }));
  assert.equal(readMp4DurationSec(new Uint8Array([...ftyp, ...mvexFirst])), null);
});

test('a 64-bit largesize box and a size-0 box are walked', () => {
  const mvhdBox = mvhd({ version: 0, timescale: 1000, duration: 42000 });
  const largeHeaderBytes = 16;
  const large = new Uint8Array(largeHeaderBytes + mvhdBox.byteLength);
  const largeView = new DataView(large.buffer);
  largeView.setUint32(0, 1, false);
  large.set([0x6D, 0x6F, 0x6F, 0x76], 4);
  largeView.setUint32(8, 0, false);
  largeView.setUint32(12, large.byteLength, false);
  large.set(mvhdBox, largeHeaderBytes);
  assert.equal(readMp4DurationSec(new Uint8Array([...box('ftyp', new Uint8Array(8)), ...large])), 42);

  const toEnd = box('moov', mvhdBox);
  new DataView(toEnd.buffer).setUint32(0, 0, false);
  assert.equal(readMp4DurationSec(new Uint8Array([...box('ftyp', new Uint8Array(8)), ...toEnd])), 42);
});
