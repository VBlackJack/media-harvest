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
import { toErrorCode } from '../src/shared/error_codes.js';

test('a known internal code passes through', () => {
  assert.equal(toErrorCode(new Error('STREAM_TOO_LARGE'), 'FALLBACK'), 'STREAM_TOO_LARGE');
  assert.equal(toErrorCode({ message: 'INVALID_KEY' }, 'FALLBACK'), 'INVALID_KEY');
});

test('HTTP style codes pass through, with an underscore or a space', () => {
  assert.equal(toErrorCode(new Error('HTTP_404'), 'FALLBACK'), 'HTTP_404');
  assert.equal(toErrorCode(new Error('HTTP 503'), 'FALLBACK'), 'HTTP 503');
});

test('an arbitrary English message gives the fallback', () => {
  assert.equal(toErrorCode(new TypeError('Failed to fetch'), 'STREAM_ERROR'), 'STREAM_ERROR');
  assert.equal(toErrorCode(new Error('Cannot read properties of undefined'), 'BUILD_FAILED'), 'BUILD_FAILED');
  assert.equal(toErrorCode(new Error('http_404'), 'FALLBACK'), 'FALLBACK');
  assert.equal(toErrorCode(new Error(''), 'FALLBACK'), 'FALLBACK');
});

test('non-Error input gives the fallback', () => {
  assert.equal(toErrorCode(null, 'FALLBACK'), 'FALLBACK');
  assert.equal(toErrorCode(undefined, 'FALLBACK'), 'FALLBACK');
  assert.equal(toErrorCode('STREAM_TOO_LARGE', 'FALLBACK'), 'FALLBACK');
  assert.equal(toErrorCode(42, 'FALLBACK'), 'FALLBACK');
  assert.equal(toErrorCode({ message: 404 }, 'FALLBACK'), 'FALLBACK');
  assert.equal(toErrorCode({}, 'FALLBACK'), 'FALLBACK');
});

test('a missing fallback defaults to STREAM_ERROR, as the Stream Saver did', () => {
  assert.equal(toErrorCode(new Error('Failed to fetch')), 'STREAM_ERROR');
  assert.equal(toErrorCode(null), 'STREAM_ERROR');
  assert.equal(toErrorCode(new Error('INVALID_KEY')), 'INVALID_KEY');
});
