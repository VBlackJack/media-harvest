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
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { transmuxTsSegmentsToMp4, transmuxTsSegmentsToMp4Parts } from '../src/shared/ts_transmuxer.js';
import { loadMuxjs } from './live_media_fixtures.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('transmuxTsSegmentsToMp4 concatenates single initSegment and data segments', () => {
  class FakeTransmuxer {
    constructor() {
      this.handlers = {};
      this.pushed = [];
    }
    on(event, fn) {
      this.handlers[event] = fn;
    }
    push(bytes) {
      this.pushed.push(bytes);
    }
    flush() {
      this.handlers.data({
        initSegment: new Uint8Array([1, 2]),
        data: new Uint8Array([3, 4])
      });
      this.handlers.data({
        initSegment: new Uint8Array([1, 2]),
        data: new Uint8Array([5, 6])
      });
    }
  }

  const out = transmuxTsSegmentsToMp4([new Uint8Array([0x47]), new Uint8Array([0x47])], FakeTransmuxer);
  assert.deepEqual(Array.from(out), [1, 2, 3, 4, 5, 6]);
});

test('vendored mux-mp4.min.js exposes muxjs.Transmuxer in browser UMD context', () => {
  const code = fs.readFileSync(path.join(ROOT, 'src/vendor/mux-mp4.min.js'), 'utf8');
  const context = {
    Uint8Array,
    DataView,
    ArrayBuffer,
    TextDecoder,
    console
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(code, context);

  assert.equal(typeof context.muxjs, 'object');
  assert.equal(typeof context.muxjs.Transmuxer, 'function');
  const instance = new context.muxjs.Transmuxer();
  assert.equal(typeof instance.push, 'function');
  assert.equal(typeof instance.flush, 'function');
});

test('transmuxTsSegmentsToMp4 throws on missing transmuxer or empty output and accepts ArrayBuffer', () => {
  const prevMux = globalThis.muxjs;
  delete globalThis.muxjs;
  try {
    assert.throws(() => transmuxTsSegmentsToMp4([new Uint8Array([0x47])]), /TRANSMUXER_UNAVAILABLE/);
  } finally {
    globalThis.muxjs = prevMux;
  }

  class EmptyTransmuxer {
    on() {}
    push() {}
    flush() {}
  }
  assert.throws(
    () => transmuxTsSegmentsToMp4([new Uint8Array([0x47]).buffer], EmptyTransmuxer),
    /TRANSMUX_EMPTY/
  );
});

test('transmuxTsSegmentsToMp4 with no input raises the empty-output error with the real mux.js', () => {
  const { Transmuxer } = loadMuxjs();
  assert.throws(() => transmuxTsSegmentsToMp4([], Transmuxer), /TRANSMUX_EMPTY/);
  assert.throws(() => transmuxTsSegmentsToMp4Parts([], Transmuxer), /TRANSMUX_EMPTY/);
});

test('transmuxTsSegmentsToMp4Parts exposes initSegment, dataChunks, and flushPerSegment option', () => {
  class SegTransmuxer {
    constructor() {
      this.handlers = {};
      this.flushCount = 0;
      this.pending = [];
    }
    on(event, fn) {
      this.handlers[event] = fn;
    }
    push(bytes) {
      this.pending.push(bytes);
    }
    flush() {
      this.flushCount += 1;
      for (const chunk of this.pending.splice(0)) {
        this.handlers.data({
          initSegment: new Uint8Array([9, 9]),
          data: new Uint8Array([chunk[0], chunk[0]])
        });
      }
    }
  }

  const partsResult = transmuxTsSegmentsToMp4Parts(
    [new Uint8Array([1]), new Uint8Array([2])],
    SegTransmuxer,
    { flushPerSegment: true }
  );
  assert.deepEqual(Array.from(partsResult.initSegment), [9, 9]);
  assert.equal(partsResult.dataChunks.length, 2);
  assert.equal(partsResult.parts.length, 3);
});
