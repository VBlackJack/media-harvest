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
import { describeWebm } from '../scripts/e2e/containers.mjs';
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
    const at = zip.indexOf(data[0]);
    zip[at] ^= 0xff;
    assert.equal(readZipEntries(zip)[0].crcOk, false);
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
