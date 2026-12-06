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

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

const prevDocument = globalThis.document;
const createdCanvases = [];

before(() => {
  globalThis.document = {
    createElement: (tag) => {
      assert.equal(tag, 'canvas');
      const draws = [];
      const canvas = {
        width: 0,
        height: 0,
        draws,
        getContext: () => ({
          clearRect: () => {},
          drawImage: (...args) => draws.push(args)
        })
      };
      createdCanvases.push(canvas);
      return canvas;
    }
  };
});

after(() => {
  globalThis.document = prevDocument;
});

const { downscaleDecodedFrames, subsampleDecodedFrames } = await import('../src/offscreen/animated_processor.js');

const BASE_FRAME_MS = 83;
const BASE_FRAME_COUNT = 120;

function makeDecoded(delays) {
  return {
    frames: delays.map((delayMs, i) => ({ canvas: { id: i }, delayMs })),
    width: 512,
    height: 512,
    durationSec: delays.reduce((a, b) => a + b, 0) / 1000
  };
}

function totalDelay(decoded) {
  return decoded.frames.reduce((sum, f) => sum + f.delayMs, 0);
}

test('subsampleDecodedFrames tracks the WhatsApp fps ladder on 83 ms base frames', () => {
  const base = makeDecoded(new Array(BASE_FRAME_COUNT).fill(BASE_FRAME_MS));
  const durationSec = totalDelay(base) / 1000;
  const counts = [12, 10, 8, 6].map((fps) => subsampleDecodedFrames(base, fps).frames.length);

  assert.equal(new Set(counts).size, counts.length, `distinct counts expected, got ${counts}`);
  const targets = [12, 10, 8, 6];
  counts.forEach((count, i) => {
    const effectiveFps = count / durationSec;
    assert.ok(
      Math.abs(effectiveFps - targets[i]) <= 1,
      `target ${targets[i]} fps produced ${effectiveFps.toFixed(2)} fps`
    );
  });
});

test('subsampleDecodedFrames preserves total duration and chains delays to the next kept frame', () => {
  const base = makeDecoded(new Array(BASE_FRAME_COUNT).fill(BASE_FRAME_MS));
  for (const fps of [10, 8, 6, 4]) {
    const out = subsampleDecodedFrames(base, fps);
    assert.equal(totalDelay(out), totalDelay(base), `duration preserved at ${fps} fps`);
    assert.equal(out.frames[0].canvas.id, 0, 'first frame always kept');
    assert.ok(out.frames.every((f) => f.delayMs > 0));
  }
});

test('subsampleDecodedFrames handles variable-delay sources', () => {
  const delays = [40, 40, 400, 40, 40, 40, 40, 700, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20];
  const base = makeDecoded(delays);
  const out = subsampleDecodedFrames(base, 6);
  assert.equal(totalDelay(out), totalDelay(base));
  assert.ok(out.frames.length < base.frames.length);
  // A long frame must stay on screen for its full length rather than being merged away.
  const ids = out.frames.map((f) => f.canvas.id);
  assert.ok(ids.includes(2));
  assert.ok(out.frames.find((f) => f.canvas.id === 2).delayMs >= 400);
});

test('subsampleDecodedFrames returns single-frame or empty inputs unchanged', () => {
  const single = makeDecoded([100]);
  assert.equal(subsampleDecodedFrames(single, 6), single);
  assert.equal(subsampleDecodedFrames(null, 6), null);
});

test('downscaleDecodedFrames scales every frame, keeps delays, and no-ops near factor 1', () => {
  const base = makeDecoded([80, 120, 80]);
  assert.equal(downscaleDecodedFrames(base, 1), base);

  const canvasesBefore = createdCanvases.length;
  const scaled = downscaleDecodedFrames(base, 0.5);
  assert.equal(createdCanvases.length - canvasesBefore, 3);
  assert.equal(scaled.width, 256);
  assert.equal(scaled.height, 256);
  assert.deepEqual(scaled.frames.map((f) => f.delayMs), [80, 120, 80]);
  assert.equal(scaled.durationSec, base.durationSec);
  const lastCanvas = scaled.frames[0].canvas;
  assert.equal(lastCanvas.width, 256);
  assert.deepEqual(lastCanvas.draws[0].slice(1), [0, 0, 512, 512, 0, 0, 256, 256]);

  const tiny = downscaleDecodedFrames(makeDecoded([80, 80]), 0.01);
  assert.equal(tiny.width, 16, 'clamped to the minimum canvas size');
});
