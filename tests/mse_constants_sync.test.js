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
import { LIMITS, MESSAGE_TYPES, MSE_CONSTANTS } from '../src/config/constants.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOOK_CODE = fs.readFileSync(path.join(ROOT, 'src/content/mse_hook.js'), 'utf8');
const BRIDGE_CODE = fs.readFileSync(path.join(ROOT, 'src/content/mse_bridge.js'), 'utf8');

// Records every frozen object so the file-local configs of the classic scripts can be read back.
const FREEZE_RECORDER_PRELUDE = `
  globalThis.__frozenObjects = [];
  const nativeFreeze = Object.freeze;
  Object.freeze = function recordingFreeze(target) {
    globalThis.__frozenObjects.push(target);
    return nativeFreeze(target);
  };
`;

/**
 * Runs a MAIN-world classic script without a window and returns its top-level frozen config
 * (the frozen object that carries WINDOW_SOURCE).
 * @param {string} code
 * @param {string} name
 * @returns {object}
 */
function readLocalConfig(code, name) {
  const context = vm.createContext({});
  vm.runInContext(FREEZE_RECORDER_PRELUDE, context);
  vm.runInContext(code, context, { filename: name });
  const frozen = vm.runInContext('globalThis.__frozenObjects', context);
  const config = frozen.find((item) => Object.hasOwn(item, 'WINDOW_SOURCE'));
  assert.ok(config, `${name} must freeze its config before the window guard`);
  return config;
}

const hookConfig = readLocalConfig(HOOK_CODE, 'mse_hook.js');
const bridgeConfig = readLocalConfig(BRIDGE_CODE, 'mse_bridge.js');

test('hook and bridge agree on every protocol event name', () => {
  assert.deepEqual(
    { ...hookConfig.EVENTS },
    { ...bridgeConfig.EVENTS }
  );
});

test('hook and bridge window source and URL prefix match MSE_CONSTANTS', () => {
  assert.equal(hookConfig.WINDOW_SOURCE, MSE_CONSTANTS.WINDOW_SOURCE);
  assert.equal(bridgeConfig.WINDOW_SOURCE, MSE_CONSTANTS.WINDOW_SOURCE);
  assert.equal(hookConfig.URL_PREFIX, MSE_CONSTANTS.URL_PREFIX);
});

test('bridge runtime message names match MESSAGE_TYPES', () => {
  for (const [key, value] of Object.entries(bridgeConfig.RUNTIME_MESSAGES)) {
    assert.equal(MESSAGE_TYPES[key], value, key);
  }
});

test('bridge handles the list probe the service worker sends', () => {
  assert.equal(bridgeConfig.RUNTIME_MESSAGES.MSE_LIST_STREAMS, MESSAGE_TYPES.MSE_LIST_STREAMS);
  assert.equal(MSE_CONSTANTS.FRAME_PROBE_TIMEOUT_MS > 0, true);
});

test('bridge id bounds match MSE_CONSTANTS', () => {
  assert.equal(bridgeConfig.MAX_MSE_ID_LENGTH, MSE_CONSTANTS.MAX_MSE_ID_LENGTH);
  assert.equal(bridgeConfig.MAX_KNOWN_STREAMS, MSE_CONSTANTS.MAX_REMOVAL_IDS);
});

test('hook and bridge agree on track names', () => {
  assert.deepEqual({ ...hookConfig.TRACKS }, { ...bridgeConfig.TRACKS });
});

test('the hook keeps an export cursor at least twice as long as the bridge export timeout', () => {
  assert.equal(hookConfig.EXPORT_CURSOR_IDLE_TTL_MS >= 2 * bridgeConfig.EXPORT_TIMEOUT_MS, true);
});

test('the credits the bridge grants fit the hook credit bounds', () => {
  assert.equal(bridgeConfig.EXPORT_CREDIT_SLICES >= 1, true);
  assert.equal(bridgeConfig.EXPORT_CREDIT_SLICES <= hookConfig.MAX_CREDIT_SLICES, true);
});

test('bridge captured URL and title bounds mirror LIMITS', () => {
  assert.equal(bridgeConfig.MAX_CAPTURED_URL_CHARS, LIMITS.MAX_CAPTURED_URL_CHARS);
  assert.equal(bridgeConfig.MAX_CAPTURED_TITLE_CHARS, LIMITS.MAX_CAPTURED_TITLE_CHARS);
});

test('hook and bridge default buffer cap mirror MSE_CONSTANTS', () => {
  assert.equal(hookConfig.DEFAULT_BUFFER_CAP_BYTES, MSE_CONSTANTS.DEFAULT_BUFFER_CAP_BYTES);
  assert.equal(bridgeConfig.DEFAULT_BUFFER_CAP_BYTES, MSE_CONSTANTS.DEFAULT_BUFFER_CAP_BYTES);
});
