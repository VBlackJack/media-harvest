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

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { boxPayload, parseTopLevelBoxes } from '../scripts/e2e/mp4_boxes.mjs';
import { checkAnimatedGif, describeWebm } from '../scripts/e2e/containers.mjs';
import {
  LIVE_END_AFTER_GETS,
  SEGMENT_PAYLOAD_BYTES,
  buildDirectMp4,
  buildFmp4Init,
  buildFmp4Segment,
  buildPng,
  createMediaRoutes,
  describeBoxTypes,
  expectedLiveFile,
  expectedVodFile,
  readSegmentIndices
} from '../scripts/e2e/fixtures.mjs';
import { assertContiguousIndices, findBuild, normalizePath } from '../scripts/e2e/flows.mjs';
import {
  buildMseAnimatedPayload,
  buildMseMimeCandidates,
  createRecordedMediaRoutes,
  findMseItem,
  summarizeMseItem
} from '../scripts/e2e/recorded_media.mjs';
import {
  buildRefererPageUrl,
  countRefererRequestsOnHost,
  createRefererRoutes,
  describeRefererLog,
  extractHostname,
  filterRefererLog,
  findRefererViolations,
  isRefererAccepted,
  isRefererPath,
  listenOnSecondHost,
  renderRefererMaster,
  renderRefererMedia
} from '../scripts/e2e/referer_scope.mjs';
import { crc32, readZipEntries } from '../scripts/e2e/zip_reader.mjs';
import { buildZipUint8Array, buildZipUint8ArrayAsync } from '../src/shared/zip_builder.js';

// The constants below deliberately duplicate the fixture values: they are an independent oracle,
// so a wrong edit in scripts/e2e/fixtures.mjs cannot silently change what these tests expect.
const HTTP_NOT_FOUND = 404;
const HTTP_TEAPOT = 418;
const HTTP_OK = 200;
const LOCALHOST = '127.0.0.1';
const DIRECT_MP4_BYTES = 3072;
const VOD_SEGMENTS = 4;
const LIVE_WINDOW = 3;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_FIRST_CHUNK_OFFSET = 8;
const PNG_CHUNK_OVERHEAD = 12;
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;
const CRC32_CHECK_INPUT = '123456789';
const CRC32_CHECK_VALUE = 0xcbf43926;
const REPEAT_COUNT = 50;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const UPLOAD_LIMIT_BYTES = 8 * 1024 * 1024;
const WEBM_MSE_FALLBACKS = ['video/webm; codecs="vp8"', 'video/webm; codecs="vp9"', 'video/webm'];
const MP4_AVC_FALLBACKS = ['video/mp4; codecs="avc1.42E01E"', 'video/mp4; codecs="avc1.4D401E"', 'video/mp4; codecs="avc1.64001E"'];

describe('mp4_boxes', () => {
  it('parses the init segment as ftyp + moov', () => {
    const init = buildFmp4Init();
    const boxes = parseTopLevelBoxes(init);
    assert.deepEqual(boxes.map((b) => b.type), ['ftyp', 'moov']);
    assert.equal(boxes[0].offset, 0);
    assert.equal(boxes[1].offset, boxes[0].size);
    assert.equal(boxes[1].offset + boxes[1].size, init.byteLength);
    assert.ok(boxes.every((b) => b.headerSize === 8));
  });

  it('parses a segment as moof + mdat with the expected payload size', () => {
    const segment = buildFmp4Segment(2);
    const boxes = parseTopLevelBoxes(segment);
    assert.deepEqual(boxes.map((b) => b.type), ['moof', 'mdat']);
    assert.equal(boxPayload(segment, boxes[1]).byteLength, SEGMENT_PAYLOAD_BYTES);
  });

  it('stores index + 1 in the mfhd sequence number', () => {
    const segment = buildFmp4Segment(4);
    const [moof] = parseTopLevelBoxes(segment);
    const inner = parseTopLevelBoxes(boxPayload(segment, moof));
    assert.deepEqual(inner.map((b) => b.type), ['mfhd']);
    const mfhd = boxPayload(boxPayload(segment, moof), inner[0]);
    assert.equal(new DataView(mfhd.buffer, mfhd.byteOffset, mfhd.byteLength).getUint32(4), 5);
  });

  it('throws on truncated and malformed input', () => {
    const segment = buildFmp4Segment(0);
    assert.throws(() => parseTopLevelBoxes(segment.subarray(0, segment.byteLength - 1)), /overruns/);
    assert.throws(() => parseTopLevelBoxes(segment.subarray(0, 5)), /Truncated/);
    const tinySize = Uint8Array.of(0, 0, 0, 4, 0x66, 0x72, 0x65, 0x65);
    assert.throws(() => parseTopLevelBoxes(tinySize), /invalid size/);
  });

  it('supports 64-bit largesize and size 0 (to end of buffer)', () => {
    const large = Uint8Array.of(0, 0, 0, 1, 0x66, 0x72, 0x65, 0x65, 0, 0, 0, 0, 0, 0, 0, 18, 9, 9);
    const toEnd = Uint8Array.of(0, 0, 0, 0, 0x73, 0x6b, 0x69, 0x70, 1, 2, 3);
    const boxes = parseTopLevelBoxes(Uint8Array.from([...large, ...toEnd]));
    assert.deepEqual(boxes.map((b) => [b.type, b.size, b.headerSize]), [['free', 18, 16], ['skip', 11, 8]]);
    assert.deepEqual([...boxPayload(large, boxes[0])], [9, 9]);
    const truncatedLarge = large.subarray(0, 12);
    assert.throws(() => parseTopLevelBoxes(truncatedLarge), /Truncated 64-bit/);
  });
});

describe('fixtures: fMP4 builders', () => {
  it('reads segment indices from init + segments', () => {
    const file = expectedLiveFile([3, 4, 5]);
    assert.deepEqual(describeBoxTypes(file), ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat']);
    assert.deepEqual(readSegmentIndices(file), [3, 4, 5]);
  });

  it('is deterministic', () => {
    assert.deepEqual(buildFmp4Segment(7), buildFmp4Segment(7));
    assert.notDeepEqual(buildFmp4Segment(7), buildFmp4Segment(8));
    assert.deepEqual(buildFmp4Init(), buildFmp4Init());
  });

  it('rejects an mdat without the SEG! marker', () => {
    const bogus = Uint8Array.of(0, 0, 0, 16, 0x6d, 0x64, 0x61, 0x74, 1, 2, 3, 4, 5, 6, 7, 8);
    assert.throws(() => readSegmentIndices(bogus), /marker/);
  });

  it('builds the expected VOD file', () => {
    assert.deepEqual(readSegmentIndices(expectedVodFile()), [0, 1, 2, 3]);
  });

  it('builds a direct mp4 of exact size', () => {
    const mp4 = buildDirectMp4();
    assert.equal(mp4.length, DIRECT_MP4_BYTES);
    assert.deepEqual(describeBoxTypes(mp4), ['ftyp', 'moov', 'mdat']);
    assert.equal(buildDirectMp4(5000).length, 5000);
    assert.deepEqual(buildDirectMp4(), buildDirectMp4());
    assert.throws(() => buildDirectMp4(10), /minimum/);
  });
});

describe('fixtures: PNG builder', () => {
  it('emits a signature, IHDR dimensions and valid chunk CRCs', () => {
    const png = buildPng(40, 30, [200, 30, 30]);
    assert.deepEqual([...png.subarray(0, PNG_SIGNATURE.length)], PNG_SIGNATURE);
    assert.equal(png.readUInt32BE(PNG_WIDTH_OFFSET), 40);
    assert.equal(png.readUInt32BE(PNG_HEIGHT_OFFSET), 30);

    const types = [];
    let offset = PNG_FIRST_CHUNK_OFFSET;
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      const type = png.toString('latin1', offset + 4, offset + 8);
      const crcStored = png.readUInt32BE(offset + 8 + length);
      assert.equal(crc32(png.subarray(offset + 4, offset + 8 + length)), crcStored, `CRC of ${type}`);
      types.push(type);
      offset += length + PNG_CHUNK_OVERHEAD;
    }
    assert.equal(offset, png.length);
    assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND']);
  });

  it('is deterministic and color dependent', () => {
    assert.deepEqual(buildPng(8, 8, [1, 2, 3]), buildPng(8, 8, [1, 2, 3]));
    assert.notDeepEqual(buildPng(8, 8, [1, 2, 3]), buildPng(8, 8, [3, 2, 1]));
  });
});

describe('zip_reader', () => {
  it('matches the CRC-32 check value', () => {
    assert.equal(crc32(new TextEncoder().encode(CRC32_CHECK_INPUT)), CRC32_CHECK_VALUE);
  });

  it('round trips a stored PNG and a deflated text entry', async () => {
    const png = new Uint8Array(buildPng(16, 16, [10, 20, 30]));
    const text = new TextEncoder().encode('media harvest zip round trip\n'.repeat(REPEAT_COUNT));
    const zip = await buildZipUint8ArrayAsync([
      { name: 'image.png', data: png },
      { name: 'notes.txt', data: text }
    ]);
    const entries = readZipEntries(zip);
    assert.deepEqual(entries.map((e) => e.name), ['image.png', 'notes.txt']);
    assert.equal(entries[0].method, 0);
    assert.equal(entries[1].method, 8);
    assert.ok(entries[1].compressedSize < entries[1].size);
    for (const entry of entries) {
      assert.equal(entry.crcOk, true, entry.name);
    }
    assert.deepEqual(entries[0].data, png);
    assert.deepEqual(entries[1].data, text);
  });

  // Local file header layout: fixed part, then file name, then extra field, then the data.
  const LOCAL_HEADER_FIXED_BYTES = 30;
  const LOCAL_HEADER_NAME_LENGTH_OFFSET = 26;
  const LOCAL_HEADER_EXTRA_LENGTH_OFFSET = 28;

  /** Offset of the first entry's data, read from the local header (first entry starts at 0). */
  function localDataOffset(zip) {
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    return (
      LOCAL_HEADER_FIXED_BYTES +
      view.getUint16(LOCAL_HEADER_NAME_LENGTH_OFFSET, true) +
      view.getUint16(LOCAL_HEADER_EXTRA_LENGTH_OFFSET, true)
    );
  }

  it('reads a synchronous store-only archive', () => {
    const data = Uint8Array.of(1, 2, 3, 4, 5);
    const entries = readZipEntries(buildZipUint8Array([{ name: 'a.bin', data }]));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].crcOk, true);
    assert.deepEqual(entries[0].data, data);
  });

  it('flags a corrupted entry through crcOk', () => {
    const data = new TextEncoder().encode('corrupt me please');
    const zip = buildZipUint8Array([{ name: 'a.txt', data }]);
    zip[localDataOffset(zip)] ^= 0xff;
    assert.equal(readZipEntries(zip)[0].crcOk, false);
  });

  describe('corruption detection is independent of the clock', () => {
    // 12:26:00 local puts 0x63 ('c', the first byte of the payload) into the DOS time field.
    const CLOCK_TIMES = [
      ['12:26 (DOS time holds the first payload byte)', new Date(2026, 5, 15, 12, 26, 0)],
      ['03:03 on 3 March', new Date(2026, 2, 3, 3, 3, 0)],
      ['23:59 on 31 December', new Date(2026, 11, 31, 23, 59, 58)]
    ];

    for (const [label, now] of CLOCK_TIMES) {
      it(`flags a corrupted entry at ${label}`, (t) => {
        t.mock.timers.enable({ apis: ['Date'], now: now.getTime() });
        const data = new TextEncoder().encode('corrupt me please');
        const zip = buildZipUint8Array([{ name: 'a.txt', data }]);
        assert.equal(readZipEntries(zip)[0].crcOk, true);
        zip[localDataOffset(zip)] ^= 0xff;
        assert.equal(readZipEntries(zip)[0].crcOk, false);
      });
    }
  });

  it('throws on malformed input', () => {
    assert.throws(() => readZipEntries(new Uint8Array(4)), /too small/);
    assert.throws(() => readZipEntries(new Uint8Array(64)), /end of central directory/);
    const zip = buildZipUint8Array([{ name: 'a.bin', data: Uint8Array.of(1, 2, 3) }]);
    const broken = zip.slice();
    broken[0] = 0;
    assert.throws(() => readZipEntries(broken), /bad signature/);
  });
});

describe('createMediaRoutes', () => {
  const routes = createMediaRoutes();
  let server;
  let base;

  before(async () => {
    server = http.createServer((req, res) => {
      if (!routes.handle(req, res)) {
        res.writeHead(HTTP_TEAPOT);
        res.end('fallback');
      }
    });
    await new Promise((resolve) => server.listen(0, LOCALHOST, resolve));
    base = `http://${LOCALHOST}:${server.address().port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    routes.reset();
  });

  async function getText(pathname) {
    const res = await fetch(`${base}${pathname}`);
    return { res, text: await res.text() };
  }

  function parsePlaylist(text) {
    const first = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)[1]);
    const segments = [...text.matchAll(/^seg\/(\d+)\.m4s$/gm)].map((m) => Number(m[1]));
    return { first, segments, ended: text.includes('#EXT-X-ENDLIST') };
  }

  it('advances the live playlist per GET without ENDLIST', async () => {
    const seen = [];
    for (let i = 0; i < 4; i += 1) {
      const { res, text } = await getText('/live/live/index.m3u8?cache=bust');
      assert.equal(res.status, HTTP_OK);
      assert.equal(res.headers.get('content-type'), 'application/vnd.apple.mpegurl');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.ok(text.startsWith('#EXTM3U'));
      assert.ok(text.includes('#EXT-X-VERSION:7'));
      assert.ok(text.includes('#EXT-X-TARGETDURATION:1'));
      assert.ok(text.includes('#EXT-X-MAP:URI="init.mp4"'));
      assert.ok(!text.includes('PLAYLIST-TYPE'));
      const parsed = parsePlaylist(text);
      assert.equal(parsed.ended, false);
      assert.equal(parsed.segments.length, LIVE_WINDOW);
      assert.deepEqual(parsed.segments, [parsed.first, parsed.first + 1, parsed.first + 2]);
      assert.equal((text.match(/#EXTINF:1\.000,/g) || []).length, LIVE_WINDOW);
      seen.push(parsed.first);
    }
    assert.deepEqual(seen, [0, 1, 2, 3]);
    assert.equal(routes.stats.live.playlistGets, 4);
    assert.equal(routes.stats.live.highestExposed, 5);
  });

  it('ends the liveend stream and freezes its window', async () => {
    const firsts = [];
    const endedFlags = [];
    for (let i = 0; i < LIVE_END_AFTER_GETS + 3; i += 1) {
      const { text } = await getText('/live/liveend/index.m3u8');
      const parsed = parsePlaylist(text);
      assert.equal(parsed.segments.length, LIVE_WINDOW);
      firsts.push(parsed.first);
      endedFlags.push(parsed.ended);
    }
    assert.deepEqual(firsts, [0, 1, 2, 3, 4, 5, 6, 6, 6]);
    assert.deepEqual(endedFlags, [false, false, false, false, false, false, true, true, true]);
    assert.equal(routes.stats.liveend.highestExposed, LIVE_END_AFTER_GETS + LIVE_WINDOW - 1);
  });

  it('answers 404 for unexposed segments and 200 once exposed', async () => {
    assert.equal((await fetch(`${base}/live/live/seg/0.m4s`)).status, HTTP_NOT_FOUND);
    await getText('/live/live/index.m3u8');
    const ok = await fetch(`${base}/live/live/seg/2.m4s`);
    assert.equal(ok.status, HTTP_OK);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), buildFmp4Segment(2));
    assert.equal((await fetch(`${base}/live/live/seg/3.m4s`)).status, HTTP_NOT_FOUND);
    await getText('/live/live/index.m3u8');
    assert.equal((await fetch(`${base}/live/live/seg/3.m4s`)).status, HTTP_OK);
    assert.deepEqual([...routes.stats.live.segmentsServed].sort((a, b) => a - b), [2, 3]);
    assert.equal(routes.stats.liveend.segmentsServed.size, 0);
  });

  it('serves the live init segment', async () => {
    const res = await fetch(`${base}/live/liveend/init.mp4`);
    assert.equal(res.status, HTTP_OK);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), buildFmp4Init());
  });

  it('serves a static VOD playlist and its segments', async () => {
    const { res, text } = await getText('/vod/index.m3u8');
    assert.equal(res.status, HTTP_OK);
    const parsed = parsePlaylist(text);
    assert.equal(parsed.first, 0);
    assert.deepEqual(parsed.segments, [0, 1, 2, 3]);
    assert.equal(parsed.ended, true);
    assert.ok(text.includes('#EXT-X-PLAYLIST-TYPE:VOD'));

    const initRes = await fetch(`${base}/vod/init.mp4`);
    assert.deepEqual(new Uint8Array(await initRes.arrayBuffer()), buildFmp4Init());
    const chunks = [new Uint8Array(await (await fetch(`${base}/vod/init.mp4`)).arrayBuffer())];
    for (let i = 0; i < VOD_SEGMENTS; i += 1) {
      const segRes = await fetch(`${base}/vod/seg/${i}.m4s`);
      assert.equal(segRes.status, HTTP_OK);
      chunks.push(new Uint8Array(await segRes.arrayBuffer()));
    }
    assert.equal((await fetch(`${base}/vod/seg/${VOD_SEGMENTS}.m4s`)).status, HTTP_NOT_FOUND);
    assert.deepEqual([...routes.stats.vod.segmentsServed].sort((a, b) => a - b), [0, 1, 2, 3]);
    assert.deepEqual(
      Buffer.concat(chunks),
      Buffer.from(expectedVodFile())
    );
  });

  it('serves the direct mp4 with Content-Length', async () => {
    const res = await fetch(`${base}/media/direct.mp4`);
    assert.equal(res.status, HTTP_OK);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.equal(res.headers.get('content-length'), String(DIRECT_MP4_BYTES));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal((await res.arrayBuffer()).byteLength, DIRECT_MP4_BYTES);
  });

  it('serves the PNG images', async () => {
    const a = await fetch(`${base}/img/a.png`);
    const aBytes = Buffer.from(await a.arrayBuffer());
    assert.equal(a.headers.get('content-type'), 'image/png');
    assert.equal(a.headers.get('content-length'), String(aBytes.length));
    assert.equal(aBytes.readUInt32BE(PNG_WIDTH_OFFSET), 40);
    assert.equal(aBytes.readUInt32BE(PNG_HEIGHT_OFFSET), 30);
    const b = await fetch(`${base}/img/b.png`);
    const bBytes = Buffer.from(await b.arrayBuffer());
    assert.equal(bBytes.readUInt32BE(PNG_WIDTH_OFFSET), 64);
    assert.equal(bBytes.readUInt32BE(PNG_HEIGHT_OFFSET), 48);
  });

  it('returns false for unknown paths and non-GET methods', async () => {
    const res = await fetch(`${base}/not/a/route`);
    assert.equal(res.status, HTTP_TEAPOT);
    const post = await fetch(`${base}/media/direct.mp4`, { method: 'POST' });
    assert.equal(post.status, HTTP_TEAPOT);
  });

  it('restores everything on reset()', async () => {
    await getText('/live/live/index.m3u8');
    await getText('/live/liveend/index.m3u8');
    await fetch(`${base}/live/live/seg/0.m4s`);
    await fetch(`${base}/vod/seg/1.m4s`);
    assert.equal(routes.stats.live.playlistGets, 1);
    routes.reset();
    assert.equal(routes.stats.live.playlistGets, 0);
    assert.equal(routes.stats.liveend.playlistGets, 0);
    assert.equal(routes.stats.live.highestExposed, -1);
    assert.equal(routes.stats.live.segmentsServed.size, 0);
    assert.equal(routes.stats.vod.segmentsServed.size, 0);
    const { text } = await getText('/live/live/index.m3u8');
    assert.equal(parsePlaylist(text).first, 0);
    assert.equal((await fetch(`${base}/live/live/seg/5.m4s`)).status, HTTP_NOT_FOUND);
  });
});

describe('flows helpers', () => {
  it('normalizePath resolves existing paths and falls back to an absolute path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-e2e-helpers-'));
    try {
      assert.equal(normalizePath(dir), normalizePath(`${dir}${path.sep}.`));
      assert.equal(normalizePath(dir), normalizePath(path.join(dir, 'child', '..')));
      const missing = path.join(dir, 'does-not-exist');
      assert.equal(normalizePath(missing), normalizePath(path.join(dir, 'x', '..', 'does-not-exist')));
      assert.ok(path.isAbsolute(normalizePath(missing)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('assertContiguousIndices returns contiguous indices and rejects gaps or duplicates', () => {
    assert.deepEqual(assertContiguousIndices(expectedLiveFile([0, 1, 2])), [0, 1, 2]);
    assert.deepEqual(assertContiguousIndices(expectedLiveFile([])), []);
    assert.throws(() => assertContiguousIndices(expectedLiveFile([0, 2])), /not contiguous/);
    assert.throws(() => assertContiguousIndices(expectedLiveFile([0, 1, 1])), /not contiguous/);
    assert.throws(() => assertContiguousIndices(expectedLiveFile([1, 2])), /not contiguous/);
  });

  it('findBuild finds a build by request id and tolerates malformed responses', () => {
    const response = { builds: [{ requestId: 'a', bytes: 1 }, { requestId: 'b', bytes: 2 }] };
    assert.equal(findBuild(response, 'b').bytes, 2);
    assert.equal(findBuild(response, 'c'), undefined);
    assert.equal(findBuild({ builds: 'nope' }, 'a'), undefined);
    assert.equal(findBuild(null, 'a'), undefined);
    assert.equal(findBuild(undefined, 'a'), undefined);
  });
});

describe('describeWebm per-track block counting', () => {
  const UNKNOWN_SIZE = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
  const element = (id, payload) => [...id, 0x80 | payload.length, ...payload];
  const trackEntry = (number, type) => element([0xae], [...element([0xd7], [number]), ...element([0x83], [type])]);
  const simpleBlock = (track) => element([0xa3], [0x80 | track, 0x00, 0x00, 0x80, 0xaa]);
  const buildWebm = (clusterBody) => Uint8Array.from([
    ...element([0x1a, 0x45, 0xdf, 0xa3], []),
    0x18, 0x53, 0x80, 0x67, ...UNKNOWN_SIZE,
    ...element([0x16, 0x54, 0xae, 0x6b], [...trackEntry(1, 1), ...trackEntry(2, 2)]),
    0x1f, 0x43, 0xb6, 0x75, ...UNKNOWN_SIZE,
    ...clusterBody
  ]);

  it('counts blocks per track inside an unknown-size cluster', () => {
    const info = describeWebm(buildWebm([...simpleBlock(1), ...simpleBlock(1), ...simpleBlock(2)]));
    assert.deepEqual(info.trackTypes, [1, 2]);
    assert.equal(info.clusterCount, 1);
    assert.deepEqual(info.tracks.map((track) => track.blockCount), [2, 1]);
  });

  it('reports zero blocks for a track that declares an entry but writes no block', () => {
    const info = describeWebm(buildWebm(simpleBlock(1)));
    assert.deepEqual(info.tracks.map((track) => track.blockCount), [1, 0]);
  });
});

describe('recorded media: MSE mime candidates', () => {
  it('falls back to the WebM candidates without a recorded type', () => {
    assert.deepEqual(buildMseMimeCandidates(), WEBM_MSE_FALLBACKS);
    assert.deepEqual(buildMseMimeCandidates(''), WEBM_MSE_FALLBACKS);
    assert.deepEqual(buildMseMimeCandidates('   '), WEBM_MSE_FALLBACKS);
    assert.deepEqual(buildMseMimeCandidates(null), WEBM_MSE_FALLBACKS);
  });

  it('puts a recorded WebM type first in MediaSource form, without duplicates', () => {
    assert.deepEqual(buildMseMimeCandidates('video/webm;codecs=vp9'), [
      'video/webm; codecs="vp9"', 'video/webm; codecs="vp8"', 'video/webm'
    ]);
    assert.deepEqual(buildMseMimeCandidates('video/webm;codecs=vp8'), WEBM_MSE_FALLBACKS);
    assert.deepEqual(buildMseMimeCandidates('video/webm'), WEBM_MSE_FALLBACKS);
  });

  it('keeps a recorded MP4 codec string and adds the H.264 fallbacks for avc codecs only', () => {
    assert.deepEqual(buildMseMimeCandidates('video/mp4;codecs=avc1.64001F'), ['video/mp4; codecs="avc1.64001F"', ...MP4_AVC_FALLBACKS]);
    assert.deepEqual(buildMseMimeCandidates('Video/MP4; codecs="avc3.42E01E"'), ['video/mp4; codecs="avc3.42E01E"', ...MP4_AVC_FALLBACKS]);
    assert.deepEqual(buildMseMimeCandidates('video/mp4;codecs=avc1.42E01E'), MP4_AVC_FALLBACKS);
    assert.deepEqual(buildMseMimeCandidates('video/mp4'), MP4_AVC_FALLBACKS);
    assert.deepEqual(buildMseMimeCandidates('video/mp4;codecs=vp09.00.10.08'), ['video/mp4; codecs="vp09.00.10.08"']);
  });

  it('handles unknown containers and custom lists', () => {
    assert.deepEqual(buildMseMimeCandidates('video/x-custom'), ['video/x-custom']);
    assert.deepEqual(buildMseMimeCandidates('video/x-custom;codecs=abc'), ['video/x-custom; codecs="abc"']);
    assert.deepEqual(buildMseMimeCandidates('', { webm: ['a'], mp4Avc: ['b'] }), ['a']);
    assert.deepEqual(buildMseMimeCandidates('video/mp4', { webm: ['a'], mp4Avc: ['b'] }), ['b']);
  });

  it('runs standalone once serialized, as the MSE page uses it', () => {
    const lists = { webm: ['w'], mp4Avc: ['m'] };
    const standalone = new Function(`return (${buildMseMimeCandidates.toString()});`)();
    assert.deepEqual(standalone('video/mp4;codecs=avc1.4d401f', lists), ['video/mp4; codecs="avc1.4d401f"', 'm']);
  });
});

describe('recorded media: MSE item helpers', () => {
  it('findMseItem returns the first MSE item and tolerates malformed listings', () => {
    const listing = { items: [{ url: 'a', isMse: false }, null, { url: 'mse://1', isMse: true }, { url: 'mse://2', isMse: true }] };
    assert.equal(findMseItem(listing).url, 'mse://1');
    assert.equal(findMseItem({ items: [{ url: 'a' }] }), undefined);
    assert.equal(findMseItem({ items: [{ url: 'a', isMse: 'yes' }] }), undefined);
    assert.equal(findMseItem({ items: 'nope' }), undefined);
    assert.equal(findMseItem(null), undefined);
  });

  it('buildMseAnimatedPayload maps the listed item to the EXPORT_ANIMATED_MEDIA payload', () => {
    const item = {
      url: 'mse://abc',
      mseId: 'abc',
      frameId: 3,
      type: 'video',
      videoMime: 'video/webm; codecs="vp8"',
      mimeType: 'video/webm; codecs="vp8"',
      sizeBytes: 99,
      ext: 'webm'
    };
    assert.deepEqual(buildMseAnimatedPayload(item, { tabId: 7, presetId: 'gif', filename: 'out' }), {
      url: 'mse://abc',
      isMse: true,
      mseId: 'abc',
      frameId: 3,
      mediaType: 'video',
      videoMime: 'video/webm; codecs="vp8"',
      mimeType: 'video/webm; codecs="vp8"',
      tabId: 7,
      presetId: 'gif',
      filename: 'out'
    });
  });
});

describe('summarizeMseItem', () => {
  it('keeps the identifying fields and drops the poster and other bulky fields', () => {
    const summary = summarizeMseItem({
      url: 'mse://x', mseId: 'x', frameId: 0, type: 'video', ext: 'mp4', mimeType: 'video/mp4', videoMime: 'video/mp4',
      audioMime: '', sizeBytes: 10, capped: false, poster: 'data:image/jpeg;base64,AAAA', blobUrl: 'blob:x', title: 't'
    });
    assert.deepEqual(summary, {
      url: 'mse://x', mseId: 'x', frameId: 0, type: 'video', ext: 'mp4', mimeType: 'video/mp4', videoMime: 'video/mp4',
      audioMime: '', sizeBytes: 10, capped: false
    });
    assert.deepEqual(summarizeMseItem({ url: 'mse://y' }), { url: 'mse://y' });
    assert.equal(summarizeMseItem(null), null);
    assert.equal(summarizeMseItem('mse://z'), null);
  });
});

describe('checkAnimatedGif', () => {
  const LOGICAL_WIDTH = 4;
  const LOGICAL_HEIGHT = 3;
  const header = (width, height) => [
    ...Buffer.from('GIF89a', 'ascii'),
    width & 0xff, width >> 8, height & 0xff, height >> 8,
    0x80, 0x00, 0x00,
    0, 0, 0, 255, 255, 255
  ];
  const frame = [
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, LOGICAL_WIDTH, 0x00, LOGICAL_HEIGHT, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00
  ];
  const build = ({ width = LOGICAL_WIDTH, height = LOGICAL_HEIGHT, frames = 2, trailer = true } = {}) => Uint8Array.from([
    ...header(width, height),
    ...Array.from({ length: frames }, () => frame).flat(),
    ...(trailer ? [0x3b] : [])
  ]);

  it('accepts an animated GIF and reports its geometry and frames', () => {
    const gif = checkAnimatedGif(build({ frames: 3 }), 2, 'ok');
    assert.equal(gif.signature, 'GIF89a');
    assert.equal(gif.width, LOGICAL_WIDTH);
    assert.equal(gif.height, LOGICAL_HEIGHT);
    assert.equal(gif.frameCount, 3);
  });

  it('rejects too few frames, a zero screen, a missing trailer and bad input', () => {
    assert.throws(() => checkAnimatedGif(build({ frames: 1 }), 2, 'one'), /one: GIF has 1 frame\(s\), expected at least 2/);
    assert.throws(() => checkAnimatedGif(build({ width: 0 }), 2, 'flat'), /flat: GIF logical screen is 0x3/);
    assert.throws(() => checkAnimatedGif(build({ trailer: false }), 2, 'cut'), /cut: GIF has no trailer block/);
    assert.throws(() => checkAnimatedGif(Uint8Array.of(1, 2, 3), 2, 'tiny'), /tiny: 3 B is too short/);
    assert.throws(() => checkAnimatedGif(null, 2, 'none'), /none: 0 B is too short/);
    const png = build();
    png[0] = 0x89;
    assert.throws(() => checkAnimatedGif(png, 2, 'png'), /bad GIF signature/);
  });
});

describe('createRecordedMediaRoutes', () => {
  const routes = createRecordedMediaRoutes();
  let server;
  let base;

  before(async () => {
    server = http.createServer((req, res) => {
      if (!routes.handle(req, res)) {
        res.writeHead(HTTP_TEAPOT);
        res.end('fallback');
      }
    });
    await new Promise((resolve) => server.listen(0, LOCALHOST, resolve));
    base = `http://${LOCALHOST}:${server.address().port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('serves the recorder and MSE pages with neutral titles and their entry points', async () => {
    const recorder = await fetch(`${base}/recorder.html?x=1`);
    assert.equal(recorder.status, HTTP_OK);
    const recorderHtml = await recorder.text();
    assert.match(recorderHtml, /<title>Media Harvest Recorder Fixture<\/title>/);
    for (const entry of ['window.recordVideo', 'window.recordVideoMp4', 'window.recordAudio']) {
      assert.ok(recorderHtml.includes(entry), entry);
    }
    const mse = await fetch(`${base}/mse.html`);
    assert.equal(mse.status, HTTP_OK);
    const mseHtml = await mse.text();
    assert.match(mseHtml, /<title>Media Harvest MSE Fixture<\/title>/);
    assert.ok(mseHtml.includes('window.startMse = async (url, requestedMime)'));
    assert.ok(mseHtml.includes('const buildMseMimeCandidates = function buildMseMimeCandidates('));
    assert.ok(!/firefox/i.test(recorderHtml + mseHtml), 'fixture pages must stay browser-neutral');
  });

  it('stores an upload and serves it back with its type, length and CORS header', async () => {
    const body = Buffer.from([1, 2, 3, 4, 5]);
    const upload = await fetch(`${base}/upload/clip.mp4`, { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body });
    assert.equal(upload.status, HTTP_OK);
    assert.deepEqual(routes.get('clip.mp4'), { type: 'video/mp4', bytes: body });
    const res = await fetch(`${base}/recorded/clip.mp4`);
    assert.equal(res.status, HTTP_OK);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.equal(res.headers.get('content-length'), String(body.length));
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(body));
  });

  it('answers 404 for an unknown recording and refuses an oversized upload', async () => {
    const missing = await fetch(`${base}/recorded/none.webm`);
    assert.equal(missing.status, HTTP_NOT_FOUND);
    await missing.arrayBuffer();
    const big = await fetch(`${base}/upload/big.webm`, { method: 'POST', body: Buffer.alloc(UPLOAD_LIMIT_BYTES + 1) });
    assert.equal(big.status, HTTP_PAYLOAD_TOO_LARGE);
    await big.arrayBuffer();
    assert.equal(routes.get('big.webm'), undefined);
  });

  it('leaves other routes to the next handler', async () => {
    const res = await fetch(`${base}/page.html`);
    assert.equal(res.status, HTTP_TEAPOT);
    await res.arrayBuffer();
    const getUpload = await fetch(`${base}/upload/clip.mp4`);
    assert.equal(getUpload.status, HTTP_TEAPOT);
    await getUpload.arrayBuffer();
  });
});

describe('referer-scope helpers', () => {
  const PAGE_URL = 'http://127.0.0.1:4000/page.html';
  const FIRST_HOST = '127.0.0.1';
  const SECOND_HOST = '127.0.0.2';
  const SECOND_BASE = 'http://127.0.0.2:4001';

  it('builds the page URL the download is started from', () => {
    assert.equal(buildRefererPageUrl('http://127.0.0.1:4000'), PAGE_URL);
  });

  it('recognizes the paths under the gate and nothing else', () => {
    assert.equal(isRefererPath('/referer/master.m3u8'), true);
    assert.equal(isRefererPath('/referer/seg/0.m4s'), true);
    assert.equal(isRefererPath('/referer'), false);
    assert.equal(isRefererPath('/refererx/a'), false);
    assert.equal(isRefererPath('/vod/index.m3u8'), false);
    assert.equal(isRefererPath(''), false);
  });

  it('extracts the host name of a Host header and never maps one host to another', () => {
    assert.equal(extractHostname('127.0.0.2:8080'), SECOND_HOST);
    assert.equal(extractHostname('127.0.0.1:1'), FIRST_HOST);
    assert.equal(extractHostname('127.0.0.1'), FIRST_HOST);
    assert.equal(extractHostname('[::1]:80'), '::1');
    assert.equal(extractHostname(undefined), '');
    assert.equal(extractHostname(''), '');
  });

  it('accepts only a Referer that equals the expected page URL exactly', () => {
    assert.equal(isRefererAccepted(PAGE_URL, PAGE_URL), true);
    assert.equal(isRefererAccepted('', PAGE_URL), false);
    assert.equal(isRefererAccepted(undefined, PAGE_URL), false);
    assert.equal(isRefererAccepted('http://127.0.0.1:4000/', PAGE_URL), false);
    assert.equal(isRefererAccepted('http://127.0.0.1:4000', PAGE_URL), false);
    assert.equal(isRefererAccepted(`${PAGE_URL}?x=1`, PAGE_URL), false);
    assert.equal(isRefererAccepted('http://localhost:4000/page.html', PAGE_URL), false);
    assert.equal(isRefererAccepted('', ''), false);
    assert.equal(isRefererAccepted(PAGE_URL, ''), false);
  });

  it('filters the request log to the gated paths, in order', () => {
    const log = [
      { host: FIRST_HOST, path: '/page.html', referer: '' },
      { host: FIRST_HOST, path: '/referer/master.m3u8', referer: PAGE_URL },
      { host: SECOND_HOST, path: '/referer/init.mp4', referer: '' },
      { host: FIRST_HOST, path: '/vod/index.m3u8', referer: '' }
    ];
    assert.deepEqual(filterRefererLog(log).map((entry) => entry.path), ['/referer/master.m3u8', '/referer/init.mp4']);
    assert.deepEqual(filterRefererLog([]), []);
    assert.deepEqual(filterRefererLog(null), []);
  });

  it('counts the gated requests of one exact host', () => {
    const log = [
      { host: FIRST_HOST, path: '/referer/master.m3u8', referer: PAGE_URL },
      { host: SECOND_HOST, path: '/referer/init.mp4', referer: PAGE_URL },
      { host: SECOND_HOST, path: '/referer/seg/0.m4s', referer: PAGE_URL },
      { host: SECOND_HOST, path: '/other', referer: PAGE_URL }
    ];
    assert.equal(countRefererRequestsOnHost(log, SECOND_HOST), 2);
    assert.equal(countRefererRequestsOnHost(log, FIRST_HOST), 1);
    assert.equal(countRefererRequestsOnHost(log, 'localhost'), 0);
  });

  it('lists every gated request whose Referer differs', () => {
    const log = [
      { host: FIRST_HOST, path: '/referer/master.m3u8', referer: PAGE_URL },
      { host: SECOND_HOST, path: '/referer/init.mp4', referer: '' },
      { host: SECOND_HOST, path: '/referer/seg/0.m4s', referer: 'http://other.invalid/' },
      { host: FIRST_HOST, path: '/vod/index.m3u8', referer: '' }
    ];
    const violations = findRefererViolations(log, PAGE_URL);
    assert.deepEqual(violations.map((entry) => entry.path), ['/referer/init.mp4', '/referer/seg/0.m4s']);
    assert.deepEqual(findRefererViolations(log.slice(0, 1), PAGE_URL), []);
  });

  it('describes the received and expected Referer per host', () => {
    const log = [
      { host: FIRST_HOST, path: '/referer/master.m3u8', referer: PAGE_URL },
      { host: SECOND_HOST, path: '/referer/init.mp4', referer: '' },
      { host: SECOND_HOST, path: '/referer/seg/0.m4s', referer: '' }
    ];
    const text = describeRefererLog(log, PAGE_URL);
    assert.ok(text.includes(`expected Referer "${PAGE_URL}"`), text);
    assert.match(text, /127\.0\.0\.1: 1 request\(s\), 0 refused/);
    assert.match(text, /127\.0\.0\.2: 2 request\(s\), 2 refused/);
    assert.ok(text.includes('received (none) x2'), text);
    assert.ok(text.includes(`received "${PAGE_URL}" x1`), text);
    assert.match(describeRefererLog([], PAGE_URL), /no request reached the gated paths/);
  });

  it('renders a master playlist that names neither host nor scheme', () => {
    const text = renderRefererMaster();
    assert.ok(text.startsWith('#EXTM3U'));
    assert.match(text, /#EXT-X-STREAM-INF:/);
    assert.ok(text.includes('media.m3u8'));
    assert.ok(!text.includes('127.0.0.'), 'the second host must stay unknown in the master playlist');
    assert.ok(!/https?:/.test(text), 'the master playlist must use relative URIs only');
  });

  it('renders a media playlist whose init and segments are absolute URLs on the second host', () => {
    const text = renderRefererMedia(SECOND_BASE);
    assert.ok(text.includes('#EXT-X-PLAYLIST-TYPE:VOD'));
    assert.ok(text.trimEnd().endsWith('#EXT-X-ENDLIST'));
    assert.ok(text.includes(`#EXT-X-MAP:URI="${SECOND_BASE}/referer/init.mp4"`));
    const uris = text.split('\n').filter((line) => line && !line.startsWith('#'));
    assert.deepEqual(uris, [0, 1, 2, 3].map((i) => `${SECOND_BASE}/referer/seg/${i}.m4s`));
    assert.equal((text.match(/#EXTINF:1\.000,/g) || []).length, VOD_SEGMENTS);
  });
});

describe('createRefererRoutes', () => {
  const PAGE_URL = 'http://127.0.0.1:4000/page.html';
  const HTTP_FORBIDDEN = 403;
  const BIND_FAILURE_HOST = '203.0.113.1';
  const routes = createRefererRoutes();
  let server;
  let base;

  /**
   * Plain HTTP GET with arbitrary headers (fetch would refuse or rewrite a Referer header).
   * Each request opens its own connection: a reused keep-alive socket that the server closes
   * at the same moment surfaces as ECONNRESET on a loaded machine.
   * @param {string} url
   * @param {object} [headers]
   * @returns {Promise<{status: number, body: Buffer, type: string}>}
   */
  function get(url, headers = {}) {
    return new Promise((resolve, reject) => {
      const request = http.get(url, { headers, agent: false }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), type: String(res.headers['content-type'] || '') }));
      });
      request.on('error', reject);
    });
  }

  before(async () => {
    server = http.createServer((req, res) => {
      if (!routes.handle(req, res)) {
        res.writeHead(HTTP_TEAPOT);
        res.end('fallback');
      }
    });
    await new Promise((resolve) => server.listen(0, LOCALHOST, resolve));
    base = `http://${LOCALHOST}:${server.address().port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    routes.reset();
    routes.configure({ expectedReferer: PAGE_URL, secondBaseUrl: 'http://127.0.0.2:4001' });
  });

  it('answers 403 without a Referer and logs the request', async () => {
    const res = await get(`${base}/referer/master.m3u8`);
    assert.equal(res.status, HTTP_FORBIDDEN);
    assert.deepEqual(routes.log, [{ host: LOCALHOST, path: '/referer/master.m3u8', referer: '' }]);
  });

  it('answers 403 for a Referer that differs, even by a trailing slash, and logs what it received', async () => {
    const wrong = await get(`${base}/referer/media.m3u8`, { Referer: 'http://127.0.0.1:4000/' });
    assert.equal(wrong.status, HTTP_FORBIDDEN);
    const lookalike = await get(`${base}/referer/init.mp4`, { Referer: 'http://localhost:4000/page.html' });
    assert.equal(lookalike.status, HTTP_FORBIDDEN);
    assert.deepEqual(routes.log.map((entry) => entry.referer), ['http://127.0.0.1:4000/', 'http://localhost:4000/page.html']);
  });

  it('serves the playlists and fragments when the Referer is exactly the page URL', async () => {
    const headers = { Referer: PAGE_URL };
    const master = await get(`${base}/referer/master.m3u8`, headers);
    assert.equal(master.status, HTTP_OK);
    assert.equal(master.type, 'application/vnd.apple.mpegurl');
    assert.equal(master.body.toString('utf8'), renderRefererMaster());
    const media = await get(`${base}/referer/media.m3u8`, headers);
    assert.equal(media.status, HTTP_OK);
    assert.equal(media.body.toString('utf8'), renderRefererMedia('http://127.0.0.2:4001'));
    const init = await get(`${base}/referer/init.mp4`, headers);
    assert.ok(init.body.equals(Buffer.from(buildFmp4Init())));
    assert.equal(init.type, 'video/mp4');
    const chunks = [init.body];
    for (let i = 0; i < VOD_SEGMENTS; i += 1) {
      const seg = await get(`${base}/referer/seg/${i}.m4s`, headers);
      assert.equal(seg.status, HTTP_OK);
      chunks.push(seg.body);
    }
    assert.ok(Buffer.concat(chunks).equals(Buffer.from(expectedVodFile())));
    assert.equal((await get(`${base}/referer/seg/${VOD_SEGMENTS}.m4s`, headers)).status, HTTP_NOT_FOUND);
    assert.equal(findRefererViolations(routes.log, PAGE_URL).length, 0);
  });

  it('gates an unknown path under the prefix before answering 404', async () => {
    assert.equal((await get(`${base}/referer/unknown`)).status, HTTP_FORBIDDEN);
    assert.equal((await get(`${base}/referer/unknown`, { Referer: PAGE_URL })).status, HTTP_NOT_FOUND);
  });

  it('refuses everything while no expected Referer is configured', async () => {
    routes.configure({ expectedReferer: '', secondBaseUrl: '' });
    assert.equal((await get(`${base}/referer/master.m3u8`, { Referer: PAGE_URL })).status, HTTP_FORBIDDEN);
  });

  it('leaves other paths and non-GET methods to the next handler without logging them', async () => {
    assert.equal((await get(`${base}/vod/index.m3u8`)).status, HTTP_TEAPOT);
    const post = await new Promise((resolve, reject) => {
      const request = http.request(`${base}/referer/master.m3u8`, { method: 'POST', headers: { Referer: PAGE_URL } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      request.on('error', reject);
      request.end();
    });
    assert.equal(post, HTTP_TEAPOT);
    assert.deepEqual(routes.log, []);
  });

  it('empties the log in place on reset so a held reference stays valid', async () => {
    const held = routes.log;
    await get(`${base}/referer/master.m3u8`);
    assert.equal(held.length, 1);
    routes.reset();
    assert.equal(held.length, 0);
    assert.equal(routes.log, held);
  });

  it('reports a bind failure as a skip with the host in the reason, and listens when the host exists', async (t) => {
    const refused = await listenOnSecondHost(() => {}, BIND_FAILURE_HOST);
    assert.equal(typeof refused.skipped, 'string');
    assert.ok(refused.skipped.includes(BIND_FAILURE_HOST), refused.skipped);
    assert.equal(refused.server, undefined);

    const second = await listenOnSecondHost((req, res) => {
      if (!routes.handle(req, res)) {
        res.writeHead(HTTP_TEAPOT);
        res.end('fallback');
      }
    });
    if (second.skipped) {
      t.skip(`127.0.0.2 cannot be bound on this machine: ${second.skipped}`);
      return;
    }
    try {
      assert.ok(second.baseUrl.startsWith('http://127.0.0.2:'), second.baseUrl);
      assert.notEqual(second.baseUrl, base);
      assert.equal((await get(`${second.baseUrl}/referer/init.mp4`)).status, HTTP_FORBIDDEN);
      assert.equal((await get(`${second.baseUrl}/referer/init.mp4`, { Referer: PAGE_URL })).status, HTTP_OK);
      assert.deepEqual(routes.log.map((entry) => entry.host), ['127.0.0.2', '127.0.0.2']);
      assert.equal(countRefererRequestsOnHost(routes.log, '127.0.0.2'), 2);
      assert.equal(countRefererRequestsOnHost(routes.log, LOCALHOST), 0);
    } finally {
      second.server.closeAllConnections();
      await new Promise((resolve) => second.server.close(resolve));
    }
  });
});
