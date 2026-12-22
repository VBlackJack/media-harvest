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

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { DOWNLOAD_ERROR_CODES, LIMITS, MESSAGE_TYPES, OFFSCREEN_MESSAGE_TARGET } from '../src/config/constants.js';

const prevChrome = globalThis.chrome;
const prevFetch = globalThis.fetch;
const broadcasts = [];

globalThis.chrome = {
  runtime: {
    sendMessage: async (message) => {
      broadcasts.push(message);
      return { ok: true };
    }
  }
};

const { dispatchOffscreenMessage } = await import('../src/offscreen/offscreen.js');

after(() => {
  globalThis.chrome = prevChrome;
  globalThis.fetch = prevFetch;
});

const build = (url, requestId = 'req-file') => new Promise((resolve) => {
  dispatchOffscreenMessage(
    { target: OFFSCREEN_MESSAGE_TARGET, type: MESSAGE_TYPES.OFFSCREEN_BUILD_FILE_BLOB, requestId, url },
    {},
    resolve
  );
});

/** Serves one response and counts the requests. */
function serve(body, init) {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    return new Response(body, init);
  };
  return calls;
}

test('a fetched file is exposed as a Blob URL with progress', async () => {
  serve(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'video/mp4' } });
  const result = await build('https://cdn.example.com/a.mp4');
  assert.equal(result.ok, true);
  assert.match(result.blobUrl, /^blob:/);
  assert.equal(result.byteLength, 4);
  assert.ok(broadcasts.some((m) => m.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && m.requestId === 'req-file' && m.bytes === 4));
});

test('an HTML answer is refused without retrying', async () => {
  const calls = serve('<html>no hotlinking</html>', { headers: { 'content-type': 'Text/HTML; charset=utf-8' } });
  const result = await build('https://cdn.example.com/a.mp4');
  assert.deepEqual(result, { ok: false, error: DOWNLOAD_ERROR_CODES.FORBIDDEN });
  assert.equal(calls.length, 1);
});

test('a refusing status and a non-http URL fail', async () => {
  serve('', { status: 403 });
  assert.equal((await build('https://cdn.example.com/a.mp4')).ok, false);
  const calls = serve('', {});
  assert.equal((await build('data:video/mp4;base64,AAAA')).ok, false);
  assert.equal(calls.length, 0);
});

test('a redirect to a non-http scheme is refused', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    url: 'data:video/mp4;base64,AAAA',
    headers: new Headers(),
    arrayBuffer: async () => new ArrayBuffer(4)
  });
  assert.equal((await build('https://cdn.example.com/a.mp4')).ok, false);
});

test('cancelling aborts the fetch', async () => {
  globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const pending = build('https://cdn.example.com/a.mp4', 'req-cancel');
  dispatchOffscreenMessage(
    { target: OFFSCREEN_MESSAGE_TARGET, type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId: 'req-cancel' },
    {},
    () => {}
  );
  assert.deepEqual(await pending, { ok: false, error: 'DOWNLOAD_CANCELLED' });
});

/** Holds every request until the test answers it. */
function serveByHand() {
  const open = [];
  let peak = 0;
  let inFlight = 0;
  globalThis.fetch = (url) => new Promise((resolve) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    open.push({
      url,
      answer: (status = 200) => {
        inFlight -= 1;
        resolve(new Response('data', { status }));
      }
    });
  });
  return { open, peak: () => peak };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const cancel = (requestId) => dispatchOffscreenMessage(
  { target: OFFSCREEN_MESSAGE_TARGET, type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId },
  {},
  () => {}
);

test('no more than the allowed number of files is fetched at once', async () => {
  const server = serveByHand();
  const results = [0, 1, 2, 3, 4, 5].map((i) => build(`https://cdn.example.com/${i}.mp4`, `req-many-${i}`));
  await settle();
  assert.equal(server.open.length, LIMITS.MAX_CONCURRENT_FILE_FETCHES);

  // A waiting one is cancelled without waiting for a slot and without any request.
  cancel('req-many-5');
  assert.deepEqual(await results[5], { ok: false, error: 'DOWNLOAD_CANCELLED' });

  // A refused one frees its slot like a successful one.
  server.open[0].answer(403);
  for (let next = 1; next < 5; next += 1) {
    await settle();
    server.open[next].answer();
  }
  const outcomes = await Promise.all(results.slice(0, 5));
  assert.deepEqual(outcomes.map((r) => r.ok), [false, true, true, true, true]);
  assert.equal(server.open.length, 5);
  assert.equal(server.peak(), LIMITS.MAX_CONCURRENT_FILE_FETCHES);
});

test('every slot is free again after successes, failures and cancels', async () => {
  const server = serveByHand();
  const pending = [build('https://cdn.example.com/x.mp4', 'req-x'), build('https://cdn.example.com/y.mp4', 'req-y')];
  await settle();
  assert.equal(server.open.length, 2);
  server.open.forEach((request) => request.answer());
  await Promise.all(pending);
});
