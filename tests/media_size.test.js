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
import { deduplicateMedia, resolveMediaSizeBytes } from '../src/shared/media_classifier.js';
import { mergeCapturedMediaEntry } from '../src/shared/stream_selector.js';

const URL_A = 'https://cdn.example.com/a.mp4';

test('resolveMediaSizeBytes reads the complete size of a partial response from Content-Range', () => {
  const partial = (contentRange) => resolveMediaSizeBytes({ statusCode: 206, contentLength: '12288', contentRange });
  assert.equal(partial('bytes 0-12287/5200000'), 5200000);
  assert.equal(partial('BYTES 100-199/300'), 300);
  assert.equal(partial(''), 0);
  assert.equal(partial('bytes 0-12287/*'), 0);
  assert.equal(partial('bytes 0-12287/abc'), 0);
  assert.equal(partial('bytes 0-1/99999999999999999999'), 0);
  assert.equal(partial('items 0-1/500'), 0);
});

test('resolveMediaSizeBytes keeps Content-Length for complete responses and 0 when unknown', () => {
  assert.equal(resolveMediaSizeBytes({ statusCode: 200, contentLength: '4096' }), 4096);
  assert.equal(resolveMediaSizeBytes({ statusCode: 200, contentLength: '4096', contentRange: 'bytes 0-1/9' }), 4096);
  assert.equal(resolveMediaSizeBytes({ statusCode: 304 }), 0);
  assert.equal(resolveMediaSizeBytes({ statusCode: 200, contentLength: '-5' }), 0);
  assert.equal(resolveMediaSizeBytes({ statusCode: 200, contentLength: '99999999999999999999' }), 0);
});

test('mergeCapturedMediaEntry keeps the known size when a later response for the URL has none', () => {
  const merged = mergeCapturedMediaEntry([{ url: URL_A, sizeBytes: 500 }], { url: URL_A, sizeBytes: 0 }, 10);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sizeBytes, 500);
  assert.equal(mergeCapturedMediaEntry([{ url: URL_A, sizeBytes: 500 }], { url: URL_A, sizeBytes: 700 }, 10)[0].sizeBytes, 700);
});

test('mergeCapturedMediaEntry never gives a manifest a size', () => {
  const merged = mergeCapturedMediaEntry([{ url: URL_A, sizeBytes: 500 }], { url: URL_A, sizeBytes: 0, isStream: true }, 10);
  assert.equal(merged[0].sizeBytes, 0);
});

test('deduplicateMedia never lets an unknown size erase a known one', () => {
  assert.equal(deduplicateMedia([{ url: URL_A, sizeBytes: 500 }, { url: URL_A, sizeBytes: 0 }])[0].sizeBytes, 500);
  assert.equal(deduplicateMedia([{ url: URL_A, sizeBytes: 500 }, { url: URL_A }])[0].sizeBytes, 500);
});
