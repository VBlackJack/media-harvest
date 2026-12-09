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

import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { NATIVE_HOST } from '../src/config/constants.js';
import {
  checkCompanionStatus,
  downloadWithCompanion,
  normalizeNativeHostError,
  resetCompanionStatusCache,
  stripKnownMediaExtension
} from '../src/background/companion_client.js';

const originalChrome = globalThis.chrome;
let nativeCalls = [];
let nativeImpl = null;

beforeEach(() => {
  nativeCalls = [];
  nativeImpl = async (hostName, message) => {
    if (message.action === NATIVE_HOST.ACTION_PING) {
      return { ok: true, hostVersion: NATIVE_HOST.RECOMMENDED_HOST_VERSION };
    }
    return { ok: true };
  };
  resetCompanionStatusCache();
  globalThis.chrome = {
    runtime: {
      sendNativeMessage: async (hostName, message) => {
        nativeCalls.push(message);
        return nativeImpl(hostName, message);
      }
    },
    storage: { sync: { get: async () => ({}) } }
  };
});

afterEach(() => {
  globalThis.chrome = originalChrome;
});

test('stripKnownMediaExtension strips only known media extensions and the given target extension', () => {
  assert.equal(stripKnownMediaExtension('clip.mp4'), 'clip');
  assert.equal(stripKnownMediaExtension('CLIP.MP4'), 'CLIP');
  assert.equal(stripKnownMediaExtension('example.com_clip'), 'example.com_clip');
  assert.equal(stripKnownMediaExtension('Mr. Bean at the beach'), 'Mr. Bean at the beach');
  assert.equal(stripKnownMediaExtension('Stickers v1.2'), 'Stickers v1.2');
  assert.equal(stripKnownMediaExtension('archive.zip'), 'archive.zip');
  assert.equal(stripKnownMediaExtension('archive.zip', 'zip'), 'archive');
  assert.equal(stripKnownMediaExtension('folder.d/clip'), 'folder.d/clip');
});

test('companion download sends a stem the host maps to clip.<ext>, not clip.mp4.mp4', async () => {
  await downloadWithCompanion({ url: 'https://example.com/v', filename: 'clip.mp4' });
  const request = nativeCalls.find((call) => call.action === NATIVE_HOST.ACTION_DOWNLOAD);
  // The host removes the last dot-suffix of what it receives, so exactly the placeholder suffix must remain.
  assert.equal(request.filename, 'clip.bin');
});

test('companion download keeps dots that are part of the stem', async () => {
  await downloadWithCompanion({ url: 'https://example.com/v', filename: 'example.com_clip.mp4' });
  const request = nativeCalls.find((call) => call.action === NATIVE_HOST.ACTION_DOWNLOAD);
  assert.equal(request.filename, 'example.com_clip.bin');
});

test('normalizeNativeHostError maps native host connection failures to COMPANION_UNAVAILABLE', () => {
  const missing = [
    'Specified native messaging host not found.',
    'Access to the specified native messaging host is forbidden.',
    'No such native application com.mediaharvest.companion'
  ];
  for (const text of missing) {
    assert.equal(normalizeNativeHostError(text, 'COMPANION_FAILED'), 'COMPANION_UNAVAILABLE', text);
  }
  assert.equal(normalizeNativeHostError('Native host has exited.', 'COMPANION_FAILED'), 'Native host has exited.');
  assert.equal(normalizeNativeHostError('', 'COMPANION_FAILED'), 'COMPANION_FAILED');
  assert.equal(normalizeNativeHostError(undefined, 'COMPANION_FAILED'), 'COMPANION_FAILED');
});

test('a missing native host surfaces COMPANION_UNAVAILABLE from the status probe and the download', async () => {
  nativeImpl = async () => {
    throw new Error('Specified native messaging host not found.');
  };
  const status = await checkCompanionStatus();
  assert.equal(status.available, false);
  assert.equal(status.error, 'COMPANION_UNAVAILABLE');

  resetCompanionStatusCache();
  await assert.rejects(
    () => downloadWithCompanion({ url: 'https://example.com/v', filename: 'clip' }),
    { message: 'COMPANION_UNAVAILABLE' }
  );
});

test('a Firefox disconnect with a missing native application maps to COMPANION_UNAVAILABLE', async () => {
  globalThis.chrome.runtime.connectNative = () => {
    const disconnectListeners = [];
    globalThis.chrome.runtime.lastError = { message: 'No such native application com.mediaharvest.companion' };
    return {
      onMessage: { addListener: () => {} },
      onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
      postMessage: () => queueMicrotask(() => disconnectListeners.forEach((fn) => fn())),
      disconnect: () => {}
    };
  };
  await assert.rejects(
    () => downloadWithCompanion({ url: 'https://example.com/v', filename: 'clip' }),
    { message: 'COMPANION_UNAVAILABLE' }
  );
});
