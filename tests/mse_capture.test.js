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
import { pathToFileURL } from 'node:url';
import { LIMITS } from '../src/config/constants.js';
import { buildIsoBox } from '../src/shared/fmp4_muxer.js';
import { buildEbmlElement } from '../src/shared/webm_muxer.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOOK_CODE = fs.readFileSync(path.join(ROOT, 'src/content/mse_hook.js'), 'utf8');
const BRIDGE_CODE = fs.readFileSync(path.join(ROOT, 'src/content/mse_bridge.js'), 'utf8');
const HOOK_FILENAME = pathToFileURL(path.join(ROOT, 'src/content/mse_hook.js')).href;
const BRIDGE_FILENAME = pathToFileURL(path.join(ROOT, 'src/content/mse_bridge.js')).href;
const EXPORT_CHUNK_KIND = 'MSE_EXPORT_CHUNK';
const FOREIGN_ARRAY_BUFFER = vm.runInNewContext('ArrayBuffer');

function createFakeMessageChannel({
  chunkTransform = null,
  streamTransform = null,
  sentLog = null,
  requestTransform = null,
  configTransform = null,
  channelLog = null,
  ackGate = null
} = {}) {
  class FakeMessagePort {
    constructor() {
      this.onmessage = null;
      this.peer = null;
      this.closed = false;
    }
    start() {}
    close() {
      this.closed = true;
    }
    postMessage(data) {
      if (this.closed || !this.peer || this.peer.closed) {
        return;
      }
      const target = this.peer;
      if (sentLog) {
        sentLog.push(data);
      }
      let delivered = data;
      if (chunkTransform && data && data.kind === EXPORT_CHUNK_KIND) {
        delivered = { ...data, payload: { ...data.payload, buffer: chunkTransform(data.payload.buffer) } };
      } else if (streamTransform && data && data.kind === STREAM_UPDATED_KIND) {
        delivered = { ...data, payload: streamTransform(data.payload) };
      } else if (configTransform && data && data.kind === CONFIG_KIND) {
        delivered = { ...data, payload: configTransform(data.payload) };
      } else if (requestTransform && data && data.kind === EXPORT_REQUEST_KIND) {
        const payload = requestTransform(data.payload);
        if (!payload) {
          return;
        }
        delivered = { ...data, payload };
      }
      if (ackGate && ackGate.hold && data && data.kind === EXPORT_ACK_KIND) {
        // Held until the test releases the gate, so a pull-based export can be observed mid-flight.
        ackGate.held.push({ target, data: delivered });
        return;
      }
      queueMicrotask(() => {
        if (!target.closed && typeof target.onmessage === 'function') {
          target.onmessage({ data: delivered });
        }
      });
    }
  }
  return class FakeMessageChannel {
    constructor() {
      if (channelLog) {
        channelLog.push(this);
      }
      this.port1 = new FakeMessagePort();
      this.port2 = new FakeMessagePort();
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  };
}

const TEST_NOTIFY_THROTTLE_MS = 20;
const TEST_MIN_NOTIFY_DELAY_MS = 5;
const TEST_REMOVAL_FLUSH_MS = 20;
const STREAM_UPDATED_KIND = 'MSE_STREAM_UPDATED';
const CONFIG_KIND = 'MSE_CONFIG';
const EXPORT_REQUEST_KIND = 'MSE_EXPORT_REQUEST';

function createMseHarness({
  enableMseCapture = true,
  loadOrder = 'bridge-first',
  chunkTransform = null,
  streamTransform = null,
  requestTransform = null,
  configTransform = null,
  hookCodeTransform = null,
  bridgeCodeTransform = null,
  supportsChangeType = true,
  ackGate = null,
  uniqueBlobUrls = false,
  realThrottle = false,
  timerLog = null
} = {}) {
  const messageListeners = [];
  const runtimeListeners = [];
  const storageListeners = [];
  const runtimeMessages = [];
  const postedMessages = [];
  const portMessages = [];
  let blobUrlCounter = 0;

  class FakeSourceBuffer {
    constructor() {
      this.failNextAppend = null;
      this.failNextChangeType = null;
      this.appendedBytes = 0;
      this.type = '';
    }
    appendBuffer(data) {
      if (this.failNextAppend) {
        const error = this.failNextAppend;
        this.failNextAppend = null;
        throw error;
      }
      // Native appendBuffer rejects views backed by a SharedArrayBuffer.
      if (data && data.buffer && typeof SharedArrayBuffer === 'function' && data.buffer instanceof SharedArrayBuffer) {
        throw new TypeError('The provided ArrayBufferView value must not be shared.');
      }
      this.appendedBytes += data ? data.byteLength : 0;
    }
    changeType(type) {
      if (this.failNextChangeType) {
        const error = this.failNextChangeType;
        this.failNextChangeType = null;
        throw error;
      }
      this.type = type;
    }
  }
  if (!supportsChangeType) {
    delete FakeSourceBuffer.prototype.changeType;
  }

  class FakeMediaSource {
    constructor() {
      this.duration = 42.4;
      this.readyState = 'open';
    }
    addSourceBuffer() {
      return new FakeSourceBuffer();
    }
    endOfStream() {
      this.readyState = 'ended';
    }
  }

  const fakeWindow = {
    location: { href: 'https://player.example.com/watch?v=42', origin: 'https://player.example.com' },
    MediaSource: FakeMediaSource,
    SourceBuffer: FakeSourceBuffer,
    URL: {
      createObjectURL: () => {
        blobUrlCounter += 1;
        return uniqueBlobUrls
          ? `blob:https://player.example.com/unique-${blobUrlCounter}`
          : 'blob:https://player.example.com/1111';
      },
      revokeObjectURL: () => {}
    },
    addEventListener: (ev, fn) => {
      if (ev === 'message') {
        messageListeners.push(fn);
      }
    },
    removeEventListener: (ev, fn) => {
      if (ev === 'message') {
        const idx = messageListeners.indexOf(fn);
        if (idx >= 0) {
          messageListeners.splice(idx, 1);
        }
      }
    },
    postMessage: (data, _origin, transfer) => {
      postedMessages.push(data);
      const ports = Array.isArray(transfer) ? transfer : [];
      queueMicrotask(() => {
        let stopped = false;
        const event = {
          source: fakeWindow,
          origin: fakeWindow.location.origin,
          data,
          ports,
          stopImmediatePropagation() {
            stopped = true;
          }
        };
        for (const fn of [...messageListeners]) {
          if (stopped) {
            break;
          }
          fn(event);
        }
      });
    }
  };

  const channelLog = [];
  const FakeMessageChannel = createFakeMessageChannel({
    channelLog,
    ackGate,
    chunkTransform,
    streamTransform,
    sentLog: portMessages,
    requestTransform,
    configTransform
  });
  const sandbox = {
    window: fakeWindow,
    document: { title: 'Test Player Stream' },
    MessageChannel: FakeMessageChannel,
    chrome: {
      storage: {
        sync: {
          get: (_key, cb) => cb({ user_settings: { enableMseCapture } })
        },
        onChanged: {
          addListener: (fn) => storageListeners.push(fn)
        }
      },
      runtime: {
        sendMessage: async (msg) => {
          runtimeMessages.push(msg);
          if (msg && msg.type === 'OFFSCREEN_BUILD_MSE_BLOB' && msg.action === 'finalize') {
            return { ok: true, blobUrl: 'blob:chrome-extension://id/muxed', outputExtension: 'mp4', byteLength: 8 };
          }
          return { ok: true };
        },
        onMessage: {
          addListener: (fn) => runtimeListeners.push(fn)
        }
      }
    },
    ArrayBuffer,
    Uint8Array,
    Map,
    WeakMap,
    Math,
    Date,
    Number,
    Promise,
    String,
    btoa: (str) => Buffer.from(str, 'binary').toString('base64'),
    setTimeout: timerLog
      ? (fn, delay, ...args) => {
          const handle = setTimeout(fn, delay, ...args);
          timerLog.push({ fn, delay, handle });
          return handle;
        }
      : setTimeout,
    clearTimeout
  };
  fakeWindow.window = fakeWindow;

  // Shorten the notify throttle and the removal flush so tests do not wait for production timings;
  // realThrottle keeps the production values for tests that assert them.
  const fastHookCode = realThrottle ? HOOK_CODE : replaceExactlyOnce(
    replaceExactlyOnce(HOOK_CODE, 'NOTIFY_THROTTLE_MS: 600', `NOTIFY_THROTTLE_MS: ${TEST_NOTIFY_THROTTLE_MS}`),
    'MIN_NOTIFY_DELAY_MS: 50',
    `MIN_NOTIFY_DELAY_MS: ${TEST_MIN_NOTIFY_DELAY_MS}`
  );
  const fastBridgeCode = realThrottle ? BRIDGE_CODE : replaceExactlyOnce(
    BRIDGE_CODE,
    'REMOVAL_FLUSH_MS: 200',
    `REMOVAL_FLUSH_MS: ${TEST_REMOVAL_FLUSH_MS}`
  );
  const hookCode = hookCodeTransform ? hookCodeTransform(fastHookCode) : fastHookCode;
  const bridgeCode = bridgeCodeTransform ? bridgeCodeTransform(fastBridgeCode) : fastBridgeCode;
  if (loadOrder === 'hook-first') {
    vm.runInNewContext(hookCode, sandbox, { filename: HOOK_FILENAME });
    vm.runInNewContext(bridgeCode, sandbox, { filename: BRIDGE_FILENAME });
  } else {
    vm.runInNewContext(bridgeCode, sandbox, { filename: BRIDGE_FILENAME });
    vm.runInNewContext(hookCode, sandbox, { filename: HOOK_FILENAME });
  }

  const dispatchExport = (msg) => new Promise((resolve) => {
    let handled = false;
    for (const fn of runtimeListeners) {
      const isAsync = fn(msg, {}, (res) => {
        handled = true;
        resolve(res);
      });
      if (!isAsync && !handled) {
        continue;
      }
    }
  });

  return {
    fakeWindow,
    sandbox,
    runtimeMessages,
    postedMessages,
    portMessages,
    storageListeners,
    dispatchExport,
    // Posts a message from the hook side of every channel, the way a hostile page could forge it.
    forgeFromHook: (kind, payload) => {
      for (const channel of channelLog) {
        channel.port2.postMessage({ source: 'media-harvest-mse', kind, payload });
      }
    }
  };
}

test('mse_hook captures video and audio SourceBuffer chunks and mse_bridge exports via OFFSCREEN_BUILD_MSE_BLOB', async () => {
  const harness = createMseHarness();
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  const audioSb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');

  const bigVideo = new Uint8Array(40 * 1024);
  bigVideo.fill(0x41);
  const bigAudio = new Uint8Array(4 * 1024);
  bigAudio.fill(0x42);

  videoSb.appendBuffer(bigVideo);
  audioSb.appendBuffer(bigAudio);

  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));

  const streamUpdates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  const streamUpdate = streamUpdates[streamUpdates.length - 1];
  assert.ok(streamUpdate);
  assert.equal(streamUpdate.stream.totalBytes, 44 * 1024);
  assert.equal(streamUpdate.stream.videoMime, 'video/mp4; codecs="avc1.42E01E"');
  assert.equal(streamUpdate.stream.audioMime, 'audio/mp4; codecs="mp4a.40.2"');

  const exportResp = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_mse_test',
    mseId: streamUpdate.stream.mseId
  });
  assert.equal(exportResp.ok, true);
  assert.equal(exportResp.blobUrl, 'blob:chrome-extension://id/muxed');

  const appends = harness.runtimeMessages.filter(
    (m) => m.type === 'OFFSCREEN_BUILD_MSE_BLOB' && m.action === 'append'
  );
  assert.equal(appends.length, 2);
  assert.equal(appends[0].track, 'video');
  assert.equal(appends[1].track, 'audio');
  const finalize = harness.runtimeMessages.find(
    (m) => m.type === 'OFFSCREEN_BUILD_MSE_BLOB' && m.action === 'finalize'
  );
  assert.ok(finalize);
  assert.equal(finalize.videoMime, 'video/mp4; codecs="avc1.42E01E"');
});

test('mse_hook stops capturing and clears chunks when disabled via storage.onChanged', async () => {
  const harness = createMseHarness();
  for (const listener of harness.storageListeners) {
    listener({ user_settings: { newValue: { enableMseCapture: false } } }, 'sync');
  }
  await new Promise((resolve) => setTimeout(resolve, 20));

  const ms = new harness.fakeWindow.MediaSource();
  const sb = ms.addSourceBuffer('video/mp4');
  const payload = new Uint8Array(40 * 1024);
  sb.appendBuffer(payload);
  await new Promise((resolve) => setTimeout(resolve, 40));

  const updates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  assert.equal(updates.length, 0);
});

test('mse_hook resets track buffer on quality switch ftyp init and flushes short streams on endOfStream', async () => {
  const harness = createMseHarness();
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');

  const initBox = (size) => {
    const buf = new Uint8Array(size);
    // 'ftyp' at bytes 4..7
    buf[4] = 0x66;
    buf[5] = 0x74;
    buf[6] = 0x79;
    buf[7] = 0x70;
    return buf;
  };
  const moofBox = (size) => {
    const buf = new Uint8Array(size);
    // 'moof' at bytes 4..7
    buf[4] = 0x6d;
    buf[5] = 0x6f;
    buf[6] = 0x6f;
    buf[7] = 0x66;
    return buf;
  };

  videoSb.appendBuffer(initBox(64));
  videoSb.appendBuffer(moofBox(40 * 1024));
  // Quality switch injects a fresh init header after media fragments
  videoSb.appendBuffer(initBox(32));
  videoSb.appendBuffer(moofBox(1024));
  // Force-flush short new clip (< 32 KB threshold) via endOfStream
  ms.endOfStream();

  await new Promise((resolve) => setTimeout(resolve, 30));

  const updates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  const latest = updates[updates.length - 1];
  assert.ok(latest);
  assert.equal(latest.stream.totalBytes, 1056);
  assert.equal(latest.stream.blobUrl, 'blob:https://player.example.com/1111');
});

test('mse_bridge swallows synchronous invalidated-context throws and surfaces append failures cleanly', async () => {
  const harness = createMseHarness();
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');

  const bigVideo = new Uint8Array(40 * 1024);
  videoSb.appendBuffer(bigVideo);
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));

  const streamUpdates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  const latestStream = streamUpdates[streamUpdates.length - 1].stream;

  const prevSendMessage = harness.sandbox.chrome.runtime.sendMessage;
  harness.sandbox.chrome.runtime.sendMessage = () => {
    throw new Error('Extension context invalidated.');
  };

  assert.doesNotThrow(() => {
    harness.fakeWindow.postMessage({
      source: 'media-harvest-mse',
      kind: 'MSE_STREAM_UPDATED',
      payload: latestStream
    });
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  harness.sandbox.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.type === 'OFFSCREEN_BUILD_MSE_BLOB' && msg.action === 'append') {
      throw new Error('OFFSCREEN_DISCONNECTED');
    }
    return { ok: true };
  };
  const failedExport = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_mse_fail',
    mseId: latestStream.mseId
  });
  harness.sandbox.chrome.runtime.sendMessage = prevSendMessage;
  assert.equal(failedExport.ok, false);
  assert.match(failedExport.error, /OFFSCREEN_DISCONNECTED/);
});

test('mse_hook and mse_bridge establish MessageChannel in hook-first order and reject spoofed window.postMessage', async () => {
  const harness = createMseHarness({ loadOrder: 'hook-first' });
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Hostile page attempts to spoof STREAM_UPDATED and disable capture via window.postMessage
  harness.fakeWindow.postMessage({
    source: 'media-harvest-mse',
    kind: 'MSE_STREAM_UPDATED',
    payload: { mseId: 'spoofed_1', totalBytes: 999999 }
  });
  harness.fakeWindow.postMessage({
    source: 'media-harvest-mse',
    kind: 'MSE_CONFIG',
    payload: { enabled: false }
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(
    harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED' && m.stream.mseId === 'spoofed_1').length,
    0
  );

  // Legitimate MediaSource capture still works over the private MessagePort
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4');
  videoSb.appendBuffer(new Uint8Array(40 * 1024));
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));

  const realUpdates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  assert.ok(realUpdates.length >= 1);
  assert.notEqual(realUpdates[realUpdates.length - 1].stream.mseId, 'spoofed_1');
});

/**
 * Drives a capture + export through a harness whose port rewrites every export chunk buffer.
 * @param {(buffer: ArrayBuffer) => unknown} chunkTransform
 * @returns {Promise<Array<object>>} The OFFSCREEN_BUILD_MSE_BLOB append messages.
 */
async function exportWithChunkTransform(chunkTransform) {
  const harness = createMseHarness({ chunkTransform });
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  videoSb.appendBuffer(new Uint8Array(40 * 1024).fill(0x41));
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
  const streamUpdates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_mse_realm',
    mseId: streamUpdates[streamUpdates.length - 1].stream.mseId
  });
  return harness.runtimeMessages.filter(
    (m) => m.type === 'OFFSCREEN_BUILD_MSE_BLOB' && m.action === 'append'
  );
}

test('mse_bridge accepts export chunks whose ArrayBuffer comes from another realm', async () => {
  const appends = await exportWithChunkTransform((buffer) => {
    const foreign = new FOREIGN_ARRAY_BUFFER(buffer.byteLength);
    new Uint8Array(foreign).set(new Uint8Array(buffer));
    assert.equal(foreign instanceof ArrayBuffer, false);
    return foreign;
  });
  assert.equal(appends.length, 1);
  assert.equal(Buffer.from(appends[0].chunkBase64, 'base64').length, 40 * 1024);
});

test('mse_bridge never reads properties denied by Xray wrappers on a page-provided buffer', async () => {
  const appends = await exportWithChunkTransform((buffer) => {
    const foreign = new FOREIGN_ARRAY_BUFFER(buffer.byteLength);
    new Uint8Array(foreign).set(new Uint8Array(buffer));
    Object.defineProperty(foreign, 'constructor', {
      get() {
        throw new Error('Permission denied to access property "constructor"');
      }
    });
    return foreign;
  });
  assert.equal(appends.length, 1);
  assert.equal(typeof appends[0].chunkBase64, 'string');
  assert.equal(Buffer.from(appends[0].chunkBase64, 'base64').length, 40 * 1024);
});

test('mse_bridge still rejects export chunks whose buffer is not an ArrayBuffer', async () => {
  const appends = await exportWithChunkTransform((buffer) => new Uint8Array(buffer));
  assert.equal(appends.length, 0);
  const strings = await exportWithChunkTransform(() => 'not-a-buffer');
  assert.equal(strings.length, 0);
});

/**
 * Reads the buffer cap the bridge advertises to the hook, so tests never duplicate the number.
 * @param {{ portMessages: Array<object> }} harness
 * @returns {number}
 */
function readBridgeBufferCapBytes(harness) {
  const config = harness.portMessages.find((m) => m && m.kind === CONFIG_KIND);
  assert.ok(config, 'bridge must post an MSE_CONFIG message to the hook');
  assert.equal(Number.isFinite(config.payload.bufferCapBytes), true);
  return config.payload.bufferCapBytes;
}

test('mse_bridge rejects an oversized export chunk from its declared length without copying it', async () => {
  let byteLengthReads = 0;
  let capBytes = 0;
  const hostile = {
    [Symbol.toStringTag]: 'ArrayBuffer',
    get byteLength() {
      byteLengthReads += 1;
      return capBytes + 1;
    }
  };
  const harness = createMseHarness({ chunkTransform: () => hostile });
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  videoSb.appendBuffer(new Uint8Array(40 * 1024).fill(0x41));
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
  capBytes = readBridgeBufferCapBytes(harness);
  const streamUpdates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  const result = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_mse_oversized',
    mseId: streamUpdates[streamUpdates.length - 1].stream.mseId
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /MSE_BUFFER_LIMIT/);
  // One read for the size check; a copy attempt would read byteLength a second time.
  assert.equal(byteLengthReads, 1);
  assert.equal(
    harness.runtimeMessages.filter((m) => m.type === 'OFFSCREEN_BUILD_MSE_BLOB' && m.action === 'append').length,
    0
  );
});

/**
 * Exports one captured stream whose chunk is replaced by a hostile buffer.
 * @param {string} requestId
 * @param {object} hostile
 * @returns {Promise<{ result: object, harness: object }>}
 */
async function exportWithHostileBuffer(requestId, hostile) {
  const harness = createMseHarness({ chunkTransform: () => hostile });
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  videoSb.appendBuffer(new Uint8Array(40 * 1024).fill(0x41));
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
  const streamUpdates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  const result = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId,
    mseId: streamUpdates[streamUpdates.length - 1].stream.mseId
  });
  return { result, harness };
}

test('mse_bridge fails the export when a chunk declares an invalid byteLength', async () => {
  const hostile = { [Symbol.toStringTag]: 'ArrayBuffer', byteLength: -1 };
  const { result, harness } = await exportWithHostileBuffer('req_mse_bad_length', hostile);
  assert.equal(result.ok, false);
  assert.match(result.error, /MSE_EXPORT_FAILED/);
  assert.equal(
    harness.runtimeMessages.filter((m) => m.type === 'OFFSCREEN_BUILD_MSE_BLOB' && m.action === 'append').length,
    0
  );
});

test('mse_bridge fails the export when copying a faked ArrayBuffer throws', async () => {
  let byteLengthReads = 0;
  const hostile = {
    [Symbol.toStringTag]: 'ArrayBuffer',
    get byteLength() {
      byteLengthReads += 1;
      if (byteLengthReads > 1) {
        throw new Error('Permission denied to access property "byteLength"');
      }
      return 16;
    }
  };
  const { result } = await exportWithHostileBuffer('req_mse_fake_buffer', hostile);
  assert.equal(result.ok, false);
  assert.match(result.error, /MSE_EXPORT_FAILED/);
});

/**
 * Captures one stream whose update payload is rewritten by streamTransform.
 * @param {(payload: object) => object} streamTransform
 * @returns {Promise<Array<object>>} The forwarded stream summaries.
 */
async function captureWithStreamTransform(streamTransform) {
  const harness = createMseHarness({ streamTransform });
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const videoSb = ms.addSourceBuffer('video/mp4; codecs="avc1.42E01E"');
  videoSb.appendBuffer(new Uint8Array(40 * 1024).fill(0x41));
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
  return harness.runtimeMessages
    .filter((m) => m.type === 'MSE_STREAM_UPDATED')
    .map((m) => m.stream);
}

test('mse_bridge forwards known stream fields and survives BigInt or cyclic extra fields', async () => {
  const streams = await captureWithStreamTransform((payload) => {
    const cyclic = { name: 'loop' };
    cyclic.self = cyclic;
    return { ...payload, extraBigInt: 10n, extraCyclic: cyclic };
  });
  assert.ok(streams.length >= 1);
  const latest = streams[streams.length - 1];
  assert.equal(latest.totalBytes, 40 * 1024);
  assert.equal(typeof latest.mseId, 'string');
  assert.equal(latest.title, 'Test Player Stream');
  assert.equal(latest.pageUrl, 'https://player.example.com/watch?v=42');
  assert.equal('extraBigInt' in latest, false);
  assert.equal('extraCyclic' in latest, false);
});

test('mse_bridge drops unknown and mistyped stream fields', async () => {
  const streams = await captureWithStreamTransform((payload) => ({
    ...payload,
    injected: 'evil',
    title: 42,
    capped: 'yes',
    duration: Number.NaN,
    blobUrl: { href: 'blob:x' }
  }));
  assert.ok(streams.length >= 1);
  const latest = streams[streams.length - 1];
  assert.equal('injected' in latest, false);
  for (const field of ['title', 'capped', 'duration', 'blobUrl']) {
    assert.equal(field in latest, false, field);
  }
  assert.equal(latest.totalBytes, 40 * 1024);
  assert.deepEqual(
    Object.keys(latest).filter((key) => !['mseId', 'url', 'mimeType', 'videoMime', 'audioMime', 'totalBytes', 'pageUrl'].includes(key)),
    []
  );
});

test('mse_bridge truncates a long title and empties a pageUrl or url over the URL cap', async () => {
  const streams = await captureWithStreamTransform((payload) => ({
    ...payload,
    title: 't'.repeat(LIMITS.MAX_CAPTURED_TITLE_CHARS * 10),
    pageUrl: `https://example.com/${'p'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}`,
    url: `https://example.com/${'u'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}`
  }));
  assert.ok(streams.length >= 1);
  const latest = streams[streams.length - 1];
  assert.equal(latest.title.length, LIMITS.MAX_CAPTURED_TITLE_CHARS);
  assert.equal(latest.pageUrl, '');
  assert.equal('url' in latest, false);
});

test('mse_bridge keeps a pageUrl and url within the URL cap untouched', async () => {
  const pageUrl = `https://example.com/${'p'.repeat(100)}`;
  const streams = await captureWithStreamTransform((payload) => ({ ...payload, pageUrl }));
  const latest = streams[streams.length - 1];
  assert.equal(latest.pageUrl, pageUrl);
});

const BLOB_MESSAGE_TYPE = 'OFFSCREEN_BUILD_MSE_BLOB';
const VIDEO_MIME = 'video/mp4; codecs="avc1.42E01E"';
const AUDIO_MIME = 'audio/mp4; codecs="mp4a.40.2"';
// Enough for the shortened test throttle below to flush every pending stream summary.
const CAPTURE_SETTLE_MS = 120;

/**
 * Captures a stream with the requested tracks and returns its latest summary.
 * @param {object} harness
 * @param {{ video?: boolean, audio?: boolean }} tracks
 * @returns {Promise<object>}
 */
async function captureTracks(harness, { video = true, audio = true } = {}) {
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  if (video) {
    ms.addSourceBuffer(VIDEO_MIME).appendBuffer(new Uint8Array(40 * 1024).fill(0x41));
  }
  if (audio) {
    ms.addSourceBuffer(AUDIO_MIME).appendBuffer(new Uint8Array(40 * 1024).fill(0x42));
  }
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
  const streamUpdates = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  return streamUpdates[streamUpdates.length - 1].stream;
}

const blobMessages = (harness, action) => harness.runtimeMessages.filter(
  (m) => m.type === BLOB_MESSAGE_TYPE && m.action === action
);
const hookChunks = (harness, track) => harness.portMessages.filter(
  (m) => m && m.kind === EXPORT_CHUNK_KIND && m.payload.track === track
);

test('mse_hook skips the audio export and mse_bridge forwards videoOnly to the hook and on finalize', async () => {
  const harness = createMseHarness();
  const stream = await captureTracks(harness);
  const result = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_video_only',
    mseId: stream.mseId,
    audioOnly: false,
    videoOnly: true
  });
  assert.equal(result.ok, true);
  const request = harness.portMessages.find((m) => m && m.kind === EXPORT_REQUEST_KIND);
  assert.equal(request.payload.videoOnly, true);
  assert.equal(hookChunks(harness, 'audio').length, 0);
  assert.equal(hookChunks(harness, 'video').length, 1);
  const appends = blobMessages(harness, 'append');
  assert.deepEqual(appends.map((m) => m.track), ['video']);
  const [finalize] = blobMessages(harness, 'finalize');
  assert.equal(finalize.videoOnly, true);
  assert.equal(finalize.audioOnly, false);
  assert.equal(finalize.videoMime, VIDEO_MIME);
});

test('mse_bridge keeps exporting audio and sends videoOnly false when the flag is absent', async () => {
  const harness = createMseHarness();
  const stream = await captureTracks(harness);
  const result = await harness.dispatchExport({ type: 'EXPORT_MSE_STREAM', requestId: 'req_full', mseId: stream.mseId });
  assert.equal(result.ok, true);
  const request = harness.portMessages.find((m) => m && m.kind === EXPORT_REQUEST_KIND);
  assert.equal(request.payload.videoOnly, false);
  assert.deepEqual(blobMessages(harness, 'append').map((m) => m.track), ['video', 'audio']);
  assert.equal(blobMessages(harness, 'finalize')[0].videoOnly, false);
});

test('mse_bridge drops audio chunks of a videoOnly export even when the hook still sends them', async () => {
  // Simulates a hook that ignores the flag: the bridge must still never forward audio.
  const harness = createMseHarness({
    requestTransform: (payload) => ({ ...payload, videoOnly: false })
  });
  const stream = await captureTracks(harness);
  const result = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_video_only_old_hook',
    mseId: stream.mseId,
    videoOnly: true
  });
  assert.equal(result.ok, true);
  assert.equal(hookChunks(harness, 'audio').length, 1);
  assert.deepEqual(blobMessages(harness, 'append').map((m) => m.track), ['video']);
  assert.equal(blobMessages(harness, 'finalize')[0].videoOnly, true);
});

test('mse_bridge aborts a videoOnly export of a stream without video and reports ANIMATED_SOURCE_UNAVAILABLE', async () => {
  const harness = createMseHarness();
  const stream = await captureTracks(harness, { video: false, audio: true });
  const result = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_audio_stream_video_only',
    mseId: stream.mseId,
    videoOnly: true
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ANIMATED_SOURCE_UNAVAILABLE');
  assert.equal(blobMessages(harness, 'append').length, 0);
  assert.equal(blobMessages(harness, 'finalize').length, 0);
  const aborts = blobMessages(harness, 'abort');
  assert.equal(aborts.length, 1);
  assert.equal(aborts[0].requestId, 'req_audio_stream_video_only');
});

test('mse_bridge sends an offscreen abort when the export times out', async () => {
  const timerLog = [];
  // The hook never sees the request, so the export can only end through the bridge timeout.
  const harness = createMseHarness({ requestTransform: () => null, timerLog });
  const stream = await captureTracks(harness, { video: true, audio: false });
  const timersBefore = timerLog.length;
  const pendingResult = harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_timeout',
    mseId: stream.mseId,
    videoOnly: true
  });
  const exportTimer = timerLog[timersBefore];
  assert.ok(exportTimer, 'the bridge must arm an export timer');
  exportTimer.fn();
  const result = await pendingResult;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'MSE_TIMEOUT');
  const aborts = blobMessages(harness, 'abort');
  assert.equal(aborts.length, 1);
  assert.equal(aborts[0].requestId, 'req_timeout');
  assert.equal(aborts[0].target, 'offscreen');
});

/* ------------------------------------------------------------ robustness helpers */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FRAGMENT_BYTES = 40 * 1024;
const FTYP_HEADER = [0x66, 0x74, 0x79, 0x70];
const MOOF_HEADER = [0x6d, 0x6f, 0x6f, 0x66];
const BOX_TYPE_OFFSET = 4;
let exportRequestCounter = 0;
const EXPORT_DECLINED_WAIT_MS = 500;

/**
 * Builds a fake ISO BMFF box: a size-filled buffer carrying a box type at byte 4.
 * @param {number[]} type Four type bytes.
 * @param {number} size
 * @param {number} fill
 * @returns {Uint8Array}
 */
function boxOfType(type, size, fill = 0) {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set(type, BOX_TYPE_OFFSET);
  return bytes;
}
const initSegment = (size = 64, fill = 0) => boxOfType(FTYP_HEADER, size, fill);
const mediaFragment = (size = FRAGMENT_BYTES, fill = 0) => boxOfType(MOOF_HEADER, size, fill);

/**
 * Returns the latest stream summary forwarded to the background, optionally for one mseId.
 * @param {object} harness
 * @param {string} [mseId]
 * @returns {object|undefined}
 */
function latestStream(harness, mseId = '') {
  const updates = harness.runtimeMessages.filter(
    (m) => m.type === 'MSE_STREAM_UPDATED' && (!mseId || m.stream.mseId === mseId)
  );
  return updates.length > 0 ? updates[updates.length - 1].stream : undefined;
}

/**
 * Runs an export and returns the decoded bytes the offscreen document received, per track.
 * @param {object} harness
 * @param {string} mseId
 * @param {object} [extra]
 * @returns {Promise<{ result: object, video: Buffer, audio: Buffer }>}
 */
async function exportBytes(harness, mseId, extra = {}) {
  const before = harness.runtimeMessages.length;
  exportRequestCounter += 1;
  // The bridge declines an id it no longer knows, which leaves the dispatch pending: bound the wait.
  const result = await Promise.race([
    harness.dispatchExport({
      type: 'EXPORT_MSE_STREAM',
      requestId: 'req_helper_' + exportRequestCounter,
      mseId,
      ...extra
    }),
    sleep(EXPORT_DECLINED_WAIT_MS).then(() => ({ ok: false, error: 'NOT_HANDLED' }))
  ]);
  const appends = harness.runtimeMessages.slice(before).filter(
    (m) => m.type === BLOB_MESSAGE_TYPE && m.action === 'append'
  );
  const collect = (track) => Buffer.concat(
    appends.filter((m) => m.track === track).map((m) => Buffer.from(m.chunkBase64, 'base64'))
  );
  return { result, video: collect('video'), audio: collect('audio') };
}

/* ------------------------------------------------------------ append acceptance */

test('mse_hook stores nothing when the native append throws and stores the retry once', async () => {
  const harness = createMseHarness();
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const sb = ms.addSourceBuffer(VIDEO_MIME);
  const chunk = new Uint8Array(FRAGMENT_BYTES).fill(0x41);
  const quota = new Error('QuotaExceededError');
  sb.failNextAppend = quota;
  assert.throws(() => sb.appendBuffer(chunk), (err) => err === quota);
  sb.appendBuffer(chunk);
  await sleep(CAPTURE_SETTLE_MS);
  const stream = latestStream(harness);
  assert.equal(stream.totalBytes, FRAGMENT_BYTES);
  const { video } = await exportBytes(harness, stream.mseId);
  assert.equal(video.length, FRAGMENT_BYTES);
});

test('mse_hook never stores a SharedArrayBuffer view the native append rejects', async () => {
  const harness = createMseHarness();
  const ms = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(ms);
  const sb = ms.addSourceBuffer(VIDEO_MIME);
  const shared = new Uint8Array(new SharedArrayBuffer(FRAGMENT_BYTES));
  assert.throws(() => sb.appendBuffer(shared), TypeError);
  sb.appendBuffer(new Uint8Array(FRAGMENT_BYTES).fill(0x41));
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(latestStream(harness).totalBytes, FRAGMENT_BYTES);
});

/* ------------------------------------------------------------ cap handling */

const MIN_BUFFER_CAP_BYTES = 1024 * 1024;
const CONFIG_SETTLE_MS = 20;
const CAP_TEST_CHUNK_BYTES = 900 * 1024;

/**
 * Replaces exactly one occurrence of a text in a source, so a drifting config line fails loudly.
 * @param {string} code
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function replaceExactlyOnce(code, from, to) {
  assert.equal(code.split(from).length - 1, 1, `expected exactly one match for: ${from}`);
  return code.replace(from, () => to);
}

/** Forces the per-stream cap the bridge advertises down to the hook minimum. */
const minimumCapTransform = (payload) => ({ ...payload, bufferCapBytes: MIN_BUFFER_CAP_BYTES });

test('mse_hook evicts no other capture for a chunk its own capped stream refuses', async () => {
  const harness = createMseHarness({
    configTransform: minimumCapTransform,
    hookCodeTransform: (code) => replaceExactlyOnce(
      code,
      'GLOBAL_BUFFER_CAP_BYTES: 300 * 1024 * 1024',
      'GLOBAL_BUFFER_CAP_BYTES: 2 * 1024 * 1024'
    )
  });
  await sleep(CONFIG_SETTLE_MS);
  const first = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(first);
  first.addSourceBuffer(VIDEO_MIME).appendBuffer(new Uint8Array(CAP_TEST_CHUNK_BYTES).fill(0x41));
  // A first append is announced immediately, so the latest summary here is the first stream.
  await sleep(CONFIG_SETTLE_MS);
  const firstStream = latestStream(harness);
  assert.equal(firstStream.totalBytes, CAP_TEST_CHUNK_BYTES);
  const second = new harness.fakeWindow.MediaSource();
  harness.fakeWindow.URL.createObjectURL(second);
  const secondSb = second.addSourceBuffer(VIDEO_MIME);
  secondSb.appendBuffer(new Uint8Array(CAP_TEST_CHUNK_BYTES).fill(0x42));
  // This append would push the second stream over its cap and the pair over the global cap.
  secondSb.appendBuffer(new Uint8Array(CAP_TEST_CHUNK_BYTES).fill(0x43));
  await sleep(CAPTURE_SETTLE_MS);
  const streams = harness.runtimeMessages
    .filter((m) => m.type === 'MSE_STREAM_UPDATED')
    .map((m) => m.stream);
  const exported = await exportBytes(harness, firstStream.mseId);
  assert.equal(exported.result.ok, true);
  assert.equal(exported.video.length, CAP_TEST_CHUNK_BYTES);
  assert.equal(streams.some((stream) => stream.capped === true), true);
});

/* ------------------------------------------------------------ lazy entries and re-attach */

const WEBM_MIME = 'video/webm; codecs="vp9"';
const AUDIO_FILL = 0x61;
const VIDEO_INIT_FILL = 0x11;
const AUDIO_INIT_FILL = 0x21;
const INIT_BYTES = 64;
const OVERSIZED_INIT_BYTES = 300 * 1024;
const REATTACH_LIMIT = 3;
const NOTIFY_SETTLE_MS = 40;

/** Lowers the active stream limit to one so any second capture evicts the first. */
const singleStreamTransform = (code) => replaceExactlyOnce(code, 'MAX_ACTIVE_STREAMS: 16', 'MAX_ACTIVE_STREAMS: 1');

/**
 * Opens a MediaSource with the requested SourceBuffers and a blob URL.
 * @param {object} harness
 * @param {{ video?: string, audio?: string }} mimes
 * @returns {{ ms: object, url: string, videoSb?: object, audioSb?: object }}
 */
function openSource(harness, { video = VIDEO_MIME, audio = '' } = {}) {
  const ms = new harness.fakeWindow.MediaSource();
  const url = harness.fakeWindow.URL.createObjectURL(ms);
  const source = { ms, url };
  if (video) {
    source.videoSb = ms.addSourceBuffer(video);
  }
  if (audio) {
    source.audioSb = ms.addSourceBuffer(audio);
  }
  return source;
}

/**
 * Pushes a closed filler capture that evicts every other stream (single stream limit) yet stays stale.
 * @param {object} harness
 * @returns {Promise<object>} The closed MediaSource.
 */
async function evictThroughClosedStream(harness) {
  const filler = openSource(harness, { video: WEBM_MIME });
  filler.videoSb.appendBuffer(new Uint8Array(FRAGMENT_BYTES).fill(0x7a));
  filler.ms.readyState = 'closed';
  await sleep(NOTIFY_SETTLE_MS);
  return filler.ms;
}

test('mse_hook creates no stream entry before the first append and empty sources never evict a capture', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  for (let i = 0; i < 4; i += 1) {
    openSource(harness, { video: WEBM_MIME, audio: AUDIO_MIME });
  }
  await sleep(CAPTURE_SETTLE_MS);
  const streams = harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  assert.equal(new Set(streams.map((m) => m.stream.mseId)).size, 1);
  const { result, video } = await exportBytes(harness, streams[0].stream.mseId);
  assert.equal(result.ok, true);
  assert.equal(video.length, INIT_BYTES + FRAGMENT_BYTES);
});

test('mse_hook re-attaches an evicted capture and exports the stored init segments first', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb, audioSb } = openSource(harness, { audio: AUDIO_MIME });
  videoSb.appendBuffer(initSegment(INIT_BYTES, VIDEO_INIT_FILL));
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x01));
  audioSb.appendBuffer(initSegment(INIT_BYTES, AUDIO_INIT_FILL));
  audioSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, AUDIO_FILL));
  await sleep(CAPTURE_SETTLE_MS);
  const originalId = latestStream(harness).mseId;
  await evictThroughClosedStream(harness);

  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x02));
  audioSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, AUDIO_FILL + 1));
  await sleep(CAPTURE_SETTLE_MS);
  const reattached = latestStream(harness);
  assert.notEqual(reattached.mseId, originalId);
  assert.equal(reattached.videoMime, VIDEO_MIME);
  assert.equal(reattached.audioMime, AUDIO_MIME);

  const { result, video, audio } = await exportBytes(harness, reattached.mseId);
  assert.equal(result.ok, true);
  assert.equal(video.length, INIT_BYTES + FRAGMENT_BYTES);
  assert.deepEqual([...video.subarray(BOX_TYPE_OFFSET, BOX_TYPE_OFFSET + FTYP_HEADER.length)], FTYP_HEADER);
  assert.equal(video[INIT_BYTES - 1], VIDEO_INIT_FILL);
  assert.equal(video[INIT_BYTES + FRAGMENT_BYTES - 1], 0x02);
  assert.equal(audio.length, INIT_BYTES + FRAGMENT_BYTES);
  assert.deepEqual([...audio.subarray(BOX_TYPE_OFFSET, BOX_TYPE_OFFSET + FTYP_HEADER.length)], FTYP_HEADER);
  assert.equal(audio[audio.length - 1], AUDIO_FILL + 1);
  // The evicted id is gone for good: re-attach never reuses it.
  const stale = await exportBytes(harness, originalId);
  assert.equal(stale.result.ok, false);
});

test('mse_hook re-attach never steals a live capture and retries on the next append', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);

  // A second, live capture evicts the first one.
  const other = openSource(harness, { video: WEBM_MIME });
  other.videoSb.appendBuffer(new Uint8Array(FRAGMENT_BYTES).fill(0x7a));
  await sleep(CAPTURE_SETTLE_MS);
  const otherId = latestStream(harness).mseId;

  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  const idsAfterBlockedAppend = new Set(
    harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED').map((m) => m.stream.mseId)
  );
  assert.equal(idsAfterBlockedAppend.size, 2);
  assert.equal((await exportBytes(harness, otherId)).result.ok, true);

  // Once the other capture turns stale the next append re-attaches.
  other.ms.readyState = 'closed';
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  const reattached = latestStream(harness);
  assert.equal(reattached.videoMime, VIDEO_MIME);
  assert.equal(idsAfterBlockedAppend.has(reattached.mseId), false);
  assert.equal((await exportBytes(harness, otherId)).result.ok, false);
});

test('mse_hook re-attaches at most MAX_REATTACH_PER_SOURCE times per MediaSource', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  for (let cycle = 0; cycle < REATTACH_LIMIT + 1; cycle += 1) {
    await evictThroughClosedStream(harness);
    videoSb.appendBuffer(mediaFragment());
    await sleep(CAPTURE_SETTLE_MS);
  }
  const ownIds = new Set(
    harness.runtimeMessages
      .filter((m) => m.type === 'MSE_STREAM_UPDATED' && m.stream.videoMime === VIDEO_MIME)
      .map((m) => m.stream.mseId)
  );
  assert.equal(ownIds.size, 1 + REATTACH_LIMIT);
});

test('mse_hook does not re-attach from a closed MediaSource', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { ms, videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  await evictThroughClosedStream(harness);
  ms.readyState = 'closed';
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  const ownIds = new Set(
    harness.runtimeMessages
      .filter((m) => m.type === 'MSE_STREAM_UPDATED' && m.stream.videoMime === VIDEO_MIME)
      .map((m) => m.stream.mseId)
  );
  assert.equal(ownIds.size, 1);
});

test('mse_hook blocks re-attach after an oversized init until the next init header', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(OVERSIZED_INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  await evictThroughClosedStream(harness);
  const ownIds = () => new Set(
    harness.runtimeMessages
      .filter((m) => m.type === 'MSE_STREAM_UPDATED' && m.stream.videoMime === VIDEO_MIME)
      .map((m) => m.stream.mseId)
  );
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(ownIds().size, 1);

  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(ownIds().size, 2);
});

test('mse_hook follows a stream registered while capture was disabled and resumes at the next init', async () => {
  const harness = createMseHarness();
  const toggle = (enabled) => {
    for (const listener of harness.storageListeners) {
      listener({ user_settings: { newValue: { enableMseCapture: enabled } } }, 'sync');
    }
  };
  toggle(false);
  await sleep(CONFIG_SETTLE_MS);
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  toggle(true);
  await sleep(CONFIG_SETTLE_MS);

  // Fragments whose init was missed are skipped.
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(latestStream(harness), undefined);

  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  const stream = latestStream(harness);
  assert.equal(stream.totalBytes, INIT_BYTES + FRAGMENT_BYTES);
  assert.equal(stream.videoMime, VIDEO_MIME);
});

/* ------------------------------------------------------------ changeType */

const CHANGED_MIME = 'video/mp4; codecs="hvc1.1.6.L93.B0"';

/**
 * Captures one video stream (init plus fragment) and returns the harness, source and stream.
 * @param {object} [options] Harness options.
 * @returns {Promise<{ harness: object, videoSb: object, stream: object }>}
 */
async function captureInitAndFragment(options = {}) {
  const harness = createMseHarness(options);
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES, VIDEO_INIT_FILL));
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x01));
  await sleep(CAPTURE_SETTLE_MS);
  return { harness, videoSb, stream: latestStream(harness) };
}

test('mse_hook restarts the track capture when changeType selects a different codec', async () => {
  const { harness, videoSb, stream } = await captureInitAndFragment();
  videoSb.changeType(CHANGED_MIME);
  assert.equal((await exportBytes(harness, stream.mseId)).result.ok, false);

  videoSb.appendBuffer(initSegment(INIT_BYTES, VIDEO_INIT_FILL));
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x02));
  await sleep(CAPTURE_SETTLE_MS);
  const updated = latestStream(harness);
  assert.equal(updated.mseId, stream.mseId);
  assert.equal(updated.videoMime, CHANGED_MIME);
  const { video } = await exportBytes(harness, stream.mseId);
  assert.equal(video.length, INIT_BYTES + FRAGMENT_BYTES);
  assert.equal(video[video.length - 1], 0x02);
});

test('mse_hook keeps the captured data when changeType repeats the recorded type', async () => {
  const { harness, videoSb, stream } = await captureInitAndFragment();
  videoSb.changeType(VIDEO_MIME);
  const { result, video } = await exportBytes(harness, stream.mseId);
  assert.equal(result.ok, true);
  assert.equal(video.length, INIT_BYTES + FRAGMENT_BYTES);
});

test('mse_hook leaves its state alone and rethrows when the native changeType throws', async () => {
  const { harness, videoSb, stream } = await captureInitAndFragment();
  const failure = new Error('NotSupportedError');
  videoSb.failNextChangeType = failure;
  assert.throws(() => videoSb.changeType(CHANGED_MIME), (err) => err === failure);
  const { result, video } = await exportBytes(harness, stream.mseId);
  assert.equal(result.ok, true);
  assert.equal(video.length, INIT_BYTES + FRAGMENT_BYTES);
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x03));
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(latestStream(harness).videoMime, VIDEO_MIME);
});

test('mse_hook adds no changeType wrapper when the browser has none', async () => {
  const harness = createMseHarness({ supportsChangeType: false });
  const { videoSb } = openSource(harness);
  assert.equal(videoSb.changeType, undefined);
  assert.equal('changeType' in harness.fakeWindow.SourceBuffer.prototype, false);
});

/* ------------------------------------------------------------ stream removal */

const REMOVAL_FLUSH_WAIT_MS = 150;
const REAL_REMOVAL_FLUSH_WAIT_MS = 350;
const STREAM_REMOVED_KIND = 'MSE_STREAM_REMOVED';
const STREAMS_REMOVED_TYPE = 'MSE_STREAMS_REMOVED';
const SMALL_CHUNK_BYTES = 1024;
const MAX_ID_LENGTH_PROBE = 4096;

const removalMessages = (harness) => harness.runtimeMessages.filter((m) => m.type === STREAMS_REMOVED_TYPE);

test('mse_hook reports an evicted capture and the bridge forwards it once and stops exporting it', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const first = openSource(harness);
  first.videoSb.appendBuffer(initSegment(INIT_BYTES));
  first.videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  const evictedId = latestStream(harness).mseId;

  const second = openSource(harness, { video: WEBM_MIME });
  second.videoSb.appendBuffer(new Uint8Array(FRAGMENT_BYTES).fill(0x7a));
  await sleep(REMOVAL_FLUSH_WAIT_MS);

  const removals = removalMessages(harness);
  assert.equal(removals.length, 1);
  assert.deepEqual([...removals[0].mseIds], [evictedId]);
  const { result } = await exportBytes(harness, evictedId);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'NOT_HANDLED');
  const survivor = await exportBytes(harness, latestStream(harness).mseId);
  assert.equal(survivor.result.ok, true);
});

test('mse_hook does not report the eviction of a capture it never announced', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const first = openSource(harness);
  first.videoSb.appendBuffer(initSegment(SMALL_CHUNK_BYTES));
  const second = openSource(harness, { video: WEBM_MIME });
  second.videoSb.appendBuffer(new Uint8Array(FRAGMENT_BYTES).fill(0x7a));
  await sleep(REMOVAL_FLUSH_WAIT_MS);
  assert.equal(harness.portMessages.filter((m) => m && m.kind === STREAM_REMOVED_KIND).length, 0);
  assert.equal(removalMessages(harness).length, 0);
});

test('mse_bridge forwards only removals of streams it announced, once each', async () => {
  const harness = createMseHarness();
  const stream = await captureTracks(harness, { video: true, audio: false });
  const hostileIds = [
    'never_announced',
    42,
    null,
    { toString: () => stream.mseId },
    'x'.repeat(MAX_ID_LENGTH_PROBE)
  ];
  for (const mseId of hostileIds) {
    harness.forgeFromHook(STREAM_REMOVED_KIND, { mseId });
  }
  harness.forgeFromHook(STREAM_REMOVED_KIND, {});
  await sleep(REMOVAL_FLUSH_WAIT_MS);
  assert.equal(removalMessages(harness).length, 0);

  harness.forgeFromHook(STREAM_REMOVED_KIND, { mseId: stream.mseId });
  harness.forgeFromHook(STREAM_REMOVED_KIND, { mseId: stream.mseId });
  await sleep(REMOVAL_FLUSH_WAIT_MS);
  const removals = removalMessages(harness);
  assert.equal(removals.length, 1);
  assert.deepEqual([...removals[0].mseIds], [stream.mseId]);
});

test('mse_bridge batches removals of several streams into one message', async () => {
  const harness = createMseHarness({ realThrottle: true, hookCodeTransform: singleStreamTransform });
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const source = openSource(harness);
    source.videoSb.appendBuffer(initSegment(INIT_BYTES));
    source.videoSb.appendBuffer(mediaFragment());
    await sleep(NOTIFY_SETTLE_MS);
    ids.push(latestStream(harness).mseId);
  }
  await sleep(REAL_REMOVAL_FLUSH_WAIT_MS);
  const removals = removalMessages(harness);
  assert.equal(removals.length, 1);
  assert.deepEqual([...removals[0].mseIds], ids.slice(0, 2));
});

test('mse_bridge reports every known stream as removed when capture is disabled', async () => {
  const harness = createMseHarness();
  const first = await captureTracks(harness, { video: true, audio: false });
  const second = await captureTracks(harness, { video: true, audio: false });
  assert.notEqual(first.mseId, second.mseId);
  for (const listener of harness.storageListeners) {
    listener({ user_settings: { newValue: { enableMseCapture: false } } }, 'sync');
  }
  await sleep(CONFIG_SETTLE_MS);
  const removals = removalMessages(harness);
  assert.equal(removals.length, 1);
  assert.deepEqual([...removals[0].mseIds].sort(), [first.mseId, second.mseId].sort());
  // The hook releases silently: nothing else is announced and the ids stay forgotten.
  assert.equal(harness.portMessages.filter((m) => m && m.kind === STREAM_REMOVED_KIND).length, 0);
  assert.equal((await exportBytes(harness, first.mseId)).result.error, 'NOT_HANDLED');
});

const LIST_STREAMS_TYPE = 'MSE_LIST_STREAMS';

test('mse_bridge answers a list probe with exactly the ids it announced, as strings', async () => {
  const harness = createMseHarness();
  const empty = await harness.dispatchExport({ type: LIST_STREAMS_TYPE });
  assert.deepEqual({ ...empty, mseIds: [...empty.mseIds] }, { ok: true, mseIds: [] });

  const first = await captureTracks(harness, { video: true, audio: false });
  const second = await captureTracks(harness, { video: true, audio: false });
  const listed = await harness.dispatchExport({ type: LIST_STREAMS_TYPE });
  assert.equal(listed.ok, true);
  assert.deepEqual([...listed.mseIds].sort(), [first.mseId, second.mseId].sort());
  assert.equal(listed.mseIds.every((id) => typeof id === 'string'), true);
});

test('mse_bridge drops an id from the list probe once the stream was removed', async () => {
  const harness = createMseHarness();
  const first = await captureTracks(harness, { video: true, audio: false });
  const second = await captureTracks(harness, { video: true, audio: false });
  harness.forgeFromHook(STREAM_REMOVED_KIND, { mseId: first.mseId });
  await sleep(REMOVAL_FLUSH_WAIT_MS);
  const listed = await harness.dispatchExport({ type: LIST_STREAMS_TYPE });
  assert.deepEqual([...listed.mseIds], [second.mseId]);
});

test('mse_bridge answers an empty list probe after capture was disabled', async () => {
  const harness = createMseHarness();
  await captureTracks(harness, { video: true, audio: false });
  for (const listener of harness.storageListeners) {
    listener({ user_settings: { newValue: { enableMseCapture: false } } }, 'sync');
  }
  await sleep(CONFIG_SETTLE_MS);
  const listed = await harness.dispatchExport({ type: LIST_STREAMS_TYPE });
  assert.equal(listed.ok, true);
  assert.deepEqual([...listed.mseIds], []);
});

/* ------------------------------------------------------------ export totals */

test('mse_bridge fails an export whose received bytes do not match the hook totals', async () => {
  let chunkCount = 0;
  // The second slice (the audio track) never reaches the bridge, like a swallowed port failure.
  const harness = createMseHarness({
    chunkTransform: (buffer) => {
      chunkCount += 1;
      return chunkCount === 2 ? 'lost-in-transit' : buffer;
    }
  });
  const stream = await captureTracks(harness);
  const result = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_totals_mismatch',
    mseId: stream.mseId
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'MSE_EXPORT_FAILED');
  assert.equal(blobMessages(harness, 'finalize').length, 0);
  assert.equal(blobMessages(harness, 'abort').length, 1);
});

test('mse_bridge checks only the video total for a video-only export', async () => {
  const harness = createMseHarness();
  const stream = await captureTracks(harness);
  const result = await harness.dispatchExport({
    type: 'EXPORT_MSE_STREAM',
    requestId: 'req_totals_video_only',
    mseId: stream.mseId,
    videoOnly: true
  });
  assert.equal(result.ok, true);
});

/* ------------------------------------------------------------ pull-based export */

const EXPORT_ACK_KIND = 'MSE_EXPORT_ACK';
const EXPORT_CANCEL_KIND = 'MSE_EXPORT_CANCEL';
const EXPORT_DONE_KIND = 'MSE_EXPORT_DONE';
const PULL_FRAGMENT_COUNT = 5;
const PULL_SLICE_COUNT = PULL_FRAGMENT_COUNT + 1;
const MAX_ACTIVE_EXPORTS_PROBE = 4;
const ACK_SETTLE_MS = 60;

/**
 * Builds a gate that holds back the bridge acknowledgements until released.
 * @returns {{ hold: boolean, held: object[], release: () => void }}
 */
function createAckGate() {
  const gate = {
    hold: true,
    held: [],
    release() {
      gate.hold = false;
      for (const { target, data } of gate.held.splice(0)) {
        queueMicrotask(() => {
          if (!target.closed && typeof target.onmessage === 'function') {
            target.onmessage({ data });
          }
        });
      }
    }
  };
  return gate;
}

/**
 * Captures one video track made of an init segment and several media fragments (one slice each).
 * @param {object} harness
 * @param {{ audio?: boolean }} [options]
 * @returns {Promise<object>} The stream summary.
 */
async function captureFragments(harness, { audio = false } = {}) {
  const { videoSb, audioSb } = openSource(harness, { audio: audio ? AUDIO_MIME : '' });
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  if (audio) {
    audioSb.appendBuffer(initSegment(INIT_BYTES));
  }
  for (let i = 0; i < PULL_FRAGMENT_COUNT; i += 1) {
    videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, i + 1));
    if (audio) {
      audioSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, i + 1));
    }
  }
  await sleep(CAPTURE_SETTLE_MS);
  return latestStream(harness);
}

const exportMessage = (requestId, mseId, extra = {}) => ({
  type: 'EXPORT_MSE_STREAM',
  requestId,
  mseId,
  ...extra
});
const portKindCount = (harness, kind, requestId = '') => harness.portMessages.filter(
  (m) => m && m.kind === kind && (!requestId || (m.payload && m.payload.requestId === requestId))
).length;

test('mse_hook posts at most the granted credits before an acknowledgement and finishes once acked', async () => {
  const gate = createAckGate();
  const harness = createMseHarness({ ackGate: gate });
  const stream = await captureFragments(harness);
  const pendingResult = harness.dispatchExport(exportMessage('req_pull_credits', stream.mseId));
  await sleep(ACK_SETTLE_MS);
  const request = harness.portMessages.find((m) => m && m.kind === EXPORT_REQUEST_KIND);
  const credits = request.payload.creditSlices;
  assert.equal(credits >= 1, true);
  assert.equal(credits < PULL_SLICE_COUNT, true);
  assert.equal(portKindCount(harness, EXPORT_CHUNK_KIND), credits);
  assert.equal(portKindCount(harness, EXPORT_DONE_KIND), 0);

  gate.release();
  const result = await pendingResult;
  assert.equal(result.ok, true);
  assert.equal(portKindCount(harness, EXPORT_CHUNK_KIND), PULL_SLICE_COUNT);
  const appends = blobMessages(harness, 'append');
  assert.equal(appends.length, PULL_SLICE_COUNT);
  const bytes = appends.reduce((sum, m) => sum + Buffer.from(m.chunkBase64, 'base64').length, 0);
  assert.equal(bytes, INIT_BYTES + PULL_FRAGMENT_COUNT * FRAGMENT_BYTES);
});

test('mse_bridge acknowledges the slices it drops so a video-only export never stalls', async () => {
  // The hook ignores the video-only flag and sends the audio slices too.
  const harness = createMseHarness({ requestTransform: (payload) => ({ ...payload, videoOnly: false }) });
  const stream = await captureFragments(harness, { audio: true });
  const result = await Promise.race([
    harness.dispatchExport(exportMessage('req_pull_dropped', stream.mseId, { videoOnly: true })),
    sleep(EXPORT_DECLINED_WAIT_MS).then(() => ({ ok: false, error: 'STALLED' }))
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(blobMessages(harness, 'append').map((m) => m.track), Array(PULL_SLICE_COUNT).fill('video'));
});

test('mse_bridge cancels the hook cursor when the export times out', async () => {
  const gate = createAckGate();
  const timerLog = [];
  const harness = createMseHarness({ ackGate: gate, timerLog });
  const stream = await captureFragments(harness);
  const timersBefore = timerLog.length;
  const pendingResult = harness.dispatchExport(exportMessage('req_pull_timeout', stream.mseId));
  const exportTimer = timerLog[timersBefore];
  await sleep(ACK_SETTLE_MS);
  const chunksBeforeTimeout = portKindCount(harness, EXPORT_CHUNK_KIND);
  exportTimer.fn();
  const result = await pendingResult;
  assert.equal(result.error, 'MSE_TIMEOUT');
  assert.equal(portKindCount(harness, EXPORT_CANCEL_KIND, 'req_pull_timeout'), 1);
  gate.release();
  await sleep(ACK_SETTLE_MS);
  assert.equal(portKindCount(harness, EXPORT_CHUNK_KIND), chunksBeforeTimeout);
});

test('mse_bridge cancels the hook cursor when a slice cannot be queued', async () => {
  let chunkCount = 0;
  const harness = createMseHarness({
    chunkTransform: (buffer) => {
      chunkCount += 1;
      return chunkCount === 1 ? { [Symbol.toStringTag]: 'ArrayBuffer', byteLength: -1 } : buffer;
    }
  });
  const stream = await captureFragments(harness);
  const result = await harness.dispatchExport(exportMessage('req_pull_queue_error', stream.mseId));
  assert.equal(result.ok, false);
  assert.equal(result.error, 'MSE_EXPORT_FAILED');
  assert.equal(portKindCount(harness, EXPORT_CANCEL_KIND, 'req_pull_queue_error'), 1);
  await sleep(ACK_SETTLE_MS);
  assert.equal(portKindCount(harness, EXPORT_CHUNK_KIND) < PULL_SLICE_COUNT, true);
  assert.equal(blobMessages(harness, 'abort').length, 1);
});

test('mse_hook refuses an export beyond MAX_ACTIVE_EXPORTS and serves the others', async () => {
  const gate = createAckGate();
  const harness = createMseHarness({ ackGate: gate });
  const stream = await captureFragments(harness);
  const running = [];
  for (let i = 0; i < MAX_ACTIVE_EXPORTS_PROBE; i += 1) {
    running.push(harness.dispatchExport(exportMessage(`req_pull_many_${i}`, stream.mseId)));
  }
  await sleep(ACK_SETTLE_MS);
  const refused = await Promise.race([
    harness.dispatchExport(exportMessage('req_pull_many_extra', stream.mseId)),
    sleep(EXPORT_DECLINED_WAIT_MS).then(() => ({ ok: false, error: 'STALLED' }))
  ]);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'MSE_EXPORT_FAILED');
  gate.release();
  const results = await Promise.all(running);
  assert.deepEqual(results.map((result) => result.ok), Array(MAX_ACTIVE_EXPORTS_PROBE).fill(true));
});

test('mse_hook exports the snapshot it started with when the capture changes mid-export', async () => {
  const gate = createAckGate();
  const harness = createMseHarness({ ackGate: gate });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  for (let i = 0; i < PULL_FRAGMENT_COUNT; i += 1) {
    videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, i + 1));
  }
  await sleep(CAPTURE_SETTLE_MS);
  const stream = latestStream(harness);
  const pendingResult = harness.dispatchExport(exportMessage('req_pull_snapshot', stream.mseId));
  await sleep(ACK_SETTLE_MS);
  // A quality switch resets the track while the export is still being pulled.
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x7f));
  gate.release();
  const result = await pendingResult;
  assert.equal(result.ok, true);
  const appended = blobMessages(harness, 'append')
    .reduce((sum, m) => sum + Buffer.from(m.chunkBase64, 'base64').length, 0);
  assert.equal(appended, INIT_BYTES + PULL_FRAGMENT_COUNT * FRAGMENT_BYTES);
});

test('mse_hook serves a second export of the same stream after the first one finished', async () => {
  const harness = createMseHarness();
  const stream = await captureFragments(harness);
  const first = await exportBytes(harness, stream.mseId);
  const second = await exportBytes(harness, stream.mseId);
  assert.equal(first.result.ok, true);
  assert.equal(second.result.ok, true);
  assert.equal(first.video.length, INIT_BYTES + PULL_FRAGMENT_COUNT * FRAGMENT_BYTES);
  assert.deepEqual(second.video, first.video);
});

/* ------------------------------------------------------------ CMAF segment starts */

const STYP_HEADER = [0x73, 0x74, 0x79, 0x70];
const SIDX_HEADER = [0x73, 0x69, 0x64, 0x78];
const EMSG_HEADER = [0x65, 0x6d, 0x73, 0x67];
const SMALL_SEGMENT_BYTES = FRAGMENT_BYTES;
const SEGMENT_STARTS = Object.freeze([
  ['styp', STYP_HEADER],
  ['sidx', SIDX_HEADER],
  ['emsg', EMSG_HEADER]
]);

/**
 * Counts the distinct streams announced with the test video mime.
 * @param {object} harness
 * @returns {number}
 */
function countOwnStreams(harness) {
  return new Set(
    harness.runtimeMessages
      .filter((m) => m.type === 'MSE_STREAM_UPDATED' && m.stream.videoMime === VIDEO_MIME)
      .map((m) => m.stream.mseId)
  ).size;
}

for (const [name, header] of SEGMENT_STARTS) {
  test(`mse_hook closes the init run at a ${name} segment and re-attaches from it with the init only`, async () => {
    const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
    const { videoSb } = openSource(harness);
    videoSb.appendBuffer(initSegment(INIT_BYTES, VIDEO_INIT_FILL));
    videoSb.appendBuffer(boxOfType(header, SMALL_SEGMENT_BYTES, 0x01));
    videoSb.appendBuffer(boxOfType(header, SMALL_SEGMENT_BYTES, 0x02));
    await sleep(CAPTURE_SETTLE_MS);
    await evictThroughClosedStream(harness);

    videoSb.appendBuffer(boxOfType(header, SMALL_SEGMENT_BYTES, 0x03));
    await sleep(CAPTURE_SETTLE_MS);
    assert.equal(countOwnStreams(harness), 2);
    const { result, video } = await exportBytes(harness, latestStream(harness).mseId);
    assert.equal(result.ok, true);
    // The init alone is seeded: earlier media segments never leak into it.
    assert.equal(video.length, INIT_BYTES + SMALL_SEGMENT_BYTES);
    assert.equal(video[INIT_BYTES - 1], VIDEO_INIT_FILL);
    assert.equal(video[video.length - 1], 0x03);
  });
}

test('mse_hook re-attaches from a sidx segment that is followed by its moof', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES, VIDEO_INIT_FILL));
  videoSb.appendBuffer(boxOfType(SIDX_HEADER, SMALL_SEGMENT_BYTES, 0x01));
  videoSb.appendBuffer(mediaFragment(SMALL_SEGMENT_BYTES, 0x01));
  await sleep(CAPTURE_SETTLE_MS);
  await evictThroughClosedStream(harness);
  videoSb.appendBuffer(boxOfType(SIDX_HEADER, SMALL_SEGMENT_BYTES, 0x02));
  videoSb.appendBuffer(mediaFragment(SMALL_SEGMENT_BYTES, 0x02));
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(countOwnStreams(harness), 2);
  const { video } = await exportBytes(harness, latestStream(harness).mseId);
  assert.equal(video.length, INIT_BYTES + 2 * SMALL_SEGMENT_BYTES);
});

test('mse_hook resets the track on a quality-switch init after styp segments', async () => {
  const harness = createMseHarness();
  const { ms, videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(boxOfType(STYP_HEADER, SMALL_SEGMENT_BYTES, 0x01));
  videoSb.appendBuffer(boxOfType(STYP_HEADER, SMALL_SEGMENT_BYTES, 0x02));
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(boxOfType(STYP_HEADER, SMALL_SEGMENT_BYTES, 0x03));
  ms.endOfStream();
  await sleep(NOTIFY_SETTLE_MS);
  assert.equal(latestStream(harness).totalBytes, INIT_BYTES + SMALL_SEGMENT_BYTES);
});

test('mse_hook never re-attaches on an append that does not start a segment', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  await evictThroughClosedStream(harness);
  videoSb.appendBuffer(new Uint8Array(FRAGMENT_BYTES).fill(0x55));
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(countOwnStreams(harness), 1);
});

test('mse_hook keeps a separate moov box in the init run but closes it on anything else', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES, VIDEO_INIT_FILL));
  videoSb.appendBuffer(boxOfType([0x6d, 0x6f, 0x6f, 0x76], INIT_BYTES, VIDEO_INIT_FILL + 1));
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x01));
  await sleep(CAPTURE_SETTLE_MS);
  await evictThroughClosedStream(harness);
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x02));
  await sleep(CAPTURE_SETTLE_MS);
  const { video } = await exportBytes(harness, latestStream(harness).mseId);
  assert.equal(video.length, 2 * INIT_BYTES + FRAGMENT_BYTES);
});

/* ------------------------------------------------------------ memory bounds and live capture safety */

const TRACKED_URL_LIMIT = 2;
const ACTIVITY_GAP_MS = 5;
const OVER_CAP_INIT_BYTES = 1100 * 1024;

test('mse_hook forgets the oldest tracked blob URLs so a late revoke cannot mark a capture stale', async () => {
  const harness = createMseHarness({
    uniqueBlobUrls: true,
    hookCodeTransform: (code) => replaceExactlyOnce(
      replaceExactlyOnce(code, 'MAX_ACTIVE_STREAMS: 16', 'MAX_ACTIVE_STREAMS: 2'),
      'MAX_TRACKED_BLOB_URLS: 64',
      `MAX_TRACKED_BLOB_URLS: ${TRACKED_URL_LIMIT}`
    )
  });
  const first = openSource(harness);
  first.videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x01));
  await sleep(ACTIVITY_GAP_MS);
  const second = openSource(harness);
  second.videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x02));
  await sleep(ACTIVITY_GAP_MS);
  first.videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x03));
  await sleep(CONFIG_SETTLE_MS);
  const [firstId, secondId] = [...new Set(
    harness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED').map((m) => m.stream.mseId)
  )];
  assert.notEqual(firstId, secondId);

  // A third URL pushes the first one out of the tracked set; revoking it must not make the first capture stale.
  const third = openSource(harness, { video: WEBM_MIME });
  harness.fakeWindow.URL.revokeObjectURL(first.url);
  third.videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x04));
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal((await exportBytes(harness, firstId)).result.ok, true);
  assert.equal((await exportBytes(harness, secondId)).result.ok, false);
});

test('mse_hook drops the stored inits of a closed MediaSource', async () => {
  const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
  const source = openSource(harness);
  source.videoSb.appendBuffer(initSegment(INIT_BYTES));
  source.videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  source.ms.readyState = 'closed';
  const filler = await evictThroughClosedStream(harness);
  assert.equal(filler.readyState, 'closed');
  // Even if the source looks open again, nothing is left to re-attach from.
  source.ms.readyState = 'open';
  source.videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(countOwnStreams(harness), 1);
});

test('mse_hook reports a removal when a capped stream releases an emptied entry', async () => {
  const harness = createMseHarness({ configTransform: minimumCapTransform });
  await sleep(CONFIG_SETTLE_MS);
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CONFIG_SETTLE_MS);
  const announcedId = latestStream(harness).mseId;
  // A quality-switch init larger than the cap empties the track and cannot be stored.
  videoSb.appendBuffer(initSegment(OVER_CAP_INIT_BYTES));
  await sleep(REMOVAL_FLUSH_WAIT_MS);
  const removals = removalMessages(harness);
  assert.equal(removals.length, 1);
  assert.deepEqual([...removals[0].mseIds], [announcedId]);
});

test('mse_hook re-attach evicts a closed capture but never one that is only revoked', async () => {
  const harness = createMseHarness({ uniqueBlobUrls: true, hookCodeTransform: singleStreamTransform });
  const { videoSb } = openSource(harness);
  videoSb.appendBuffer(initSegment(INIT_BYTES));
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  const other = openSource(harness, { video: WEBM_MIME });
  other.videoSb.appendBuffer(new Uint8Array(FRAGMENT_BYTES).fill(0x7a));
  await sleep(CONFIG_SETTLE_MS);
  harness.fakeWindow.URL.revokeObjectURL(other.url);

  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(countOwnStreams(harness), 1);

  other.ms.readyState = 'closed';
  videoSb.appendBuffer(mediaFragment());
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(countOwnStreams(harness), 2);
});

test('mse_bridge answers a failed export once even when EXPORT_DONE arrives after the failure', async () => {
  const harness = createMseHarness({
    chunkTransform: () => ({ [Symbol.toStringTag]: 'ArrayBuffer', byteLength: -1 })
  });
  const stream = await captureFragments(harness);
  const result = await harness.dispatchExport(exportMessage('req_done_after_failure', stream.mseId));
  assert.equal(result.error, 'MSE_EXPORT_FAILED');
  harness.forgeFromHook(EXPORT_DONE_KIND, { requestId: 'req_done_after_failure', ok: true, videoBytes: 1 });
  await sleep(ACK_SETTLE_MS);
  assert.equal(blobMessages(harness, 'abort').length, 1);
  assert.equal(blobMessages(harness, 'finalize').length, 0);
});

/* ------------------------------------------------------------ DRM init detection */

function drmU16(value) {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, value, false);
  return out;
}

function drmU32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function drmAscii(text) {
  return new Uint8Array([...text].map((ch) => ch.charCodeAt(0)));
}

function drmFullBox(type, version, flags, fields) {
  const hdr = new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return buildIsoBox(type, [hdr, ...fields]);
}

function buildRealFmp4InitParts({
  handler = 'vide',
  entryType = handler === 'vide' ? 'avc1' : 'mp4a',
  withSinf = false,
  withPssh = false,
  audioVersion = 0
} = {}) {
  const ftyp = buildIsoBox('ftyp', [drmAscii('isom'), drmU32(0), drmAscii('isomiso6')]);
  const mvhd = drmFullBox('mvhd', 0, 0, [drmU32(0), drmU32(0), drmU32(1000), drmU32(0), new Uint8Array(80)]);
  const tkhd = drmFullBox('tkhd', 0, 3, [drmU32(0), drmU32(0), drmU32(1), drmU32(0), drmU32(0), new Uint8Array(60)]);
  const mdhd = drmFullBox('mdhd', 0, 0, [drmU32(0), drmU32(0), drmU32(1000), drmU32(0), drmU32(0)]);
  const hdlr = drmFullBox('hdlr', 0, 0, [drmU32(0), drmAscii(handler), new Uint8Array(13)]);
  let entryHeader;
  if (handler === 'vide') {
    entryHeader = new Uint8Array(78);
  } else {
    const extraBytes = audioVersion === 2 ? 54 : (audioVersion === 1 ? 34 : 18);
    entryHeader = new Uint8Array(8 + 2 + extraBytes);
    entryHeader.set(drmU16(audioVersion), 8);
  }
  const children = withSinf ? [buildIsoBox('sinf', [buildIsoBox('frma', [drmAscii('avc1')])])] : [];
  const sampleEntry = buildIsoBox(entryType, [entryHeader, ...children]);
  const stsd = drmFullBox('stsd', 0, 0, [drmU32(1), sampleEntry]);
  const trak = buildIsoBox('trak', [
    tkhd,
    buildIsoBox('mdia', [mdhd, hdlr, buildIsoBox('minf', [buildIsoBox('stbl', [stsd])])])
  ]);
  const moovChildren = [mvhd, trak];
  if (withPssh) {
    moovChildren.push(drmFullBox('pssh', 0, 0, [new Uint8Array(16), drmU32(0)]));
  }
  const moov = buildIsoBox('moov', moovChildren);
  return { ftyp, moov };
}

function concatParts(parts) {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

function buildWebmInit({ encrypted = false, compressed = false, markerBytes = false } = {}) {
  const ebml = buildEbmlElement(0x1a45dfa3, [new Uint8Array([0x42, 0x86, 0x81, 0x01])]);
  const infoPayload = markerBytes
    // Embed raw 0x50 0x35 ('P5') and 0x6d 0x80 inside Info/MuxingApp to prove no byte-scan false positive.
    ? buildEbmlElement(0x4d80, [new Uint8Array([0x50, 0x35, 0x6d, 0x80, 0x41])])
    : buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])]);
  const info = buildEbmlElement(0x1549a966, [infoPayload]);
  const trackFields = [
    buildEbmlElement(0xd7, [new Uint8Array([0x01])]),
    buildEbmlElement(0x83, [new Uint8Array([0x01])])
  ];
  if (markerBytes) {
    // CodecPrivate carrying raw 0x50 0x35 bytes.
    trackFields.push(buildEbmlElement(0x63a2, [new Uint8Array([0x00, 0x50, 0x35, 0xff])]));
  }
  if (encrypted || compressed) {
    const encodingInner = encrypted
      ? buildEbmlElement(0x5035, [buildEbmlElement(0x47e1, [new Uint8Array([0x05])])])
      : buildEbmlElement(0x5034, [buildEbmlElement(0x4254, [new Uint8Array([0x03])])]);
    const contentEncoding = buildEbmlElement(0x6240, [encodingInner]);
    trackFields.push(buildEbmlElement(0x6d80, [contentEncoding]));
  }
  const trackEntry = buildEbmlElement(0xae, trackFields);
  const tracks = buildEbmlElement(0x1654ae6b, [trackEntry]);
  // Segment with 8-byte unknown/streaming size VINT (0x01ffffffffffffff), as real MSE WebM streams emit.
  const segmentHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  return concatParts([ebml, segmentHeader, info, tracks]);
}

test('mse_hook ignores ISO BMFF DRM tracks (encv, enca, pssh, visual and audio v0/v1/v2 sinf), drops partial captures, and resumes on a clear init', async () => {
  const drmFixtures = [
    ['encv', buildRealFmp4InitParts({ handler: 'vide', entryType: 'encv' })],
    ['enca', buildRealFmp4InitParts({ handler: 'soun', entryType: 'enca' })],
    ['pssh', buildRealFmp4InitParts({ handler: 'vide', entryType: 'avc1', withPssh: true })],
    ['visual sinf', buildRealFmp4InitParts({ handler: 'vide', entryType: 'avc1', withSinf: true })],
    ['audio v0 sinf', buildRealFmp4InitParts({ handler: 'soun', entryType: 'mp4a', withSinf: true, audioVersion: 0 })],
    ['audio v1 sinf', buildRealFmp4InitParts({ handler: 'soun', entryType: 'mp4a', withSinf: true, audioVersion: 1 })],
    ['audio v2 sinf', buildRealFmp4InitParts({ handler: 'soun', entryType: 'mp4a', withSinf: true, audioVersion: 2 })]
  ];

  for (const [label, parts] of drmFixtures) {
    const harness = createMseHarness({ hookCodeTransform: singleStreamTransform });
    // First open a clear stream: the DRM stream must neither announce itself nor evict the clear one.
    const clear = openSource(harness);
    const clearParts = buildRealFmp4InitParts({ handler: 'vide', entryType: 'avc1' });
    clear.videoSb.appendBuffer(concatParts([clearParts.ftyp, clearParts.moov]));
    clear.videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x22));
    await sleep(CAPTURE_SETTLE_MS);
    const clearStreamId = latestStream(harness).mseId;

    const drm = openSource(harness, {
      video: parts === drmFixtures[1][1] ? '' : VIDEO_MIME,
      audio: parts === drmFixtures[1][1] ? AUDIO_MIME : ''
    });
    const sb = drm.videoSb || drm.audioSb;
    sb.appendBuffer(concatParts([parts.ftyp, parts.moov]));
    sb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x33));
    await sleep(CAPTURE_SETTLE_MS);

    assert.equal(countOwnStreams(harness), 1, label);
    const exportedClear = await exportBytes(harness, clearStreamId);
    assert.equal(exportedClear.result.ok, true, label);
  }

  // Clear audio announced first, then encrypted video init arrives: announced stream is removed, and a later clear period recovers.
  const mixed = createMseHarness();
  const { videoSb, audioSb } = openSource(mixed, { video: VIDEO_MIME, audio: AUDIO_MIME });
  const clearAudio = buildRealFmp4InitParts({ handler: 'soun', entryType: 'mp4a' });
  audioSb.appendBuffer(concatParts([clearAudio.ftyp, clearAudio.moov]));
  audioSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x10));
  await sleep(CAPTURE_SETTLE_MS);
  const partialId = latestStream(mixed).mseId;

  const drmVideo = buildRealFmp4InitParts({ handler: 'vide', entryType: 'encv' });
  videoSb.appendBuffer(concatParts([drmVideo.ftyp, drmVideo.moov]));
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x11));
  await sleep(REMOVAL_FLUSH_WAIT_MS);
  assert.equal(removalMessages(mixed).some((m) => m.mseIds.includes(partialId)), true);

  // Transition to a clear period on both tracks (audio init arriving BEFORE video init): both tracks are captured.
  const clearVideo = buildRealFmp4InitParts({ handler: 'vide', entryType: 'avc1' });
  audioSb.appendBuffer(concatParts([clearAudio.ftyp, clearAudio.moov]));
  videoSb.appendBuffer(concatParts([clearVideo.ftyp, clearVideo.moov]));
  videoSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x44));
  audioSb.appendBuffer(mediaFragment(FRAGMENT_BYTES, 0x45));
  await sleep(CAPTURE_SETTLE_MS);
  const recovered = latestStream(mixed);
  assert.notEqual(recovered.mseId, partialId);
  const exported = await exportBytes(mixed, recovered.mseId);
  assert.equal(exported.result.ok, true);
  assert.equal(exported.video.length, clearVideo.ftyp.byteLength + clearVideo.moov.byteLength + FRAGMENT_BYTES);
  assert.equal(exported.audio.length, clearAudio.ftyp.byteLength + clearAudio.moov.byteLength + FRAGMENT_BYTES);
});

test('mse_hook detects DRM across split ftyp and moov appends and skips copying encrypted media fragments', async () => {
  const harness = createMseHarness();
  const { videoSb } = openSource(harness);
  const { ftyp, moov } = buildRealFmp4InitParts({ handler: 'vide', entryType: 'avc1', withSinf: true });
  const moovHalf = Math.floor(moov.byteLength / 2);

  videoSb.appendBuffer(ftyp);
  videoSb.appendBuffer(moov.slice(0, moovHalf));
  videoSb.appendBuffer(moov.slice(moovHalf));

  // Wrap ArrayBuffer.prototype.slice on a fragment buffer: encrypted media fragments must not even be sliced/copied.
  const encryptedFragment = mediaFragment(FRAGMENT_BYTES, 0x99);
  let sliceCalls = 0;
  encryptedFragment.buffer.slice = () => {
    sliceCalls += 1;
    throw new Error('encrypted fragment should not be copied');
  };
  videoSb.appendBuffer(encryptedFragment);
  await sleep(CAPTURE_SETTLE_MS);

  assert.equal(sliceCalls, 0);
  assert.equal(countOwnStreams(harness), 0);
});

test('mse_hook ignores WebM ContentEncryption tracks without false positives on ContentCompression or raw 0x5035 bytes', async () => {
  const webmCluster = concatParts([new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x84]), new Uint8Array(FRAGMENT_BYTES).fill(0x55)]);

  const drmHarness = createMseHarness();
  const drmSource = openSource(drmHarness, { video: WEBM_MIME });
  drmSource.videoSb.appendBuffer(buildWebmInit({ encrypted: true }));
  drmSource.videoSb.appendBuffer(webmCluster);
  await sleep(CAPTURE_SETTLE_MS);
  assert.equal(drmHarness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED').length, 0);

  const clearHarness = createMseHarness();
  const clearSource = openSource(clearHarness, { video: WEBM_MIME });
  const clearInit = buildWebmInit({ encrypted: false, compressed: true, markerBytes: true });
  clearSource.videoSb.appendBuffer(clearInit);
  clearSource.videoSb.appendBuffer(webmCluster);
  await sleep(CAPTURE_SETTLE_MS);
  const updates = clearHarness.runtimeMessages.filter((m) => m.type === 'MSE_STREAM_UPDATED');
  assert.ok(updates.length >= 1);
  const exported = await exportBytes(clearHarness, updates.at(-1).stream.mseId);
  assert.equal(exported.result.ok, true);
  assert.equal(exported.video.length, clearInit.byteLength + webmCluster.byteLength);
});
