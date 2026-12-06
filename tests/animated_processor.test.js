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

const {
  convertSourceBlobToAnimated,
  downscaleDecodedFrames,
  subsampleDecodedFrames
} = await import('../src/offscreen/animated_processor.js');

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

/** HTML MediaError codes used by the fake video elements below. */
const MEDIA_ERR_DECODE = 3;
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;
/** GIF preset ladder: 3 scales x 3 fps x 1 quality for a video, 3 x 1 x 1 for a single frame. */
const GIF_VIDEO_ENCODE_STEPS = 9;
const GIF_STATIC_ENCODE_STEPS = 3;
const GIF_DEFAULT_FPS = 12;

function makeFakeCanvas() {
  const canvas = { width: 0, height: 0 };
  canvas.getContext = () => ({
    clearRect: () => {},
    drawImage: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(canvas.width * canvas.height * 4) })
  });
  return canvas;
}

/**
 * Installs a fake document whose <video> either loads (duration in seconds, seeks fire 'seeked')
 * or fails with the given MediaError.
 * @param {{ durationSec?: number, mediaError?: object | null }} options
 * @returns {() => void} restore function
 */
function installFakeVideoDocument({ durationSec = 1, mediaError = null } = {}) {
  const previous = globalThis.document;
  globalThis.document = {
    createElement: (tag) => {
      if (tag !== 'video') {
        return makeFakeCanvas();
      }
      const listeners = {};
      let currentTime = 0;
      const video = {
        duration: durationSec,
        videoWidth: 32,
        videoHeight: 24,
        error: null,
        addEventListener: (name, fn) => { listeners[name] = fn; },
        removeEventListener: (name) => { delete listeners[name]; },
        removeAttribute: () => {},
        pause: () => {},
        load: () => {},
        get currentTime() { return currentTime; },
        set currentTime(value) {
          currentTime = value;
          queueMicrotask(() => { if (listeners.seeked) { listeners.seeked(); } });
        },
        set src(_value) {
          queueMicrotask(() => {
            if (mediaError) {
              video.error = mediaError;
              if (listeners.error) { listeners.error(); }
            } else if (listeners.loadeddata) {
              listeners.loadeddata();
            }
          });
        }
      };
      return video;
    }
  };
  return () => {
    globalThis.document = previous;
  };
}

test('an undecodable video source (MEDIA_ERR_SRC_NOT_SUPPORTED) maps to ANIMATED_SOURCE_UNAVAILABLE', async () => {
  const withConstant = installFakeVideoDocument({
    mediaError: { code: MEDIA_ERR_SRC_NOT_SUPPORTED, MEDIA_ERR_SRC_NOT_SUPPORTED }
  });
  try {
    await assert.rejects(
      convertSourceBlobToAnimated(new Blob([new Uint8Array([1])], { type: 'video/mp4' }), 'gif'),
      { message: 'ANIMATED_SOURCE_UNAVAILABLE' }
    );
  } finally {
    withConstant();
  }

  const withoutConstant = installFakeVideoDocument({ mediaError: { code: MEDIA_ERR_SRC_NOT_SUPPORTED } });
  try {
    await assert.rejects(
      convertSourceBlobToAnimated(new Blob([new Uint8Array([1])], { type: 'video/webm' }), 'gif'),
      { message: 'ANIMATED_SOURCE_UNAVAILABLE' }
    );
  } finally {
    withoutConstant();
  }
});

test('other video errors still fail with ANIMATED_CONVERT_FAILED', async () => {
  const restoreDecode = installFakeVideoDocument({
    mediaError: { code: MEDIA_ERR_DECODE, MEDIA_ERR_SRC_NOT_SUPPORTED }
  });
  try {
    await assert.rejects(
      convertSourceBlobToAnimated(new Blob([new Uint8Array([1])], { type: 'video/mp4' }), 'gif'),
      { message: 'ANIMATED_CONVERT_FAILED' }
    );
  } finally {
    restoreDecode();
  }

  const restoreNoError = installFakeVideoDocument({ mediaError: {} });
  try {
    await assert.rejects(
      convertSourceBlobToAnimated(new Blob([new Uint8Array([1])], { type: 'video/mp4' }), 'gif'),
      { message: 'ANIMATED_CONVERT_FAILED' }
    );
  } finally {
    restoreNoError();
  }
});

test('video decode reports one progress step per sampled frame before the encode steps, monotonically', async () => {
  const restore = installFakeVideoDocument({ durationSec: 1 });
  const events = [];
  try {
    const result = await convertSourceBlobToAnimated(
      new Blob([new Uint8Array([1])], { type: 'video/mp4' }),
      'gif',
      { onProgress: (done, total) => events.push({ done, total }) }
    );
    assert.equal(result.ext, 'gif');
    const frameCount = GIF_DEFAULT_FPS;
    assert.equal(result.frameCount, frameCount);
    const expectedTotal = frameCount + GIF_VIDEO_ENCODE_STEPS;
    assert.ok(events.every((event) => event.total === expectedTotal), JSON.stringify(events));
    // Decode steps 1..frameCount, then the first encode step (under the byte limit) ends the job.
    assert.deepEqual(events.map((event) => event.done), Array.from({ length: frameCount + 1 }, (_, i) => i + 1));
  } finally {
    restore();
  }
});

test('a static image reports its decode as a single step ahead of the encode steps', async () => {
  const restoreDocument = installFakeVideoDocument();
  const previousImage = globalThis.Image;
  globalThis.Image = class {
    constructor() {
      this.naturalWidth = 20;
      this.naturalHeight = 10;
      this.onload = null;
      this.onerror = null;
    }

    set src(_value) {
      queueMicrotask(() => { if (this.onload) { this.onload(); } });
    }
  };
  const events = [];
  try {
    const result = await convertSourceBlobToAnimated(
      new Blob([new Uint8Array([1])], { type: 'image/png' }),
      'gif',
      { onProgress: (done, total) => events.push({ done, total }) }
    );
    assert.equal(result.frameCount, 1);
    const expectedTotal = 1 + GIF_STATIC_ENCODE_STEPS;
    assert.deepEqual(events, [{ done: 1, total: expectedTotal }, { done: 2, total: expectedTotal }]);
  } finally {
    globalThis.Image = previousImage;
    restoreDocument();
  }
});
