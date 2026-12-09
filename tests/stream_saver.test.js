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
import { LIMITS, STORAGE_KEYS } from '../src/config/constants.js';
import {
  buildIsoBox,
  countTracksInInit,
  parseIsoBoxes,
  splitFmp4InitAndFragments
} from '../src/shared/fmp4_muxer.js';
import {
  buildEbmlElement,
  countTracksInWebmInit,
  splitWebmInitAndClusters
} from '../src/shared/webm_muxer.js';
import { readTrafTimings } from '../src/shared/fmp4_timeline.js';
import { formatBytes } from '../src/popup/popup_helpers.js';
import {
  createStreamSaverController,
  formatRangeHeader,
  streamPlaylistToWritable,
  streamProgressiveResponseToWritable
} from '../src/saver/stream_saver.js';
import { buildAdtsSegments, buildTsVideoSegments, describeFmp4, loadMuxjs, totalSamples } from './live_media_fixtures.js';

const PLAYLIST_LINE_BREAK = '\n';
const REAL_MUX_SEGMENT_COUNT = 3;
const REAL_MUX_VIDEO_FRAMES = 4;
const REAL_MUX_AUDIO_FRAMES = 6;

function createMemoryWritable() {
  const chunks = [];
  let closed = false;
  let aborted = false;
  return {
    chunks,
    get closed() { return closed; },
    get aborted() { return aborted; },
    async write(chunk) {
      chunks.push(new Uint8Array(chunk));
    },
    async close() {
      closed = true;
    },
    async abort() {
      aborted = true;
    }
  };
}

test('streamProgressiveResponseToWritable streams readable body chunks directly to writable', async () => {
  const writable = createMemoryWritable();
  const encoder = new TextEncoder();
  const bodyChunks = [encoder.encode('HELLO_'), encoder.encode('STREAM')];
  let idx = 0;
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          async read() {
            if (idx < bodyChunks.length) {
              const value = bodyChunks[idx];
              idx += 1;
              return { value, done: false };
            }
            return { value: undefined, done: true };
          },
          async cancel() {}
        };
      }
    }
  });

  const written = await streamProgressiveResponseToWritable('https://cdn.example.com/huge.mp4', writable, {
    fetchFn: mockFetch
  });

  assert.equal(written, 12);
  const merged = Buffer.concat(writable.chunks.map((c) => Buffer.from(c))).toString('utf8');
  assert.equal(merged, 'HELLO_STREAM');
});

test('streamPlaylistToWritable resolves master HLS, streams segments in order, and rejects DRM', async () => {
  const writable = createMemoryWritable();
  const progressEvents = [];
  const masterM3u8 = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000',
    'low.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3200000',
    'high.m3u8'
  ].join('\n');
  const mediaM3u8 = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:4.0,',
    'seg1.m4s',
    '#EXTINF:4.0,',
    'seg2.m4s',
    '#EXT-X-ENDLIST'
  ].join('\n');

  const responses = new Map([
    ['https://cdn.example.com/master.m3u8', { text: masterM3u8 }],
    ['https://cdn.example.com/high.m3u8', { text: mediaM3u8 }],
    ['https://cdn.example.com/init.mp4', { buf: new Uint8Array([1, 2, 3]).buffer }],
    ['https://cdn.example.com/seg1.m4s', { buf: new Uint8Array([4, 5]).buffer }],
    ['https://cdn.example.com/seg2.m4s', { buf: new Uint8Array([6, 7, 8, 9]).buffer }]
  ]);

  const mockFetch = async (url) => {
    const entry = responses.get(url);
    if (!entry) {
      return { ok: false, status: 404 };
    }
    return {
      ok: true,
      status: 200,
      async text() { return entry.text; },
      async arrayBuffer() { return entry.buf; }
    };
  };

  const totalBytes = await streamPlaylistToWritable({
    url: 'https://cdn.example.com/master.m3u8',
    playlistUrl: 'https://cdn.example.com/master.m3u8',
    isStream: true,
    qualityPreference: 'best',
    concurrency: 2
  }, writable, {
    fetchFn: mockFetch,
    onProgress: (done, total, bytes) => progressEvents.push({ done, total, bytes })
  });

  assert.equal(totalBytes, 9);
  assert.deepEqual(Array.from(Buffer.concat(writable.chunks.map((c) => Buffer.from(c)))), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(progressEvents.length, 3);
  assert.deepEqual(progressEvents[2], { done: 3, total: 3, bytes: 9 });

  const drmWritable = createMemoryWritable();
  await assert.rejects(
    () => streamPlaylistToWritable({
      url: 'https://cdn.example.com/drm.m3u8',
      playlistUrl: 'https://cdn.example.com/drm.m3u8',
      isStream: true
    }, drmWritable, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async text() {
          return '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://keys.example.com/k"\n#EXTINF:4,\nseg.ts';
        }
      })
    }),
    /DRM_PROTECTED/
  );
});

function createFakeSaverEl() {
  const classes = new Set();
  const listeners = new Map();
  return {
    textContent: '',
    disabled: false,
    style: { width: '0%' },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c)
    },
    addEventListener: (type, fn) => listeners.set(type, fn),
    dispatchEvent: async (ev) => {
      const fn = listeners.get(ev.type);
      if (fn) {
        await fn(ev);
      }
    }
  };
}

test('createStreamSaverController handles missing job, unsupported picker, and full File System Access save', async () => {
  const makeDoc = () => {
    const map = new Map([
      ['sourceUrl', createFakeSaverEl()],
      ['startBtn', createFakeSaverEl()],
      ['cancelBtn', createFakeSaverEl()],
      ['progressBar', createFakeSaverEl()],
      ['statusText', createFakeSaverEl()]
    ]);
    return {
      documentElement: { lang: '' },
      getElementById: (id) => map.get(id)
    };
  };

  // Missing job disables start button cleanly
  const missingDoc = makeDoc();
  const missingCtrl = createStreamSaverController({
    documentRef: missingDoc,
    windowRef: { location: { search: '' }, showSaveFilePicker: async () => ({}) },
    chromeApi: { storage: { session: { get: async () => ({}) } } },
    translateFn: (k) => k,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await missingCtrl.init();
  assert.equal(missingCtrl.els.startBtn.disabled, true);
  assert.equal(missingCtrl.els.statusText.textContent, 'saver_error_missing_job');

  // Full progressive stream save workflow
  const writable = createMemoryWritable();
  const okDoc = makeDoc();
  let pickedOptions = null;
  const jobId = 'saver_test_1';
  const okCtrl = createStreamSaverController({
    documentRef: okDoc,
    windowRef: {
      location: { search: `?jobId=${jobId}` },
      showSaveFilePicker: async (opts) => {
        pickedOptions = opts;
        return { createWritable: async () => writable };
      }
    },
    chromeApi: {
      storage: {
        session: {
          get: async (k) => ({
            [k]: {
              url: 'https://cdn.example.com/big.mp4',
              playlistUrl: 'https://cdn.example.com/big.mp4',
              isStream: false,
              suggestedFilename: 'big_movie.mp4'
            }
          })
        }
      }
    },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([10, 20, 30, 40]).buffer
    }),
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });

  await okCtrl.init();
  assert.equal(okCtrl.els.sourceUrl.textContent, 'https://cdn.example.com/big.mp4');
  assert.equal(okCtrl.els.statusText.textContent, 'saver_status_ready');

  await okCtrl.handleStartClick();
  assert.deepEqual(pickedOptions, { suggestedName: 'big_movie.mp4' });
  assert.equal(writable.closed, true);
  assert.deepEqual(Array.from(writable.chunks[0]), [10, 20, 30, 40]);
  assert.equal(okCtrl.els.statusText.classList.contains('is-done'), true);
});

test('handleStartClick passes validated pickerOptions to the save picker and ignores malformed ones', async () => {
  const makeCtrl = async (pickerOptionsField, captured) => {
    const elements = new Map();
    const makeEl = () => ({
      textContent: '',
      disabled: false,
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {},
      addEventListener() {}
    });
    const doc = {
      documentElement: { lang: '' },
      getElementById: (id) => {
        if (!elements.has(id)) {
          elements.set(id, makeEl());
        }
        return elements.get(id);
      }
    };
    const job = {
      url: 'https://cdn.example.com/a.mp4',
      playlistUrl: 'https://cdn.example.com/a.mp4',
      isStream: false,
      suggestedFilename: 'a.mp4',
      ...pickerOptionsField
    };
    const ctrl = createStreamSaverController({
      documentRef: doc,
      windowRef: {
        location: { search: '?jobId=picker_opts' },
        showSaveFilePicker: async (opts) => {
          captured.push(opts);
          throw Object.assign(new Error('stop'), { name: 'AbortError' });
        }
      },
      chromeApi: { storage: { session: { get: async (k) => ({ [k]: job }) } } },
      translateFn: (k) => k,
      getUiLanguageFn: () => 'en',
      applyTranslationsFn: () => {}
    });
    await ctrl.init();
    await ctrl.handleStartClick();
  };

  const valid = [];
  await makeCtrl({ pickerOptions: { startIn: 'downloads', id: 'media-harvest-video' } }, valid);
  assert.deepEqual(valid[0], { suggestedName: 'a.mp4', startIn: 'downloads', id: 'media-harvest-video' });

  const absent = [];
  await makeCtrl({}, absent);
  assert.deepEqual(absent[0], { suggestedName: 'a.mp4' });

  const nulled = [];
  await makeCtrl({ pickerOptions: null }, nulled);
  assert.deepEqual(nulled[0], { suggestedName: 'a.mp4' });

  const malformedCases = [
    'downloads',
    42,
    ['downloads', 'id'],
    { startIn: 1, id: 'x' },
    { startIn: 'downloads' },
    { startIn: 'downloads', id: {} },
    { startIn: 'downloads', id: 'x', extra: 'ignored' }
  ];
  for (const bad of malformedCases) {
    const got = [];
    await makeCtrl({ pickerOptions: bad }, got);
    const isExtraOnly = bad && bad.extra;
    assert.deepEqual(
      got[0],
      isExtraOnly ? { suggestedName: 'a.mp4', startIn: 'downloads', id: 'x' } : { suggestedName: 'a.mp4' }
    );
  }
});

test('streamPlaylistToWritable transmuxes MPEG-TS HLS segments incrementally into MP4 when Transmuxer is provided', async () => {
  const tsPlaylist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXTINF:4.0,',
    'https://cdn.example.com/seg0.ts',
    '#EXTINF:4.0,',
    'https://cdn.example.com/seg1.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');

  const writable = createMemoryWritable();
  const progressEvents = [];
  class FakeTransmuxer {
    constructor() {
      this._handlers = [];
    }
    on(event, fn) {
      if (event === 'data') {
        this._handlers.push(fn);
      }
    }
    push(chunk) {
      this._pending = chunk;
    }
    flush() {
      if (this._pending) {
        const segment = {
          initSegment: new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]),
          data: new Uint8Array([0x6d, 0x64, this._pending[0]])
        };
        for (const fn of this._handlers) {
          fn(segment);
        }
        this._pending = null;
      }
    }
    dispose() {}
  }

  const res = await streamPlaylistToWritable(
    {
      url: 'https://cdn.example.com/index.m3u8',
      playlistUrl: 'https://cdn.example.com/index.m3u8',
      isStream: true,
      concurrency: 1
    },
    writable,
    {
      TransmuxerCtor: FakeTransmuxer,
      fetchFn: async (url) => {
        if (url.endsWith('.m3u8')) {
          return { ok: true, status: 200, text: async () => tsPlaylist };
        }
        const byteVal = url.endsWith('seg0.ts') ? 0xaa : 0xbb;
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([byteVal]).buffer };
      },
      onProgress: (done, total, bytes, isTransmuxed) => {
        progressEvents.push({ done, total, bytes, isTransmuxed });
      }
    }
  );

  assert.ok(res > 0);
  assert.equal(progressEvents.length, 2);
  assert.equal(progressEvents.every((p) => p.isTransmuxed === true), true);
  // initSegment emitted once (on seg0), plus both mdat-prefixed data segments
  assert.equal(writable.chunks.length, 3);
  assert.deepEqual(Array.from(writable.chunks[0]), [0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]);
  assert.deepEqual(Array.from(writable.chunks[1]), [0x6d, 0x64, 0xaa]);
  assert.deepEqual(Array.from(writable.chunks[2]), [0x6d, 0x64, 0xbb]);
});

function makeSaverFmp4Init(trackId) {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x6d])]);
  const mvhd = new Uint8Array(100);
  new DataView(mvhd.buffer).setUint32(96, trackId + 1, false);
  const tkhd = new Uint8Array(84);
  new DataView(tkhd.buffer).setUint32(12, trackId, false);
  const trex = new Uint8Array(24);
  new DataView(trex.buffer).setUint32(4, trackId, false);
  const moov = buildIsoBox('moov', [
    buildIsoBox('mvhd', [mvhd]),
    buildIsoBox('trak', [buildIsoBox('tkhd', [tkhd])]),
    buildIsoBox('mvex', [buildIsoBox('trex', [trex])])
  ]);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  return out;
}

function makeSaverFmp4Frag(trackId, fillByte) {
  const tfhd = new Uint8Array(12);
  new DataView(tfhd.buffer).setUint32(4, trackId, false);
  const moof = buildIsoBox('moof', [buildIsoBox('traf', [buildIsoBox('tfhd', [tfhd])])]);
  const mdat = buildIsoBox('mdat', [new Uint8Array([fillByte, fillByte])]);
  const out = new Uint8Array(moof.byteLength + mdat.byteLength);
  out.set(moof, 0);
  out.set(mdat, moof.byteLength);
  return out;
}

test('streamPlaylistToWritable streams dual-track fMP4 HLS master with separate audio into valid merged MP4', async () => {
  const writable = createMemoryWritable();
  const masterM3u8 = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="aud"',
    'video.m3u8'
  ].join('\n');
  const videoM3u8 = ['#EXTM3U', '#EXT-X-MAP:URI="v_init.mp4"', '#EXTINF:2.0,', 'v1.m4s', '#EXT-X-ENDLIST'].join('\n');
  const audioM3u8 = ['#EXTM3U', '#EXT-X-MAP:URI="a_init.mp4"', '#EXTINF:2.0,', 'a1.m4s', '#EXT-X-ENDLIST'].join('\n');

  const vInit = makeSaverFmp4Init(1);
  const aInit = makeSaverFmp4Init(1);
  const vFrag = makeSaverFmp4Frag(1, 0xaa);
  const aFrag = makeSaverFmp4Frag(1, 0xbb);

  const mockResponses = new Map([
    ['https://cdn.example.com/dual/master.m3u8', { text: masterM3u8 }],
    ['https://cdn.example.com/dual/video.m3u8', { text: videoM3u8 }],
    ['https://cdn.example.com/dual/audio.m3u8', { text: audioM3u8 }],
    ['https://cdn.example.com/dual/v_init.mp4', { buf: vInit.buffer }],
    ['https://cdn.example.com/dual/a_init.mp4', { buf: aInit.buffer }],
    ['https://cdn.example.com/dual/v1.m4s', { buf: vFrag.buffer }],
    ['https://cdn.example.com/dual/a1.m4s', { buf: aFrag.buffer }]
  ]);

  const written = await streamPlaylistToWritable(
    {
      url: 'https://cdn.example.com/dual/master.m3u8',
      playlistUrl: 'https://cdn.example.com/dual/video.m3u8',
      isStream: true,
      concurrency: 2
    },
    writable,
    {
      fetchFn: async (url) => {
        const entry = mockResponses.get(url);
        return entry
          ? { ok: true, status: 200, text: async () => entry.text, arrayBuffer: async () => entry.buf }
          : { ok: false, status: 404 };
      }
    }
  );

  assert.ok(written > 0);
  const merged = Buffer.concat(writable.chunks.map((c) => Buffer.from(c)));
  const split = splitFmp4InitAndFragments(merged);
  assert.equal(countTracksInInit(split.initSegment), 2);
  assert.equal(split.fragments.length, 2);

  // Audio fragment must be rewritten to track_ID = 2
  const audioFragBoxes = parseIsoBoxes(split.fragments[1]);
  const aTraf = parseIsoBoxes(split.fragments[1], audioFragBoxes[0].start + 8, audioFragBoxes[0].end)[0];
  const aTfhd = parseIsoBoxes(split.fragments[1], aTraf.start + 8, aTraf.end)[0];
  assert.equal(
    new DataView(aTfhd.data.buffer, aTfhd.data.byteOffset, aTfhd.data.byteLength).getUint32(12, false),
    2
  );
});

test('streamPlaylistToWritable retries transient HTTP 503 segment fetches and streams dual-track WebM DASH to disk', async () => {
  const writable = createMemoryWritable();
  function makeSimpleWebm(trackType, markerByte) {
    const ebml = buildEbmlElement(0x1a45dfa3, [buildEbmlElement(0x4286, [new Uint8Array([1])])]);
    const info = buildEbmlElement(0x1549a966, [buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])])]);
    const trackEntry = buildEbmlElement(0xae, [
      buildEbmlElement(0xd7, [new Uint8Array([1])]),
      buildEbmlElement(0x83, [new Uint8Array([trackType])])
    ]);
    const tracks = buildEbmlElement(0x1654ae6b, [trackEntry]);
    const cluster = buildEbmlElement(0x1f43b675, [
      buildEbmlElement(0xe7, [new Uint8Array([0])]),
      buildEbmlElement(0xa3, [new Uint8Array([0x81, 0x00, 0x00, 0x80, markerByte])])
    ]);
    return Buffer.concat([ebml, buildEbmlElement(0x18538067, [info, tracks, cluster])]);
  }

  const mpdXml = `
    <MPD type="static">
      <Period>
        <AdaptationSet mimeType="video/webm">
          <Representation id="vp9" bandwidth="1500000" width="1280" height="720">
            <BaseURL>video.webm</BaseURL>
          </Representation>
        </AdaptationSet>
        <AdaptationSet mimeType="audio/webm">
          <Representation id="opus" bandwidth="128000">
            <BaseURL>audio.webm</BaseURL>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;

  const vBytes = makeSimpleWebm(1, 0xaa);
  const aBytes = makeSimpleWebm(2, 0xbb);
  let audioAttempts = 0;

  const written = await streamPlaylistToWritable(
    {
      url: 'https://cdn.example.com/dash/webm.mpd',
      playlistUrl: 'https://cdn.example.com/dash/webm.mpd',
      isStream: true
    },
    writable,
    {
      fetchFn: async (url) => {
        if (url.endsWith('webm.mpd')) {
          return { ok: true, status: 200, text: async () => mpdXml };
        }
        if (url.endsWith('video.webm')) {
          return { ok: true, status: 200, arrayBuffer: async () => vBytes.buffer.slice(vBytes.byteOffset, vBytes.byteOffset + vBytes.byteLength) };
        }
        if (url.endsWith('audio.webm')) {
          audioAttempts += 1;
          if (audioAttempts === 1) {
            return { ok: false, status: 503 };
          }
          return { ok: true, status: 200, arrayBuffer: async () => aBytes.buffer.slice(aBytes.byteOffset, aBytes.byteOffset + aBytes.byteLength) };
        }
        return { ok: false, status: 404 };
      }
    }
  );

  assert.equal(audioAttempts, 2);
  assert.ok(written > 0);
  const merged = Buffer.concat(writable.chunks.map((c) => Buffer.from(c)));
  assert.equal(countTracksInWebmInit(merged), 2);
  assert.equal(splitWebmInitAndClusters(merged).clusters.length, 2);
});

function createChunkedBody(bytes, chunkSize, stats = {}) {
  let pos = 0;
  return {
    getReader() {
      return {
        async read() {
          stats.reads = (stats.reads || 0) + 1;
          if (pos >= bytes.length) {
            return { value: undefined, done: true };
          }
          const value = bytes.slice(pos, pos + chunkSize);
          pos += chunkSize;
          return { value, done: false };
        },
        async cancel() {
          stats.cancelled = true;
        }
      };
    }
  };
}

function mergedBytes(writable) {
  return Array.from(Buffer.concat(writable.chunks.map((c) => Buffer.from(c))));
}

test('formatRangeHeader builds an inclusive HTTP Range value from a parsed byte range', () => {
  assert.equal(formatRangeHeader({ offset: 2, length: 3 }), 'bytes=2-4');
  assert.equal(formatRangeHeader({ offset: 0, length: 1 }), 'bytes=0-0');
  assert.equal(formatRangeHeader(null), '');
  assert.equal(formatRangeHeader(''), '');
  assert.equal(formatRangeHeader({ offset: 5, length: 0 }), '');
});

test('streamPlaylistToWritable sends a bytes= Range header and honors 206 answers', async () => {
  const writable = createMemoryWritable();
  const playlist = ['#EXTM3U', '#EXTINF:2.0,', '#EXT-X-BYTERANGE:3@2', 'https://cdn.example.com/big.ts', '#EXT-X-ENDLIST'].join('\n');
  const seenRanges = [];
  await streamPlaylistToWritable(
    { url: 'https://cdn.example.com/i.m3u8', playlistUrl: 'https://cdn.example.com/i.m3u8', isStream: true },
    writable,
    {
      fetchFn: async (url, opts) => {
        if (url.endsWith('.m3u8')) {
          return { ok: true, status: 200, text: async () => playlist };
        }
        seenRanges.push(opts.headers && opts.headers.Range);
        return { ok: true, status: 206, body: createChunkedBody(new Uint8Array([12, 13, 14]), 2) };
      }
    }
  );
  assert.deepEqual(seenRanges, ['bytes=2-4']);
  assert.deepEqual(mergedBytes(writable), [12, 13, 14]);
});

test('streamPlaylistToWritable slices the byte window out of a 200 answer without reading the whole body', async () => {
  const writable = createMemoryWritable();
  const playlist = ['#EXTM3U', '#EXTINF:2.0,', '#EXT-X-BYTERANGE:3@2', 'https://cdn.example.com/big.ts', '#EXT-X-ENDLIST'].join('\n');
  const stats = {};
  const fullBody = new Uint8Array(1000).map((_, i) => i % 251);
  await streamPlaylistToWritable(
    { url: 'https://cdn.example.com/i.m3u8', playlistUrl: 'https://cdn.example.com/i.m3u8', isStream: true },
    writable,
    {
      fetchFn: async (url) => {
        if (url.endsWith('.m3u8')) {
          return { ok: true, status: 200, text: async () => playlist };
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => { throw new Error('arrayBuffer must not be used'); },
          body: createChunkedBody(fullBody, 2, stats)
        };
      }
    }
  );
  assert.deepEqual(mergedBytes(writable), [2, 3, 4]);
  assert.equal(stats.cancelled, true);
  assert.ok(stats.reads <= 4, `read only the head of the body (reads=${stats.reads})`);
});

test('streamPlaylistToWritable streams a BaseURL-only DASH video from segments[0].url', async () => {
  const writable = createMemoryWritable();
  const mpd = `<MPD type="static"><Period><AdaptationSet mimeType="video/mp4">
    <Representation id="v" bandwidth="1000000" width="640" height="360"><BaseURL>movie.mp4</BaseURL></Representation>
  </AdaptationSet></Period></MPD>`;
  const requested = [];
  const written = await streamPlaylistToWritable(
    { url: 'https://cdn.example.com/d/a.mpd', playlistUrl: 'https://cdn.example.com/d/a.mpd', isStream: true },
    writable,
    {
      fetchFn: async (url) => {
        requested.push(url);
        if (url.endsWith('.mpd')) {
          return { ok: true, status: 200, text: async () => mpd };
        }
        return { ok: true, status: 200, body: createChunkedBody(new Uint8Array([9, 8, 7, 6]), 3) };
      }
    }
  );
  assert.equal(written, 4);
  assert.deepEqual(mergedBytes(writable), [9, 8, 7, 6]);
  assert.ok(requested.includes('https://cdn.example.com/d/movie.mp4'));
});

test('streamPlaylistToWritable rejects progressive video with separate audio before writing anything', async () => {
  const writable = createMemoryWritable();
  const mpd = `<MPD type="static"><Period>
    <AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="1000000" width="640" height="360"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4"><Representation id="a" bandwidth="96000"><BaseURL>a.mp4</BaseURL></Representation></AdaptationSet>
  </Period></MPD>`;
  await assert.rejects(
    streamPlaylistToWritable(
      { url: 'https://cdn.example.com/d/b.mpd', playlistUrl: 'https://cdn.example.com/d/b.mpd', isStream: true },
      writable,
      { fetchFn: async () => ({ ok: true, status: 200, text: async () => mpd }) }
    ),
    /PROGRESSIVE_AUDIO_UNSUPPORTED/
  );
  assert.equal(writable.chunks.length, 0);
});

test('streamPlaylistToWritable propagates EXT-X-DISCONTINUITY to the TS transmuxer', async () => {
  const playlist = [
    '#EXTM3U', '#EXTINF:4.0,', 'https://cdn.example.com/s0.ts',
    '#EXT-X-DISCONTINUITY', '#EXTINF:4.0,', 'https://cdn.example.com/s1.ts',
    '#EXTINF:4.0,', 'https://cdn.example.com/s2.ts', '#EXT-X-ENDLIST'
  ].join('\n');
  const events = [];
  class RecordingTransmuxer {
    on() {}
    push(chunk) { events.push(`push${chunk[0]}`); }
    flush() {}
    endTimeline() { events.push('endTimeline'); }
  }
  await streamPlaylistToWritable(
    { url: 'https://cdn.example.com/p.m3u8', playlistUrl: 'https://cdn.example.com/p.m3u8', isStream: true, concurrency: 1 },
    createMemoryWritable(),
    {
      TransmuxerCtor: RecordingTransmuxer,
      fetchFn: async (url) => {
        if (url.endsWith('.m3u8')) {
          return { ok: true, status: 200, text: async () => playlist };
        }
        const n = Number(url.match(/s(\d)\.ts/)[1]);
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([n]).buffer };
      }
    }
  );
  assert.deepEqual(events, ['push0', 'endTimeline', 'push1', 'push2']);
});

test('streamPlaylistToWritable keeps audio state across segments in the dual fMP4 + ADTS path', async () => {
  const writable = createMemoryWritable();
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"',
    'video.m3u8'
  ].join('\n');
  const videoM3u8 = ['#EXTM3U', '#EXT-X-MAP:URI="v_init.mp4"', '#EXTINF:2.0,', 'v0.m4s', '#EXTINF:2.0,', 'v1.m4s', '#EXTINF:2.0,', 'v2.m4s', '#EXT-X-ENDLIST'].join('\n');
  const audioM3u8 = ['#EXTM3U', '#EXTINF:2.0,', 'a0.aac', '#EXTINF:2.0,', 'a1.aac', '#EXTINF:2.0,', 'a2.aac', '#EXT-X-ENDLIST'].join('\n');
  function adtsFrame() {
    const frameLen = 19;
    const f = new Uint8Array(frameLen).fill(0x5a);
    f[0] = 0xff; f[1] = 0xf1; f[2] = (1 << 6) | (3 << 2); f[3] = (2 << 6) | ((frameLen >> 11) & 0x03);
    f[4] = (frameLen >> 3) & 0xff; f[5] = ((frameLen & 0x07) << 5) | 0x1f; f[6] = 0xfc;
    return f;
  }
  const adtsSegment = new Uint8Array(38);
  adtsSegment.set(adtsFrame(), 0);
  adtsSegment.set(adtsFrame(), 19);
  const base = 'https://cdn.example.com/m/';
  const vInit = makeSaverFmp4Init(1);
  const files = new Map([
    [`${base}master.m3u8`, { text: master }],
    [`${base}video.m3u8`, { text: videoM3u8 }],
    [`${base}audio.m3u8`, { text: audioM3u8 }],
    [`${base}v_init.mp4`, { buf: vInit.buffer }],
    [`${base}v0.m4s`, { buf: makeSaverFmp4Frag(1, 1).buffer }],
    [`${base}v1.m4s`, { buf: makeSaverFmp4Frag(1, 2).buffer }],
    [`${base}v2.m4s`, { buf: makeSaverFmp4Frag(1, 3).buffer }],
    [`${base}a0.aac`, { buf: adtsSegment.buffer }],
    [`${base}a1.aac`, { buf: adtsSegment.buffer }],
    [`${base}a2.aac`, { buf: adtsSegment.buffer }]
  ]);
  await streamPlaylistToWritable(
    { url: `${base}master.m3u8`, playlistUrl: `${base}video.m3u8`, isStream: true, concurrency: 2 },
    writable,
    {
      fetchFn: async (url) => {
        const entry = files.get(url);
        return entry
          ? { ok: true, status: 200, text: async () => entry.text, arrayBuffer: async () => entry.buf }
          : { ok: false, status: 404 };
      }
    }
  );
  const merged = Buffer.concat(writable.chunks.map((c) => Buffer.from(c)));
  const split = splitFmp4InitAndFragments(merged);
  assert.equal(countTracksInInit(split.initSegment), 2);
  const audioFragments = [];
  for (const frag of split.fragments) {
    const moof = parseIsoBoxes(frag).find((b) => b.type === 'moof');
    const children = parseIsoBoxes(frag, moof.start + 8, moof.end);
    const traf = children.find((b) => b.type === 'traf');
    const tfdt = parseIsoBoxes(frag, traf.start + 8, traf.end).find((b) => b.type === 'tfdt');
    if (tfdt) {
      const mfhd = children.find((b) => b.type === 'mfhd');
      const mfhdView = new DataView(mfhd.data.buffer, mfhd.data.byteOffset, mfhd.data.byteLength);
      const tfdtView = new DataView(tfdt.data.buffer, tfdt.data.byteOffset, tfdt.data.byteLength);
      audioFragments.push({ seq: mfhdView.getUint32(12, false), time: Number(tfdtView.getBigUint64(12, false)) });
    }
  }
  assert.equal(audioFragments.length, 3);
  assert.deepEqual(audioFragments.map((f) => f.seq), [1, 2, 3]);
  assert.equal(audioFragments[0].time, 0);
  assert.ok(audioFragments[1].time > audioFragments[0].time);
  assert.ok(audioFragments[2].time > audioFragments[1].time);
  assert.equal(audioFragments[2].time - audioFragments[1].time, audioFragments[1].time - audioFragments[0].time);
});

test('streamPlaylistToWritable saves TS video + packed ADTS audio with the real mux.js as a two-track MP4', async () => {
  const { Transmuxer } = loadMuxjs();
  const writable = createMemoryWritable();
  const base = 'https://cdn.example.com/ts/';
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"',
    'video.m3u8'
  ].join(PLAYLIST_LINE_BREAK);
  const indices = Array.from({ length: REAL_MUX_SEGMENT_COUNT }, (_, i) => i);
  const mediaPlaylist = (prefix, ext) => ['#EXTM3U', ...indices.flatMap((i) => ['#EXTINF:2.0,', `${prefix}${i}.${ext}`]), '#EXT-X-ENDLIST'].join(PLAYLIST_LINE_BREAK);
  const videoSegments = buildTsVideoSegments({ segmentCount: REAL_MUX_SEGMENT_COUNT, framesPerSegment: REAL_MUX_VIDEO_FRAMES });
  const audioSegments = buildAdtsSegments({ segmentCount: REAL_MUX_SEGMENT_COUNT, framesPerSegment: REAL_MUX_AUDIO_FRAMES });
  const files = new Map([
    [`${base}master.m3u8`, { text: master }],
    [`${base}video.m3u8`, { text: mediaPlaylist('v', 'ts') }],
    [`${base}audio.m3u8`, { text: mediaPlaylist('a', 'aac') }]
  ]);
  indices.forEach((i) => {
    files.set(`${base}v${i}.ts`, { buf: videoSegments[i].slice().buffer });
    files.set(`${base}a${i}.aac`, { buf: audioSegments[i].slice().buffer });
  });
  await streamPlaylistToWritable(
    { url: `${base}master.m3u8`, playlistUrl: `${base}video.m3u8`, isStream: true, concurrency: 2 },
    writable,
    {
      TransmuxerCtor: Transmuxer,
      fetchFn: async (url) => {
        const entry = files.get(url);
        return entry
          ? { ok: true, status: 200, text: async () => entry.text, arrayBuffer: async () => entry.buf }
          : { ok: false, status: 404 };
      }
    }
  );
  const description = describeFmp4(new Uint8Array(Buffer.concat(writable.chunks.map((c) => Buffer.from(c)))));
  assert.deepEqual(description.tracks.map((track) => track.handler), ['vide', 'soun']);
  const [video, audio] = description.tracks;
  assert.equal(totalSamples(description, video.trackId), REAL_MUX_SEGMENT_COUNT * REAL_MUX_VIDEO_FRAMES);
  assert.equal(totalSamples(description, audio.trackId), REAL_MUX_SEGMENT_COUNT * REAL_MUX_AUDIO_FRAMES);
});

test('streamProgressiveResponseToWritable cancel interrupts a stalled body read', async () => {
  const writable = createMemoryWritable();
  const controller = new AbortController();
  const stats = {};
  let reads = 0;
  const fetchFn = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          read() {
            reads += 1;
            return reads === 1
              ? Promise.resolve({ value: new Uint8Array([1, 2]), done: false })
              : new Promise(() => {});
          },
          async cancel() { stats.cancelled = true; }
        };
      }
    }
  });
  const pending = streamProgressiveResponseToWritable('https://cdn.example.com/x.mp4', writable, {
    fetchFn,
    signal: controller.signal
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, /DOWNLOAD_CANCELLED/);
  assert.equal(stats.cancelled, true);
});

test('streamProgressiveResponseToWritable fails with FETCH_TIMEOUT, without retry, when the body stalls after bytes were written', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writable = createMemoryWritable();
  let fetchCalls = 0;
  const fetchFn = async () => {
    fetchCalls += 1;
    let reads = 0;
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read() {
              reads += 1;
              return reads === 1
                ? Promise.resolve({ value: new Uint8Array([1, 2]), done: false })
                : new Promise(() => {});
            },
            async cancel() {}
          };
        }
      }
    };
  };
  const pending = streamProgressiveResponseToWritable('https://cdn.example.com/x.mp4', writable, { fetchFn });
  const outcome = assert.rejects(pending, /FETCH_TIMEOUT/);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(LIMITS.FETCH_TIMEOUT_MS);
  await outcome;
  assert.equal(fetchCalls, 1);
  assert.deepEqual(mergedBytes(writable), [1, 2]);
});

test('streamProgressiveResponseToWritable retries a body that stalls before any byte was written', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writable = createMemoryWritable();
  let fetchCalls = 0;
  const fetchFn = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return { ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(() => {}), async cancel() {} }) } };
    }
    return { ok: true, status: 200, body: createChunkedBody(new Uint8Array([5, 6]), 2) };
  };
  const pending = streamProgressiveResponseToWritable('https://cdn.example.com/x.mp4', writable, { fetchFn });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(LIMITS.FETCH_TIMEOUT_MS);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(LIMITS.SEGMENT_RETRY_DELAY_MS);
  const written = await pending;
  assert.equal(written, 2);
  assert.equal(fetchCalls, 2);
});

test('streamPlaylistToWritable refuses an oversized manifest with STREAM_TOO_LARGE', async () => {
  const hugeChunk = new Uint8Array(LIMITS.MAX_TEXT_FETCH_BYTES + 1);
  await assert.rejects(
    streamPlaylistToWritable(
      { url: 'https://cdn.example.com/h.m3u8', playlistUrl: 'https://cdn.example.com/h.m3u8', isStream: true },
      createMemoryWritable(),
      { fetchFn: async () => ({ ok: true, status: 200, body: createChunkedBody(hugeChunk, hugeChunk.length) }) }
    ),
    /STREAM_TOO_LARGE/
  );
});

test('createStreamSaverController shows a bare localized reason and maps picker failures to codes', async () => {
  const messages = (key, subs = []) => `${key}|${subs.join(',')}`;
  function makeController(pickerImpl) {
    const elements = new Map();
    const doc = {
      documentElement: {},
      getElementById(id) {
        if (!elements.has(id)) {
          elements.set(id, { classList: { toggle() {}, add() {}, remove() {} }, style: {}, setAttribute() {}, addEventListener() {} });
        }
        return elements.get(id);
      }
    };
    const controller = createStreamSaverController({
      documentRef: doc,
      windowRef: { location: { search: '?jobId=1' }, showSaveFilePicker: pickerImpl },
      chromeApi: { storage: { session: { get: async () => ({ [`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}1`]: { url: 'https://cdn.example.com/a.m3u8', isStream: true } }) } } },
      translateFn: messages,
      getUiLanguageFn: () => 'en',
      applyTranslationsFn: () => {},
      fetchFn: async () => ({ ok: false, status: 404 })
    });
    return { controller, statusEl: doc.getElementById('statusText') };
  }

  const picker = makeController(async () => { throw new Error('Browser English text'); });
  await picker.controller.init();
  await picker.controller.handleStartClick();
  assert.ok(!picker.statusEl.textContent.includes('Browser English text'));
  assert.ok(picker.statusEl.textContent.startsWith('saver_error_failed|'));

  const dismissed = makeController(async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); });
  await dismissed.controller.init();
  await dismissed.controller.handleStartClick();
  assert.equal(dismissed.statusEl.textContent, 'saver_status_cancelled|');

  const failing = makeController(async () => ({ createWritable: async () => createMemoryWritable() }));
  await failing.controller.init();
  await failing.controller.handleStartClick();
  assert.ok(failing.statusEl.textContent.startsWith('saver_error_failed|'));
  assert.ok(!failing.statusEl.textContent.includes('Failed to fetch'));
});

const RANGE_URL = 'https://cdn.example.com/whole.ts';
const RANGE_PLAYLIST_URL = 'https://cdn.example.com/ranges.m3u8';
const RANGE_SEGMENT_COUNT = 6;
const RANGE_SEGMENT_BYTES = 3;

function buildRangePlaylist(count = RANGE_SEGMENT_COUNT) {
  const lines = ['#EXTM3U'];
  for (let i = 0; i < count; i += 1) {
    lines.push('#EXTINF:2.0,', `#EXT-X-BYTERANGE:${RANGE_SEGMENT_BYTES}@${i * RANGE_SEGMENT_BYTES}`, RANGE_URL);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n');
}

function createIgnoringRangeFetch(fullBody, playlist, extra = {}) {
  const counts = { body: 0 };
  const fetchFn = async (url, opts) => {
    if (url.endsWith('.m3u8')) {
      return { ok: true, status: 200, text: async () => playlist };
    }
    counts.body += 1;
    await new Promise((resolve) => setImmediate(resolve));
    if (extra.onBodyFetch) {
      extra.onBodyFetch(opts);
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' && extra.contentLength !== undefined ? String(extra.contentLength) : null) },
      body: createChunkedBody(fullBody, extra.chunkSize || 4)
    };
  };
  return { fetchFn, counts };
}

test('P-30: a server that ignores Range is fetched once for N byte-range segments of one URL', async () => {
  const writable = createMemoryWritable();
  const fullBody = new Uint8Array(RANGE_SEGMENT_COUNT * RANGE_SEGMENT_BYTES).map((_, i) => (i * 7) % 256);
  const { fetchFn, counts } = createIgnoringRangeFetch(fullBody, buildRangePlaylist());
  const bodyCache = { entries: new Map(), bytes: 0 };
  await streamPlaylistToWritable(
    { url: RANGE_PLAYLIST_URL, playlistUrl: RANGE_PLAYLIST_URL, isStream: true, concurrency: 4 },
    writable,
    { fetchFn, bodyCache }
  );
  assert.equal(counts.body, 1);
  assert.deepEqual(mergedBytes(writable), Array.from(fullBody));
  assert.equal(bodyCache.entries.size, 0, 'cache released once the job ended');
  assert.equal(bodyCache.bytes, 0);
});

test('P-30: a Content-Length above the cap skips buffering and keeps the per-segment fetches', async () => {
  const writable = createMemoryWritable();
  const fullBody = new Uint8Array(RANGE_SEGMENT_COUNT * RANGE_SEGMENT_BYTES).map((_, i) => i + 1);
  const { fetchFn, counts } = createIgnoringRangeFetch(fullBody, buildRangePlaylist(), {
    contentLength: LIMITS.SAVER_FULL_BODY_CACHE_MAX_BYTES + 1
  });
  await streamPlaylistToWritable(
    { url: RANGE_PLAYLIST_URL, playlistUrl: RANGE_PLAYLIST_URL, isStream: true, concurrency: 2 },
    writable,
    { fetchFn }
  );
  assert.equal(counts.body, RANGE_SEGMENT_COUNT);
  assert.deepEqual(mergedBytes(writable), Array.from(fullBody));
});

test('P-30: a body that outgrows the cap without Content-Length falls back to per-segment fetches', async () => {
  const writable = createMemoryWritable();
  const bigBody = new Uint8Array(LIMITS.SAVER_FULL_BODY_CACHE_MAX_BYTES + 16);
  bigBody.set([9, 8, 7, 6, 5, 4], 0);
  const { fetchFn, counts } = createIgnoringRangeFetch(bigBody, buildRangePlaylist(2), { chunkSize: 4 * 1024 * 1024 });
  await streamPlaylistToWritable(
    { url: RANGE_PLAYLIST_URL, playlistUrl: RANGE_PLAYLIST_URL, isStream: true, concurrency: 1 },
    writable,
    { fetchFn }
  );
  assert.equal(counts.body, 2);
  assert.deepEqual(mergedBytes(writable), [9, 8, 7, 6, 5, 4]);
});

test('P-30: two URLs fetched at once never hold more than the cache cap together', async () => {
  const cap = 64;
  const bodyBytes = 40;
  const urlA = 'https://cdn.example.com/a.ts';
  const urlB = 'https://cdn.example.com/b.ts';
  const bodies = {
    [urlA]: new Uint8Array(bodyBytes).map((_, i) => (i + 1) % 251),
    [urlB]: new Uint8Array(bodyBytes).map((_, i) => (i + 100) % 251)
  };
  const lines = ['#EXTM3U'];
  for (const [url, offset] of [[urlA, 0], [urlB, 0], [urlA, 3], [urlB, 3]]) {
    lines.push('#EXTINF:2.0,', `#EXT-X-BYTERANGE:3@${offset}`, url);
  }
  lines.push('#EXT-X-ENDLIST');
  const fetchFn = async (url) => {
    if (url.endsWith('.m3u8')) {
      return { ok: true, status: 200, text: async () => lines.join('\n') };
    }
    await new Promise((resolve) => setImmediate(resolve));
    return { ok: true, status: 200, headers: { get: () => null }, body: createChunkedBody(bodies[url], 8) };
  };
  let held = 0;
  let maxHeld = 0;
  const bodyCache = { entries: new Map(), maxBytes: cap };
  Object.defineProperty(bodyCache, 'bytes', {
    get: () => held,
    set: (value) => {
      held = value;
      maxHeld = Math.max(maxHeld, value);
    }
  });
  const writable = createMemoryWritable();
  await streamPlaylistToWritable(
    { url: RANGE_PLAYLIST_URL, playlistUrl: RANGE_PLAYLIST_URL, isStream: true, concurrency: 4 },
    writable,
    { fetchFn, bodyCache }
  );
  assert.ok(maxHeld > 0, 'at least one body was cached');
  assert.ok(maxHeld <= cap, `cached bytes ${maxHeld} must not exceed the cap ${cap}`);
  assert.deepEqual(
    mergedBytes(writable),
    [...bodies[urlA].subarray(0, 3), ...bodies[urlB].subarray(0, 3), ...bodies[urlA].subarray(3, 6), ...bodies[urlB].subarray(3, 6)]
  );
});

test('P-30: cancelling a job releases the cached full body', async () => {
  const writable = createMemoryWritable();
  const fullBody = new Uint8Array(RANGE_SEGMENT_COUNT * RANGE_SEGMENT_BYTES).map((_, i) => i);
  const controller = new AbortController();
  const bodyCache = { entries: new Map(), bytes: 0 };
  const { fetchFn } = createIgnoringRangeFetch(fullBody, buildRangePlaylist());
  const abortingWritable = {
    ...writable,
    async write(chunk) {
      assert.ok(bodyCache.bytes > 0, 'body was cached while the job ran');
      controller.abort();
      return writable.write(chunk);
    }
  };
  await assert.rejects(
    streamPlaylistToWritable(
      { url: RANGE_PLAYLIST_URL, playlistUrl: RANGE_PLAYLIST_URL, isStream: true, concurrency: 1 },
      abortingWritable,
      { fetchFn, bodyCache, signal: controller.signal }
    ),
    /CANCELLED|cancel/i
  );
  assert.equal(bodyCache.entries.size, 0);
  assert.equal(bodyCache.bytes, 0);
});

function createAnnounceHarness(segmentCount) {
  const log = { announced: [], visible: [], order: [], focusCalls: 0, activeIsCancel: true };
  const elements = new Map();
  const makeEl = (id) => {
    let text = '';
    const el = {
      disabled: false,
      style: {},
      setAttribute() {},
      addEventListener() {},
      classList: {
        toggle() {},
        remove() {},
        add(cls) { log.order.push(`${id}.add.${cls}`); }
      },
      focus() { log.focusCalls += 1; log.order.push(`${id}.focus`); },
      get textContent() { return text; },
      set textContent(value) {
        text = value;
        if (id === 'statusAnnouncer') { log.announced.push(value); }
        if (id === 'statusText') { log.visible.push(value); }
      }
    };
    return el;
  };
  const doc = {
    documentElement: {},
    get activeElement() { return log.activeIsCancel ? elements.get('cancelBtn') : null; },
    getElementById(id) {
      if (!elements.has(id)) { elements.set(id, makeEl(id)); }
      return elements.get(id);
    }
  };
  const playlist = ['#EXTM3U'];
  for (let i = 0; i < segmentCount; i += 1) {
    playlist.push('#EXTINF:2.0,', `https://cdn.example.com/s${i}.ts`);
  }
  playlist.push('#EXT-X-ENDLIST');
  const controller = createStreamSaverController({
    documentRef: doc,
    windowRef: {
      location: { search: '?jobId=ann' },
      showSaveFilePicker: async () => ({ createWritable: async () => createMemoryWritable() })
    },
    chromeApi: { storage: { session: { get: async (k) => ({ [k]: {
      url: 'https://cdn.example.com/a.m3u8', playlistUrl: 'https://cdn.example.com/a.m3u8', isStream: true, concurrency: 1
    } }) } } },
    fetchFn: async (url) => (url.endsWith('.m3u8')
      ? { ok: true, status: 200, text: async () => playlist.join('\n') }
      : { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }),
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  return { controller, log };
}

test('U-N4: the visible status updates every segment while the live region announces milestones only', async () => {
  const { controller, log } = createAnnounceHarness(8);
  await controller.init();
  await controller.handleStartClick();
  const streaming = log.visible.filter((m) => m.startsWith('saver_status_streaming'));
  assert.equal(streaming.length, 8, 'every segment refreshes the visible text');
  assert.ok(log.announced.every((m) => !m.startsWith('saver_status_streaming')), 'progress ticks are not announced');
  const milestones = log.announced.filter((m) => m.startsWith('saver_status_milestone'));
  assert.deepEqual(milestones, [
    'saver_status_milestone:25',
    'saver_status_milestone:50',
    'saver_status_milestone:75',
    'saver_status_milestone:100'
  ]);
  assert.ok(log.announced.some((m) => m.startsWith('saver_status_done')), 'the final result is announced');
});

test('U-N4: focus moves to Start before Cancel hides itself', async () => {
  const { controller, log } = createAnnounceHarness(2);
  await controller.init();
  await controller.handleStartClick();
  const focusAt = log.order.indexOf('startBtn.focus');
  const hideAt = log.order.lastIndexOf('cancelBtn.add.hidden');
  assert.ok(focusAt >= 0, 'Start received focus');
  assert.ok(focusAt < hideAt, 'focus moved before the Cancel button was hidden');
});

test('U-N4: the saver page keeps the frequently rewritten status out of the live region', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../src/saver/stream_saver.html', import.meta.url), 'utf8');
  const statusTag = html.match(/<p id="statusText"[^>]*>/)[0];
  assert.ok(!statusTag.includes('aria-live'));
  assert.match(html, /id="statusAnnouncer"[^>]*aria-live="polite"/);
});

const PERIODS_MPD_URL = 'https://cdn.example.com/dash/periods.mpd';

function buildTwoPeriodMpd(secondVideoInit, secondAudioInit = null, mpdType = 'static') {
  const period = (name, videoInit, audioInit) => `<Period duration="PT4S">
    <AdaptationSet mimeType="video/mp4"><Representation id="v" width="640" height="360" bandwidth="1000">
      <SegmentList duration="4"><Initialization sourceURL="${videoInit}"/><SegmentURL media="v-${name}.m4s"/></SegmentList>
    </Representation></AdaptationSet>
    ${audioInit ? `<AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="64000">
      <SegmentList duration="4"><Initialization sourceURL="${audioInit}"/><SegmentURL media="a-${name}.m4s"/></SegmentList>
    </Representation></AdaptationSet>` : ''}
  </Period>`;
  return `<MPD type="${mpdType}">${period('p1', 'v-init-a.mp4', secondAudioInit && 'a-init-a.mp4')}${period('p2', secondVideoInit, secondAudioInit)}</MPD>`;
}

const PERIODS_ORIGIN = 'https://cdn.example.com/dash/';

/** fMP4 init whose trak carries the fields the init signature is built from (handler, timescale, stsd). */
function makeSignedInit(handler, codecTag, timescale = 90000, trackId = 1) {
  const fullBox = (size) => new Uint8Array(4 + size);
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x6d])]);
  const mdhdPayload = fullBox(20);
  new DataView(mdhdPayload.buffer).setUint32(12, timescale, false);
  const hdlrPayload = new Uint8Array(25);
  hdlrPayload.set(Uint8Array.from(handler, (ch) => ch.charCodeAt(0)), 8);
  const stsdPayload = new Uint8Array(8 + codecTag.length);
  new DataView(stsdPayload.buffer).setUint32(4, 1, false);
  stsdPayload.set(Uint8Array.from(codecTag, (ch) => ch.charCodeAt(0)), 8);
  const mdia = buildIsoBox('mdia', [
    buildIsoBox('mdhd', [mdhdPayload]),
    buildIsoBox('hdlr', [hdlrPayload]),
    buildIsoBox('minf', [buildIsoBox('stbl', [buildIsoBox('stsd', [stsdPayload])])])
  ]);
  const tkhdPayload = fullBox(80);
  new DataView(tkhdPayload.buffer).setUint32(12, trackId, false);
  const trexPayload = fullBox(20);
  new DataView(trexPayload.buffer).setUint32(4, trackId, false);
  const moov = buildIsoBox('moov', [
    buildIsoBox('mvhd', [fullBox(96)]),
    buildIsoBox('trak', [buildIsoBox('tkhd', [tkhdPayload]), mdia]),
    buildIsoBox('mvex', [buildIsoBox('trex', [trexPayload])])
  ]);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  return out;
}

/** files maps a file name under PERIODS_ORIGIN to its bytes (default two bytes); failing lists names answering 404. */
function createPeriodsFetch(mpd, files = new Map(), failing = new Set()) {
  const fetched = [];
  const fetchFn = async (url) => {
    fetched.push(url);
    if (url === PERIODS_MPD_URL) {
      return { ok: true, status: 200, text: async () => mpd };
    }
    const name = String(url).slice(PERIODS_ORIGIN.length);
    if (failing.has(name)) {
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const bytes = files.get(name) || new Uint8Array([1, 2]);
    return { ok: true, status: 200, arrayBuffer: async () => bytes.slice().buffer };
  };
  return { fetchFn, fetched };
}

function periodInitFiles(videoB = makeSignedInit('vide', 'hev1-b'), audioB = makeSignedInit('soun', 'mp4a-b')) {
  return new Map([
    ['v-init-a.mp4', makeSignedInit('vide', 'avc1-a')],
    ['v-init-b.mp4', videoB],
    ['a-init-a.mp4', makeSignedInit('soun', 'mp4a-a')],
    ['a-init-b.mp4', audioB]
  ]);
}

function writtenBytes(writable) {
  const total = writable.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of writable.chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

test('streamPlaylistToWritable refuses a DASH video whose periods use really different inits before writing anything', async () => {
  const writable = createMemoryWritable();
  const { fetchFn, fetched } = createPeriodsFetch(buildTwoPeriodMpd('v-init-b.mp4'), periodInitFiles());
  await assert.rejects(
    streamPlaylistToWritable(
      { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true },
      writable,
      { fetchFn }
    ),
    /MIXED_PERIOD_INITS/
  );
  assert.equal(writable.chunks.length, 0);
  assert.deepEqual(fetched, [PERIODS_MPD_URL, `${PERIODS_ORIGIN}v-init-a.mp4`, `${PERIODS_ORIGIN}v-init-b.mp4`]);
});

test('streamPlaylistToWritable refuses a DASH audio track whose periods use different inits', async () => {
  const writable = createMemoryWritable();
  const { fetchFn, fetched } = createPeriodsFetch(buildTwoPeriodMpd('v-init-a.mp4', 'a-init-b.mp4'), periodInitFiles());
  await assert.rejects(
    streamPlaylistToWritable(
      {
        url: PERIODS_MPD_URL,
        playlistUrl: PERIODS_MPD_URL,
        audioUrl: `${PERIODS_MPD_URL}#dash-audio-a`,
        isStream: true
      },
      writable,
      { fetchFn }
    ),
    /MIXED_PERIOD_INITS/
  );
  assert.equal(writable.chunks.length, 0);
  assert.equal(fetched.some((url) => /\.m4s$/.test(url)), false, 'no segment is fetched before the refusal');
});

test('streamPlaylistToWritable streams periods with different init URLs but identical init bytes, like a shared init', async () => {
  const shared = createMemoryWritable();
  const sharedFetch = createPeriodsFetch(buildTwoPeriodMpd('v-init-a.mp4'), periodInitFiles());
  await streamPlaylistToWritable({ url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }, shared, { fetchFn: sharedFetch.fetchFn });
  const copies = createMemoryWritable();
  const files = periodInitFiles(makeSignedInit('vide', 'avc1-a'));
  const copyFetch = createPeriodsFetch(buildTwoPeriodMpd('v-init-b.mp4'), files);
  const total = await streamPlaylistToWritable({ url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }, copies, { fetchFn: copyFetch.fetchFn });
  assert.ok(total > 0);
  assert.deepEqual(writtenBytes(copies), writtenBytes(shared));
});

test('streamPlaylistToWritable does not refuse when an init needed for the comparison cannot be fetched', async () => {
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(buildTwoPeriodMpd('v-init-b.mp4'), periodInitFiles(), new Set(['v-init-b.mp4']));
  let failure = null;
  try {
    await streamPlaylistToWritable({ url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }, writable, { fetchFn });
  } catch (err) {
    failure = err;
  }
  assert.ok(!failure || !/MIXED_PERIOD_INITS/.test(failure.message));
});

test('streamPlaylistToWritable does not refuse inits whose signature is unknown', async () => {
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(buildTwoPeriodMpd('v-init-b.mp4'));
  const total = await streamPlaylistToWritable({ url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }, writable, { fetchFn });
  assert.ok(total > 0);
});

test('streamPlaylistToWritable does not refuse a live multi-period DASH whose periods use different inits', async () => {
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(buildTwoPeriodMpd('v-init-b.mp4', null, 'dynamic'));
  let failure = null;
  try {
    await streamPlaylistToWritable(
      { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true },
      writable,
      { fetchFn }
    );
  } catch (err) {
    failure = err;
  }
  assert.ok(!failure || !/MIXED_PERIOD_INITS/.test(failure.message), 'live DASH is out of scope of the refusal');
});

// Since the parser builds one chain per rendition with at most one track per period, no parser output
// carries two inits for one period any more; the saver guard (periods.has) stays as a defensive branch.
// This test only pins that two renditions with different inits in the same period do not trigger a refusal.
test('streamPlaylistToWritable does not refuse a track with two different inits declared by one period (ambiguous)', async () => {
  const writable = createMemoryWritable();
  const mpd = `<MPD type="static">
    <Period duration="PT4S"><AdaptationSet mimeType="video/mp4">
      <Representation id="v" width="640" height="360" bandwidth="1000"><SegmentList duration="4"><Initialization sourceURL="v-init-a.mp4"/><SegmentURL media="v-p1.m4s"/></SegmentList></Representation>
      <Representation id="w" width="640" height="360" bandwidth="900"><SegmentList duration="4"><Initialization sourceURL="v-init-b.mp4"/><SegmentURL media="w-p1.m4s"/></SegmentList></Representation>
    </AdaptationSet></Period>
    <Period duration="PT4S"><AdaptationSet mimeType="video/mp4">
      <Representation id="v" width="640" height="360" bandwidth="1000"><SegmentList duration="4"><Initialization sourceURL="v-init-a.mp4"/><SegmentURL media="v-p2.m4s"/></SegmentList></Representation>
    </AdaptationSet></Period></MPD>`;
  const { fetchFn } = createPeriodsFetch(mpd);
  const total = await streamPlaylistToWritable(
    { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true },
    writable,
    { fetchFn }
  );
  assert.ok(total > 0);
});

test('streamPlaylistToWritable refuses a multi-rendition two-period DASH video whose period 2 init really differs', async () => {
  const writable = createMemoryWritable();
  const rendition = (id, bandwidth, init, media) => `<Representation id="${id}" width="640" height="360" bandwidth="${bandwidth}"><SegmentList duration="4"><Initialization sourceURL="${init}"/><SegmentURL media="${media}"/></SegmentList></Representation>`;
  const mpd = `<MPD type="static">
    <Period duration="PT4S"><AdaptationSet mimeType="video/mp4">${rendition('v', 1000, 'v-init-a.mp4', 'v-p1.m4s')}${rendition('w', 900, 'v-init-a.mp4', 'w-p1.m4s')}</AdaptationSet></Period>
    <Period duration="PT4S"><AdaptationSet mimeType="video/mp4">${rendition('v', 1000, 'v-init-b.mp4', 'v-p2.m4s')}${rendition('w', 900, 'v-init-b.mp4', 'w-p2.m4s')}</AdaptationSet></Period></MPD>`;
  const { fetchFn, fetched } = createPeriodsFetch(mpd, periodInitFiles());
  await assert.rejects(
    streamPlaylistToWritable(
      { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true },
      writable,
      { fetchFn }
    ),
    /MIXED_PERIOD_INITS/
  );
  assert.equal(writable.chunks.length, 0);
  assert.equal(fetched.some((url) => /.m4s$/.test(url)), false, 'no segment is fetched before the refusal');
});

test('streamPlaylistToWritable streams a multi-period DASH video whose periods share one init', async () => {
  const writable = createMemoryWritable();
  const { fetchFn, fetched } = createPeriodsFetch(buildTwoPeriodMpd('v-init-a.mp4'));
  const total = await streamPlaylistToWritable(
    { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true },
    writable,
    { fetchFn }
  );
  assert.ok(total > 0);
  assert.ok(fetched.includes('https://cdn.example.com/dash/v-p1.m4s'));
  assert.ok(fetched.includes('https://cdn.example.com/dash/v-p2.m4s'));
});

const RETIME_VIDEO_SEGMENT_TICKS = 180000;
const RETIME_AUDIO_TIMESCALE = 44100;
const RETIME_AUDIO_SEGMENT_TICKS = 88200;
const RETIME_TRUN_FLAGS = 0x300;

/** One moof/mdat fragment of `trackId` starting at `time` (tfdt version 1) and lasting `duration` ticks. */
function buildRetimeFragment(trackId, time, duration, { withoutDuration = false } = {}) {
  const tfhd = new Uint8Array(8);
  new DataView(tfhd.buffer).setUint32(4, trackId);
  const tfdt = new Uint8Array(12);
  const tfdtView = new DataView(tfdt.buffer);
  tfdtView.setUint32(0, 1 << 24);
  tfdtView.setBigUint64(4, BigInt(time));
  const trun = new Uint8Array(16);
  const trunView = new DataView(trun.buffer);
  if (!withoutDuration) {
    trunView.setUint32(0, RETIME_TRUN_FLAGS);
    trunView.setUint32(4, 1);
    trunView.setUint32(8, duration);
  } else {
    trunView.setUint32(4, 1);
  }
  const moof = buildIsoBox('moof', [
    buildIsoBox('traf', [buildIsoBox('tfhd', [tfhd]), buildIsoBox('tfdt', [tfdt]), buildIsoBox('trun', [trun])])
  ]);
  const mdat = buildIsoBox('mdat', [new Uint8Array(4)]);
  const out = new Uint8Array(moof.byteLength + mdat.byteLength);
  out.set(moof, 0);
  out.set(mdat, moof.byteLength);
  return out;
}

/** Two periods of two segments per rendition; every period restarts its timeline at 0. */
function buildRetimeMpd({ withAudio = false, periodCount = 2, type = 'static', audioInit = true, audioPeriods = null } = {}) {
  const period = (n) => `<Period duration="PT8S">
    <AdaptationSet mimeType="video/mp4"><Representation id="v" width="640" height="360" bandwidth="1000">
      <SegmentList duration="4"><Initialization sourceURL="v-init-a.mp4"/><SegmentURL media="v-p${n}a.m4s"/><SegmentURL media="v-p${n}b.m4s"/></SegmentList>
    </Representation></AdaptationSet>
    ${withAudio && (!audioPeriods || audioPeriods.includes(n)) ? `<AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="64000">
      <SegmentList duration="4">${audioInit ? '<Initialization sourceURL="a-init-a.mp4"/>' : ''}<SegmentURL media="a-p${n}a.m4s"/><SegmentURL media="a-p${n}b.m4s"/></SegmentList>
    </Representation></AdaptationSet>` : ''}
  </Period>`;
  return `<MPD type="${type}">${Array.from({ length: periodCount }, (_, k) => period(k + 1)).join('')}</MPD>`;
}

function retimeFiles(periodCount = 2, audioSegmentTicks = RETIME_AUDIO_SEGMENT_TICKS) {
  const files = new Map([
    ['v-init-a.mp4', makeSignedInit('vide', 'avc1-a')],
    ['a-init-a.mp4', makeSignedInit('soun', 'mp4a-a', RETIME_AUDIO_TIMESCALE)]
  ]);
  for (let n = 1; n <= periodCount; n += 1) {
    files.set(`v-p${n}a.m4s`, buildRetimeFragment(1, 0, RETIME_VIDEO_SEGMENT_TICKS));
    files.set(`v-p${n}b.m4s`, buildRetimeFragment(1, RETIME_VIDEO_SEGMENT_TICKS, RETIME_VIDEO_SEGMENT_TICKS));
    files.set(`a-p${n}a.m4s`, buildRetimeFragment(1, 0, audioSegmentTicks));
    files.set(`a-p${n}b.m4s`, buildRetimeFragment(1, audioSegmentTicks, audioSegmentTicks));
  }
  return files;
}

function startsByTrack(bytes) {
  const byTrack = new Map();
  for (const timing of readTrafTimings(bytes)) {
    byTrack.set(timing.trackId, [...(byTrack.get(timing.trackId) || []), timing.baseDecodeTime]);
  }
  return byTrack;
}

test('streamPlaylistToWritable keeps the decode times of a single-track multi-period fMP4 increasing', async () => {
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(buildRetimeMpd(), retimeFiles());
  await streamPlaylistToWritable({ url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }, writable, { fetchFn });
  const step = RETIME_VIDEO_SEGMENT_TICKS;
  assert.deepEqual(startsByTrack(writtenBytes(writable)).get(1), [0, step, 2 * step, 3 * step]);
});

test('streamPlaylistToWritable keeps three periods of a single-track fMP4 contiguous', async () => {
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(buildRetimeMpd({ periodCount: 3 }), retimeFiles(3));
  await streamPlaylistToWritable({ url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }, writable, { fetchFn });
  const step = RETIME_VIDEO_SEGMENT_TICKS;
  assert.deepEqual(startsByTrack(writtenBytes(writable)).get(1), [0, 1, 2, 3, 4, 5].map((n) => n * step));
});

test('streamPlaylistToWritable writes a single-period fMP4 byte for byte as fetched', async () => {
  const writable = createMemoryWritable();
  const files = retimeFiles();
  const { fetchFn } = createPeriodsFetch(buildRetimeMpd({ periodCount: 1 }), files);
  await streamPlaylistToWritable({ url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }, writable, { fetchFn });
  const expected = [files.get('v-init-a.mp4'), files.get('v-p1a.m4s'), files.get('v-p1b.m4s')];
  assert.deepEqual(writtenBytes(writable), new Uint8Array(expected.flatMap((part) => [...part])));
});

test('streamPlaylistToWritable keeps both tracks of a dual video+audio multi-period fMP4 increasing', async () => {
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(buildRetimeMpd({ withAudio: true }), retimeFiles());
  await streamPlaylistToWritable(
    {
      url: PERIODS_MPD_URL,
      playlistUrl: PERIODS_MPD_URL,
      audioUrl: `${PERIODS_MPD_URL}#dash-audio-a`,
      isStream: true
    },
    writable,
    { fetchFn }
  );
  const byTrack = startsByTrack(writtenBytes(writable));
  assert.deepEqual(byTrack.get(1), [0, 1, 2, 3].map((n) => n * RETIME_VIDEO_SEGMENT_TICKS));
  assert.deepEqual(byTrack.get(2), [0, 1, 2, 3].map((n) => n * RETIME_AUDIO_SEGMENT_TICKS));
});

const RETIME_DUAL_JOB = {
  url: PERIODS_MPD_URL,
  playlistUrl: PERIODS_MPD_URL,
  audioUrl: `${PERIODS_MPD_URL}#dash-audio-a`,
  isStream: true
};
const RETIME_SHORT_AUDIO_SEGMENT_TICKS = 80000;

async function saveRetimed(mpd, files, job = RETIME_DUAL_JOB) {
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(mpd, files);
  await streamPlaylistToWritable(job, writable, { fetchFn });
  return startsByTrack(writtenBytes(writable));
}

test('streamPlaylistToWritable gives audio and video the same shift in seconds when their periods differ in length', async () => {
  // Video periods last 4 s, audio periods only 2 x 80000 ticks at 44100 Hz: independent offsets would
  // make the audio drift earlier by 0.37 s per period.
  const byTrack = await saveRetimed(
    buildRetimeMpd({ withAudio: true, periodCount: 3 }),
    retimeFiles(3, RETIME_SHORT_AUDIO_SEGMENT_TICKS)
  );
  const videoStep = 2 * RETIME_VIDEO_SEGMENT_TICKS;
  assert.deepEqual(byTrack.get(1), [0, 1, 2, 3, 4, 5].map((n) => n * RETIME_VIDEO_SEGMENT_TICKS));
  const audioStarts = byTrack.get(2);
  const secondsOf = (ticks, timescale) => ticks / timescale;
  [2, 4].forEach((index) => {
    const period = index / 2;
    assert.equal(secondsOf(audioStarts[index], RETIME_AUDIO_TIMESCALE), secondsOf(period * videoStep, 90000));
  });
});

test('streamPlaylistToWritable does not re-time a live (dynamic) multi-period DASH, video or audio', async () => {
  const byTrack = await saveRetimed(buildRetimeMpd({ withAudio: true, type: 'dynamic' }), retimeFiles());
  const videoStarts = [0, 1, 0, 1].map((n) => n * RETIME_VIDEO_SEGMENT_TICKS);
  const audioStarts = [0, 1, 0, 1].map((n) => n * RETIME_AUDIO_SEGMENT_TICKS);
  assert.deepEqual(byTrack.get(1), videoStarts);
  assert.deepEqual(byTrack.get(2), audioStarts);
});

test('streamPlaylistToWritable does not re-time either track when a period is missing from one of them', async () => {
  const byTrack = await saveRetimed(buildRetimeMpd({ withAudio: true, audioPeriods: [1] }), retimeFiles());
  assert.deepEqual(byTrack.get(1), [0, 1, 0, 1].map((n) => n * RETIME_VIDEO_SEGMENT_TICKS));
  assert.deepEqual(byTrack.get(2), [0, 1].map((n) => n * RETIME_AUDIO_SEGMENT_TICKS));
});

test('streamPlaylistToWritable stops re-timing both tracks from the period where one track cannot be shifted', async () => {
  const files = retimeFiles(3);
  files.set('a-p2a.m4s', buildRetimeFragment(1, 0, RETIME_AUDIO_SEGMENT_TICKS, { withoutDuration: true }));
  const byTrack = await saveRetimed(buildRetimeMpd({ withAudio: true, periodCount: 3 }), files);
  const videoStarts = byTrack.get(1);
  // Period 1 is shifted; from period 2 (where the audio fragment has no duration) nothing is.
  assert.equal(videoStarts[2], RETIME_VIDEO_SEGMENT_TICKS * 2);
  assert.deepEqual(videoStarts.slice(4), [0, RETIME_VIDEO_SEGMENT_TICKS]);
  assert.deepEqual(byTrack.get(2).slice(4), [0, RETIME_AUDIO_SEGMENT_TICKS]);
});

test('streamPlaylistToWritable leaves a muxed init (several tracks in one init) untouched', async () => {
  const fullBox = (size) => new Uint8Array(4 + size);
  const trak = (trackId, handler) => {
    const tkhd = fullBox(80);
    new DataView(tkhd.buffer).setUint32(12, trackId, false);
    const mdhd = fullBox(20);
    new DataView(mdhd.buffer).setUint32(12, 90000, false);
    const hdlr = new Uint8Array(25);
    hdlr.set(Uint8Array.from(handler, (ch) => ch.charCodeAt(0)), 8);
    return buildIsoBox('trak', [buildIsoBox('tkhd', [tkhd]), buildIsoBox('mdia', [buildIsoBox('mdhd', [mdhd]), buildIsoBox('hdlr', [hdlr])])]);
  };
  const muxedMoov = buildIsoBox('moov', [trak(1, 'vide'), trak(2, 'soun')]);
  const files = retimeFiles();
  files.set('v-init-a.mp4', muxedMoov);
  const byTrack = await saveRetimed(buildRetimeMpd(), files, { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true });
  assert.deepEqual(byTrack.get(1), [0, 1, 0, 1].map((n) => n * RETIME_VIDEO_SEGMENT_TICKS));
});

test('streamPlaylistToWritable does not re-time either track when one init has a zero timescale', async () => {
  const files = retimeFiles();
  files.set('a-init-a.mp4', makeSignedInit('soun', 'mp4a-a', 0));
  const byTrack = await saveRetimed(buildRetimeMpd({ withAudio: true }), files);
  assert.deepEqual(byTrack.get(1), [0, 1, 0, 1].map((n) => n * RETIME_VIDEO_SEGMENT_TICKS));
  assert.deepEqual(byTrack.get(2), [0, 1, 0, 1].map((n) => n * RETIME_AUDIO_SEGMENT_TICKS));
});

test('streamPlaylistToWritable in the mixed path (fMP4 video, audio without init) does not shift the video alone', async () => {
  const files = retimeFiles();
  const [adts] = buildAdtsSegments({ segmentCount: 1, framesPerSegment: 2, sampleRate: RETIME_AUDIO_TIMESCALE });
  ['a-p1a.m4s', 'a-p1b.m4s', 'a-p2a.m4s', 'a-p2b.m4s'].forEach((name) => files.set(name, adts));
  const byTrack = await saveRetimed(buildRetimeMpd({ withAudio: true, audioInit: false }), files);
  assert.deepEqual(byTrack.get(1), [0, 1, 0, 1].map((n) => n * RETIME_VIDEO_SEGMENT_TICKS));
});

test('the saver controller aborts the writable and reports the mixed period reason when the stream is refused', async () => {
  const messages = (key, subs = []) => `${key}|${subs.join(',')}`;
  const elements = new Map();
  const doc = {
    documentElement: {},
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, { classList: { toggle() {}, add() {}, remove() {} }, style: {}, setAttribute() {}, addEventListener() {} });
      }
      return elements.get(id);
    }
  };
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(buildTwoPeriodMpd('v-init-b.mp4'), periodInitFiles());
  const controller = createStreamSaverController({
    documentRef: doc,
    windowRef: {
      location: { search: '?jobId=1' },
      showSaveFilePicker: async () => ({ createWritable: async () => writable })
    },
    chromeApi: {
      storage: {
        session: {
          get: async () => ({
            [`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}1`]: { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }
          })
        }
      }
    },
    translateFn: messages,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    fetchFn
  });
  await controller.init();
  await controller.handleStartClick();
  assert.equal(writable.aborted, true);
  assert.equal(writable.closed, false);
  assert.equal(writable.chunks.length, 0);
  assert.equal(doc.getElementById('statusText').textContent, 'saver_error_failed|popup_error_mixed_period_inits|');
});

const TRUNCATION_MPD_URL = 'https://cdn.example.com/dash/periods.mpd';

function buildNumberedDurationMpd(segmentCount) {
  return `<MPD type="static"><Period duration="PT${segmentCount}S">
    <AdaptationSet mimeType="video/mp4"><Representation id="v" width="640" height="360" bandwidth="1000">
      <SegmentTemplate duration="1" startNumber="1" initialization="v-init.mp4" media="v-$Number$.m4s"/>
    </Representation></AdaptationSet>
  </Period></MPD>`;
}

function createTruncationController(mpd, translateFn) {
  const makeEl = () => createFakeSaverEl();
  const map = new Map([
    ['sourceUrl', makeEl()],
    ['startBtn', makeEl()],
    ['cancelBtn', makeEl()],
    ['progressBar', makeEl()],
    ['statusText', makeEl()]
  ]);
  const writable = createMemoryWritable();
  const { fetchFn } = createPeriodsFetch(mpd);
  const controller = createStreamSaverController({
    documentRef: { documentElement: { lang: '' }, getElementById: (id) => map.get(id) },
    windowRef: {
      location: { search: '?jobId=trunc_job' },
      showSaveFilePicker: async () => ({ createWritable: async () => writable })
    },
    chromeApi: {
      storage: {
        session: {
          get: async (k) => ({
            [k]: { url: TRUNCATION_MPD_URL, playlistUrl: TRUNCATION_MPD_URL, isStream: true, suggestedFilename: 'x.mp4' }
          })
        }
      }
    },
    fetchFn,
    translateFn,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  return { controller, writable };
}

const TRUNCATION_SEGMENT_COUNT = LIMITS.MAX_DASH_TIMELINE_SEGMENTS + 5;

test('streamPlaylistToWritable reports a truncated plan through onPlan, once, and a normal plan as not truncated', async () => {
  const plans = [];
  const truncated = await streamPlaylistToWritable(
    { url: TRUNCATION_MPD_URL, playlistUrl: TRUNCATION_MPD_URL, isStream: true },
    createMemoryWritable(),
    { fetchFn: createPeriodsFetch(buildNumberedDurationMpd(TRUNCATION_SEGMENT_COUNT)).fetchFn, onPlan: (p) => plans.push(p) }
  );
  assert.ok(truncated > 0);
  assert.deepEqual(plans, [{ segmentsTruncated: true }]);

  const normalPlans = [];
  await streamPlaylistToWritable(
    { url: TRUNCATION_MPD_URL, playlistUrl: TRUNCATION_MPD_URL, isStream: true },
    createMemoryWritable(),
    { fetchFn: createPeriodsFetch(buildNumberedDurationMpd(3)).fetchFn, onPlan: (p) => normalPlans.push(p) }
  );
  assert.deepEqual(normalPlans, [{ segmentsTruncated: false }]);
});

test('the saver controller shows the truncated status with the size and the segment limit, and the normal status otherwise', async () => {
  const translate = (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k);

  const truncatedRun = createTruncationController(buildNumberedDurationMpd(TRUNCATION_SEGMENT_COUNT), translate);
  await truncatedRun.controller.init();
  await truncatedRun.controller.handleStartClick();
  const truncatedBytes = truncatedRun.writable.chunks.reduce((sum, c) => sum + c.byteLength, 0);
  assert.equal(
    truncatedRun.controller.els.statusText.textContent,
    `saver_status_done_truncated:${formatBytes(truncatedBytes)},${LIMITS.MAX_DASH_TIMELINE_SEGMENTS}`
  );
  assert.equal(truncatedRun.controller.els.statusText.classList.contains('is-done'), true);

  const normalRun = createTruncationController(buildNumberedDurationMpd(3), translate);
  await normalRun.controller.init();
  await normalRun.controller.handleStartClick();
  const normalBytes = normalRun.writable.chunks.reduce((sum, c) => sum + c.byteLength, 0);
  assert.equal(normalRun.controller.els.statusText.textContent, `saver_status_done:${formatBytes(normalBytes)}`);
  assert.equal(normalRun.controller.els.statusText.classList.contains('is-done'), true);
});

test('the saver controller aborts the signal of a failed run so in-flight sibling fetches stop (OF-7)', async () => {
  const messages = (key, subs = []) => `${key}|${subs.join(',')}`;
  const elements = new Map();
  const doc = {
    documentElement: {},
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, { classList: { toggle() {}, add() {}, remove() {} }, style: {}, setAttribute() {}, addEventListener() {} });
      }
      return elements.get(id);
    }
  };
  const writable = createMemoryWritable();
  const { fetchFn: baseFetch } = createPeriodsFetch(
    buildTwoPeriodMpd('v-init-a.mp4'),
    periodInitFiles(),
    new Set(['v-p1.m4s'])
  );
  const siblingSignals = [];
  const fetchFn = (url, init) => {
    if (String(url).endsWith('v-p2.m4s')) {
      // A sibling that never completes on its own: it only ends when its signal is aborted
      siblingSignals.push(init.signal);
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    return baseFetch(url, init);
  };
  const controller = createStreamSaverController({
    documentRef: doc,
    windowRef: {
      location: { search: '?jobId=1' },
      showSaveFilePicker: async () => ({ createWritable: async () => writable })
    },
    chromeApi: {
      storage: {
        session: {
          get: async () => ({
            [`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}1`]: { url: PERIODS_MPD_URL, playlistUrl: PERIODS_MPD_URL, isStream: true }
          })
        }
      }
    },
    translateFn: messages,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    fetchFn
  });
  await controller.init();
  await controller.handleStartClick();
  assert.equal(writable.aborted, true);
  assert.ok(siblingSignals.length > 0, 'the sibling segment was requested');
  assert.ok(siblingSignals.every((signal) => signal.aborted), 'the sibling fetch signal is aborted once the run failed');
});
