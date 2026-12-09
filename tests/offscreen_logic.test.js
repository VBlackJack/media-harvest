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

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import { DEFAULT_FILENAMES, LIMITS, LIVE_RECORD_END_REASONS, MESSAGE_TYPES, QUALITY_PREFERENCES } from '../src/config/constants.js';
import { CANCEL_REASON } from '../src/shared/fetch_utils.js';
import { buildStickerPackMseSubId } from '../src/shared/sticker_pack_rules.js';
import { readZipEntries } from '../scripts/e2e/zip_reader.mjs';
import {
  buildIsoBox,
  countTracksInInit,
  hasAudioTrackInInit,
  mergeFmp4VideoAndAudioParts,
  parseIsoBoxes
} from '../src/shared/fmp4_muxer.js';
import {
  buildEbmlElement,
  countTracksInWebmInit,
  parseEbmlElements,
  readUintPayload
} from '../src/shared/webm_muxer.js';
import {
  AAC_SAMPLES_PER_FRAME,
  buildAdtsSegments,
  buildTsSegments,
  describeFmp4,
  loadMuxjs,
  TS_CLOCK_HZ,
  VIDEO_FPS
} from './live_media_fixtures.js';

v8.setFlagsFromString('--expose-gc');
const forceGc = vm.runInNewContext('gc');

const prevChrome = globalThis.chrome;
const prevFetch = globalThis.fetch;
const prevCreateObjectUrl = URL.createObjectURL;
const prevRevokeObjectUrl = URL.revokeObjectURL;

const messageHandlers = [];
const revokedUrls = [];
const createdBlobs = new Map();
let blobCounter = 0;

globalThis.chrome = {
  runtime: {
    sendMessage: async () => ({ ok: true }),
    onMessage: {
      addListener: (fn) => messageHandlers.push(fn)
    }
  }
};

URL.createObjectURL = (blob) => {
  blobCounter += 1;
  const url = `blob:test-offscreen/${blobCounter}`;
  createdBlobs.set(url, blob);
  return url;
};

URL.revokeObjectURL = (url) => {
  revokedUrls.push(url);
};

await import('../src/offscreen/offscreen_entry.js');
const offscreenModule = await import('../src/offscreen/offscreen.js');

function dispatchOffscreenMessage(msg) {
  return new Promise((resolve) => {
    let settled = false;
    const sendResponse = (resp) => {
      if (!settled) {
        settled = true;
        resolve(resp);
      }
    };
    for (const fn of messageHandlers) {
      const isAsync = fn(msg, {}, sendResponse);
      if (!isAsync && settled) {
        return;
      }
    }
  });
}

beforeEach(() => {
  revokedUrls.length = 0;
  createdBlobs.clear();
  globalThis.fetch = prevFetch;
});

after(() => {
  globalThis.chrome = prevChrome;
  globalThis.fetch = prevFetch;
  URL.createObjectURL = prevCreateObjectUrl;
  URL.revokeObjectURL = prevRevokeObjectUrl;
});

test('offscreen coalesces HTTP 200 byte-range fallback into a single fetch per URL and revokes blobs cleanly', async () => {
  const fullData = new Uint8Array(60);
  fullData.fill(0x11, 0, 20);
  fullData.fill(0x22, 20, 40);
  fullData.fill(0x33, 40, 60);

  let binaryFetches = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MAP:URI="combined.mp4",BYTERANGE="20@0"',
          '#EXTINF:2.0,',
          '#EXT-X-BYTERANGE:20@20',
          'combined.mp4',
          '#EXTINF:2.0,',
          '#EXT-X-BYTERANGE:20',
          'combined.mp4',
          '#EXT-X-ENDLIST'
        ].join('\n')
      };
    }
    binaryFetches += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(fullData.byteLength) },
      arrayBuffer: async () => fullData.slice().buffer
    };
  };

  const buildResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'offscreen-200-test',
    playlistUrl: 'https://cdn.example.com/hls/playlist.m3u8',
    originalUrl: 'https://cdn.example.com/hls/playlist.m3u8',
    concurrency: 4
  });

  assert.equal(buildResp.ok, true);
  assert.equal(binaryFetches, 1);
  assert.equal(buildResp.byteLength, 60);

  const revokeResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB,
    blobUrl: buildResp.blobUrl
  });
  assert.equal(revokeResp.ok, true);
  assert.deepEqual(revokedUrls, [buildResp.blobUrl]);
});

test('offscreen enforces MAX_HLS_BUFFER_BYTES via Content-Length rejection (STREAM_TOO_LARGE)', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'huge.ts', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(600 * 1024 * 1024) },
      arrayBuffer: async () => new ArrayBuffer(8)
    };
  };

  const resp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'offscreen-too-large',
    playlistUrl: 'https://cdn.example.com/hls/huge.m3u8',
    originalUrl: 'https://cdn.example.com/hls/huge.m3u8',
    concurrency: 1
  });

  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'STREAM_TOO_LARGE');
});

function makeFullBoxPayload(version, bodySize) {
  const buf = new Uint8Array(4 + bodySize);
  buf[0] = version;
  return buf;
}

function makeFmp4Init(trackId) {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x6d])]);
  const mvhdPayload = makeFullBoxPayload(0, 96);
  new DataView(mvhdPayload.buffer).setUint32(96, trackId + 1, false);
  const tkhdPayload = makeFullBoxPayload(0, 80);
  new DataView(tkhdPayload.buffer).setUint32(12, trackId, false);
  const trexPayload = makeFullBoxPayload(0, 20);
  new DataView(trexPayload.buffer).setUint32(4, trackId, false);
  const moov = buildIsoBox('moov', [
    buildIsoBox('mvhd', [mvhdPayload]),
    buildIsoBox('trak', [buildIsoBox('tkhd', [tkhdPayload])]),
    buildIsoBox('mvex', [buildIsoBox('trex', [trexPayload])])
  ]);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  return out;
}

function makeMediaChunk(trackId, markerByte) {
  const tfhdPayload = makeFullBoxPayload(0, 8);
  new DataView(tfhdPayload.buffer).setUint32(4, trackId, false);
  const moof = buildIsoBox('moof', [buildIsoBox('traf', [buildIsoBox('tfhd', [tfhdPayload])])]);
  const mdat = buildIsoBox('mdat', [new Uint8Array([markerByte, markerByte])]);
  const out = new Uint8Array(moof.byteLength + mdat.byteLength);
  out.set(moof, 0);
  out.set(mdat, moof.byteLength);
  return out;
}

test('offscreen muxes separate DASH fMP4 video and audio tracks and rejects dynamic manifests', async () => {
  const vInit = makeFmp4Init(1);
  const vSeg = makeMediaChunk(1, 0xaa);
  const aInit = makeFmp4Init(1);
  const aSeg = makeMediaChunk(1, 0xbb);

  const mpdXml = `
    <MPD type="static" mediaPresentationDuration="PT4S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <SegmentTemplate timescale="1" duration="4" initialization="v-init.mp4" media="v-$Number$.m4s" startNumber="1"/>
          <Representation id="v720" bandwidth="1500000" width="1280" height="720"/>
        </AdaptationSet>
        <AdaptationSet mimeType="audio/mp4" lang="en">
          <SegmentTemplate timescale="1" duration="4" initialization="a-en-init.mp4" media="a-en-$Number$.m4s" startNumber="1"/>
          <Representation id="a128_en" bandwidth="128000"/>
        </AdaptationSet>
        <AdaptationSet mimeType="audio/mp4" lang="fr">
          <SegmentTemplate timescale="1" duration="4" initialization="a-fr-init.mp4" media="a-fr-$Number$.m4s" startNumber="1"/>
          <Representation id="a128_fr" bandwidth="128000"/>
        </AdaptationSet>
      </Period>
    </MPD>`;

  const fetchedKeys = [];
  const fixtures = new Map([
    ['https://cdn.example.com/dash/v-init.mp4', vInit],
    ['https://cdn.example.com/dash/v-1.m4s', vSeg],
    ['https://cdn.example.com/dash/a-en-init.mp4', aInit],
    ['https://cdn.example.com/dash/a-en-1.m4s', aSeg],
    ['https://cdn.example.com/dash/a-fr-init.mp4', aInit],
    ['https://cdn.example.com/dash/a-fr-1.m4s', aSeg]
  ]);

  globalThis.fetch = async (url) => {
    const key = String(url);
    fetchedKeys.push(key);
    if (key.endsWith('vod.mpd')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => mpdXml };
    }
    if (key.endsWith('live.mpd')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => '<MPD type="dynamic"><Period/></MPD>'
      };
    }
    const bytes = fixtures.get(key);
    assert.ok(bytes, `Unexpected URL fetched: ${key}`);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      arrayBuffer: async () => bytes.slice().buffer
    };
  };

  const dashResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'dash-mux-test',
    playlistUrl: 'https://cdn.example.com/dash/vod.mpd#dash-video-v720',
    originalUrl: 'https://cdn.example.com/dash/vod.mpd',
    audioUrl: 'https://cdn.example.com/dash/vod.mpd#dash-audio-a128_fr',
    concurrency: 2
  });

  assert.equal(dashResp.ok, true);
  assert.equal(dashResp.outputExtension, 'mp4');
  assert.ok(fetchedKeys.includes('https://cdn.example.com/dash/a-fr-1.m4s'));
  assert.equal(fetchedKeys.includes('https://cdn.example.com/dash/a-en-1.m4s'), false);
  const blob = createdBlobs.get(dashResp.blobUrl);
  assert.ok(blob);
  const muxedBytes = await blob.arrayBuffer();
  assert.equal(countTracksInInit(muxedBytes), 2);

  const liveResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'dash-live-test',
    playlistUrl: 'https://cdn.example.com/dash/live.mpd',
    originalUrl: 'https://cdn.example.com/dash/live.mpd'
  });
  assert.equal(liveResp.ok, false);
  assert.equal(liveResp.error, 'LIVE_STREAM');
});

test('offscreen muxes MPEG-TS video with separate audio via muxjs and cancels active builds', async () => {
  const prevMux = globalThis.muxjs;
  const vInit = makeFmp4Init(1);
  const vChunk = makeMediaChunk(1, 0x11);
  const aInit = makeFmp4Init(1);
  const aChunk = makeMediaChunk(1, 0x22);

  class FakeTsTransmuxer {
    constructor() {
      this.handlers = {};
      this.pushed = [];
    }
    on(event, fn) {
      this.handlers[event] = fn;
    }
    push(chunk) {
      this.pushed.push(chunk[0]);
    }
    flush() {
      const isAudio = this.pushed[0] === 0xa1;
      this.handlers.data({
        initSegment: isAudio ? aInit : vInit,
        data: isAudio ? aChunk : vChunk
      });
    }
  }

  globalThis.muxjs = { Transmuxer: FakeTsTransmuxer };
  try {
    globalThis.fetch = async (url) => {
      const key = String(url);
      if (key.endsWith('master.m3u8')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => [
            '#EXTM3U',
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",URI="audio.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=1200000,AUDIO="aud"',
            'video.m3u8'
          ].join('\n')
        };
      }
      if (key.endsWith('video.m3u8')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'v1.ts', '#EXT-X-ENDLIST'].join('\n')
        };
      }
      if (key.endsWith('audio.m3u8')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'a1.ts', '#EXT-X-ENDLIST'].join('\n')
        };
      }
      const marker = key.endsWith('a1.ts') ? 0xa1 : 0x47;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([marker, 0, 0, 0]).buffer
      };
    };

    const tsResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'ts-audio-mux-test',
      playlistUrl: 'https://cdn.example.com/hls/master.m3u8',
      originalUrl: 'https://cdn.example.com/hls/master.m3u8',
      concurrency: 2
    });
    assert.equal(tsResp.ok, true);
    const tsBlob = createdBlobs.get(tsResp.blobUrl);
    assert.equal(countTracksInInit(await tsBlob.arrayBuffer()), 2);

    globalThis.fetch = (url, { signal }) => {
      if (String(url).endsWith('slow.m3u8')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'seg1.ts', '#EXT-X-ENDLIST'].join('\n')
        });
      }
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    };

    const pendingBuild = dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'cancel-active-build',
      playlistUrl: 'https://cdn.example.com/hls/slow.m3u8',
      originalUrl: 'https://cdn.example.com/hls/slow.m3u8'
    });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const cancelAck = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
      requestId: 'cancel-active-build'
    });
    assert.equal(cancelAck.ok, true);
    const cancelledBuild = await pendingBuild;
    assert.equal(cancelledBuild.ok, false);
    assert.equal(cancelledBuild.error, 'DOWNLOAD_CANCELLED');
  } finally {
    globalThis.muxjs = prevMux;
  }
});

test('offscreen rejects HLS live playlists and merges HLS WebVTT subtitle tracks', async () => {
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key.endsWith('live.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:EVENT', '#EXTINF:2.0,', 'seg1.ts'].join('\n')
      };
    }
    if (key.endsWith('sub_master.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => ['#EXTM3U', '#EXTINF:4.0,', 'sub1.vtt', '#EXTINF:4.0,', 'sub2.vtt', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    if (key.endsWith('sub1.vtt')) {
      const text = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello\n';
      const bytes = new TextEncoder().encode(text);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(bytes.byteLength) }),
        arrayBuffer: async () => bytes.buffer
      };
    }
    if (key.endsWith('sub2.vtt')) {
      const text = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n00:00:02.000 --> 00:00:04.000\nWorld\n';
      const bytes = new TextEncoder().encode(text);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(bytes.byteLength) }),
        arrayBuffer: async () => bytes.buffer
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => '1\n00:00:00,000 --> 00:00:01,500\nDirect SRT\n'
    };
  };

  const liveResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'hls-live-test',
    playlistUrl: 'https://cdn.example.com/hls/live.m3u8',
    originalUrl: 'https://cdn.example.com/hls/live.m3u8'
  });
  assert.equal(liveResp.ok, false);
  assert.equal(liveResp.error, 'LIVE_STREAM');

  const subResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB,
    requestId: 'hls-sub-test',
    subtitleUrl: 'https://cdn.example.com/hls/sub_master.m3u8'
  });
  assert.equal(subResp.ok, true);
  assert.equal(subResp.outputExtension, 'vtt');
  const mergedVttText = await createdBlobs.get(subResp.blobUrl).text();
  assert.equal(mergedVttText.match(/^WEBVTT/gm).length, 1);
  assert.ok(mergedVttText.includes('Hello'));
  assert.ok(mergedVttText.includes('World'));

  const directSrtResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB,
    requestId: 'direct-srt-test',
    subtitleUrl: 'https://cdn.example.com/subs/movie.srt'
  });
  assert.equal(directSrtResp.ok, true);
  assert.equal(directSrtResp.outputExtension, 'srt');
});

test('offscreen assembles chunked MSE WebM and muxes dual-track fMP4 streams', async () => {
  const toB64 = (bytes) => Buffer.from(bytes).toString('base64');

  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-webm-1',
    track: 'video',
    chunkBase64: toB64(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))
  });
  const webmResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'finalize',
    requestId: 'mse-webm-1',
    videoMime: 'video/webm; codecs="vp9"',
    audioMime: ''
  });
  assert.equal(webmResp.ok, true);
  assert.equal(webmResp.outputExtension, 'webm');
  assert.equal(webmResp.byteLength, 4);

  const vInit = makeFmp4Init(1);
  const vFrag = makeMediaChunk(1, 0x11);
  const aInit = makeFmp4Init(1);
  const aFrag = makeMediaChunk(1, 0x22);
  const videoTrack = new Uint8Array(vInit.byteLength + vFrag.byteLength);
  videoTrack.set(vInit, 0);
  videoTrack.set(vFrag, vInit.byteLength);
  const audioTrack = new Uint8Array(aInit.byteLength + aFrag.byteLength);
  audioTrack.set(aInit, 0);
  audioTrack.set(aFrag, aInit.byteLength);
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-mp4-2',
    track: 'video',
    chunkBase64: toB64(videoTrack)
  });
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-mp4-2',
    track: 'audio',
    chunkBase64: toB64(audioTrack)
  });
  const mp4Resp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'finalize',
    requestId: 'mse-mp4-2',
    videoMime: 'video/mp4; codecs="avc1.42E01E"',
    audioMime: 'audio/mp4; codecs="mp4a.40.2"'
  });
  assert.equal(mp4Resp.ok, true);
  assert.equal(mp4Resp.outputExtension, 'mp4');
  const muxedBuf = await createdBlobs.get(mp4Resp.blobUrl).arrayBuffer();
  assert.equal(countTracksInInit(muxedBuf), 2);
});

test('offscreen decrypts AES-128 HLS segments and extracts audio-only tracks', async () => {
  const rawKey = new Uint8Array(16).fill(0x3c);
  const seqIv = new Uint8Array(16);
  seqIv[15] = 10;
  const vInit = makeFmp4Init(1);
  const vPlain = makeMediaChunk(1, 0x44);
  const aInit = makeFmp4Init(1);
  const aPlain = makeMediaChunk(1, 0x55);

  const encKey = await globalThis.crypto.subtle.importKey(
    'raw',
    rawKey,
    { name: 'AES-CBC' },
    false,
    ['encrypt']
  );
  const vCipher = await globalThis.crypto.subtle.encrypt({ name: 'AES-CBC', iv: seqIv }, encKey, vPlain);

  let keyFetchCount = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('master.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",LANGUAGE="en",URI="audio.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,AUDIO="aud"',
          'video.m3u8'
        ].join('\n')
      };
    }
    if (target.endsWith('video.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MEDIA-SEQUENCE:10',
          '#EXT-X-MAP:URI="v_init.mp4"',
          '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/hls/key.bin"',
          '#EXTINF:2.0,',
          'v_seg1.m4s',
          '#EXT-X-ENDLIST'
        ].join('\n')
      };
    }
    if (target.endsWith('audio.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MAP:URI="a_init.mp4"',
          '#EXTINF:2.0,',
          'a_seg1.m4s',
          '#EXT-X-ENDLIST'
        ].join('\n')
      };
    }
    if (target.endsWith('key.bin')) {
      keyFetchCount += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => String(rawKey.byteLength) },
        arrayBuffer: async () => rawKey.slice().buffer
      };
    }
    if (target.endsWith('v_init.mp4')) {
      return { ok: true, status: 200, headers: { get: () => String(vInit.byteLength) }, arrayBuffer: async () => vInit.slice().buffer };
    }
    if (target.endsWith('v_seg1.m4s')) {
      return { ok: true, status: 200, headers: { get: () => String(vCipher.byteLength) }, arrayBuffer: async () => vCipher.slice(0) };
    }
    if (target.endsWith('a_init.mp4')) {
      return { ok: true, status: 200, headers: { get: () => String(aInit.byteLength) }, arrayBuffer: async () => aInit.slice().buffer };
    }
    return { ok: true, status: 200, headers: { get: () => String(aPlain.byteLength) }, arrayBuffer: async () => aPlain.slice().buffer };
  };

  const decryptedResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'hls-aes128-test',
    playlistUrl: 'https://cdn.example.com/hls/master.m3u8',
    originalUrl: 'https://cdn.example.com/hls/master.m3u8',
    concurrency: 2
  });
  assert.equal(decryptedResp.ok, true);
  assert.equal(keyFetchCount, 1);
  assert.equal(decryptedResp.outputExtension, 'mp4');
  const muxedAesBuf = await createdBlobs.get(decryptedResp.blobUrl).arrayBuffer();
  assert.equal(countTracksInInit(muxedAesBuf), 2);

  const audioOnlyResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'hls-audio-only-test',
    playlistUrl: 'https://cdn.example.com/hls/master.m3u8',
    originalUrl: 'https://cdn.example.com/hls/master.m3u8',
    audioOnly: true,
    concurrency: 2
  });
  assert.equal(audioOnlyResp.ok, true);
  assert.equal(audioOnlyResp.outputExtension, 'm4a');
  assert.equal(audioOnlyResp.byteLength, aInit.byteLength + aPlain.byteLength);
});

test('offscreen converts HTTP images to JPG and upscales SVGs to PNG via canvas', async () => {
  const prevImage = globalThis.Image;
  const prevDocument = globalThis.document;

  const drawCalls = [];
  const fillCalls = [];
  let loadedNaturalW = 320;
  let loadedNaturalH = 180;

  class FakeImage {
    set src(_val) {
      this.naturalWidth = loadedNaturalW;
      this.naturalHeight = loadedNaturalH;
      queueMicrotask(() => {
        if (typeof this.onload === 'function') {
          this.onload();
        }
      });
    }
  }

  globalThis.Image = FakeImage;
  globalThis.document = {
    createElement: (tag) => {
      if (tag !== 'canvas') {
        return {};
      }
      const ctx = {
        fillStyle: '',
        fillRect: (x, y, w, h) => fillCalls.push({ x, y, w, h, fillStyle: ctx.fillStyle }),
        drawImage: (_img, x, y, w, h) => drawCalls.push({ x, y, w, h })
      };
      return {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toBlob: (cb, mime, quality) => {
          cb(new Blob([new Uint8Array([1, 2, 3, 4])], { type: mime }));
        }
      };
    }
  };

  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.webp')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => '4' },
        arrayBuffer: async () => new Uint8Array([82, 73, 70, 70]).buffer
      };
    }
    throw new Error('Unexpected fetch URL');
  };

  try {
    const jpgResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_IMAGE,
      requestId: 'conv-jpg-1',
      targetUrl: 'https://cdn.example.com/photo.webp',
      targetFormat: 'jpg'
    });
    assert.equal(jpgResp.ok, true);
    assert.equal(jpgResp.outputExtension, 'jpg');
    assert.equal(jpgResp.byteLength, 4);
    assert.equal(fillCalls.length, 1);
    assert.equal(fillCalls[0].fillStyle, '#ffffff');
    assert.deepEqual(drawCalls[0], { x: 0, y: 0, w: 320, h: 180 });

    loadedNaturalW = 24;
    loadedNaturalH = 24;
    const svgPngResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_IMAGE,
      requestId: 'conv-svg-png-1',
      targetUrl: 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%3E%3Ccircle%20r%3D%2210%22%2F%3E%3C%2Fsvg%3E',
      targetFormat: 'png',
      width: 24,
      height: 24
    });
    assert.equal(svgPngResp.ok, true);
    assert.equal(svgPngResp.outputExtension, 'png');
    assert.deepEqual(drawCalls[1], { x: 0, y: 0, w: 512, h: 512 });

    // Downscaling oversized raster image respects maxImageResizePx aspect ratio
    loadedNaturalW = 4000;
    loadedNaturalH = 2000;
    const resizedResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_IMAGE,
      requestId: 'conv-resize-1',
      targetUrl: 'https://cdn.example.com/photo.webp',
      targetFormat: 'png',
      maxImageResizePx: 512
    });
    assert.equal(resizedResp.ok, true);
    assert.deepEqual(drawCalls[2], { x: 0, y: 0, w: 512, h: 256 });
  } finally {
    globalThis.Image = prevImage;
    globalThis.document = prevDocument;
  }
});

test('offscreen records live HLS sliding windows without duplicates and finalizes on stop', async () => {
  const vInit = makeFmp4Init(1);
  const seg1 = makeMediaChunk(1, 0x11);
  const seg2 = makeMediaChunk(1, 0x22);
  const seg3 = makeMediaChunk(1, 0x33);

  let playlistPolls = 0;
  let seg2Fetches = 0;
  const progressEvents = [];
  const prevSendMessage = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    progressEvents.push(msg);
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && msg.isLiveRecord && msg.done >= 3 && msg.total === 0) {
      queueMicrotask(() => {
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
          requestId: 'live-rec-1'
        });
      });
    }
    return { ok: true };
  };

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('live.m3u8')) {
      playlistPolls += 1;
      const body = playlistPolls === 1
        ? [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-MEDIA-SEQUENCE:10',
            '#EXT-X-MAP:URI="live_init.mp4"',
            '#EXTINF:2.0,',
            'live_seg1.m4s',
            '#EXTINF:2.0,',
            'live_seg2.m4s'
          ].join('\n')
        : [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-MEDIA-SEQUENCE:11',
            '#EXT-X-MAP:URI="live_init.mp4"',
            '#EXTINF:2.0,',
            'live_seg2.m4s',
            '#EXTINF:2.0,',
            'live_seg3.m4s'
          ].join('\n');
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => body
      };
    }
    if (target.endsWith('live_init.mp4')) {
      return { ok: true, status: 200, headers: { get: () => String(vInit.byteLength) }, arrayBuffer: async () => vInit.slice().buffer };
    }
    if (target.endsWith('live_seg1.m4s')) {
      return { ok: true, status: 200, headers: { get: () => String(seg1.byteLength) }, arrayBuffer: async () => seg1.slice().buffer };
    }
    if (target.endsWith('live_seg2.m4s')) {
      seg2Fetches += 1;
      return { ok: true, status: 200, headers: { get: () => String(seg2.byteLength) }, arrayBuffer: async () => seg2.slice().buffer };
    }
    return { ok: true, status: 200, headers: { get: () => String(seg3.byteLength) }, arrayBuffer: async () => seg3.slice().buffer };
  };

  try {
    const liveResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE,
      requestId: 'live-rec-1',
      playlistUrl: 'https://cdn.example.com/live/live.m3u8',
      originalUrl: 'https://cdn.example.com/live/live.m3u8',
      pollIntervalMs: 10
    });
    assert.equal(liveResp.ok, true);
    assert.equal(liveResp.outputExtension, 'mp4');
    assert.equal(playlistPolls, 2);
    assert.equal(seg2Fetches, 1);
    assert.equal(
      liveResp.byteLength,
      vInit.byteLength + seg1.byteLength + seg2.byteLength + seg3.byteLength
    );
    assert.ok(progressEvents.some((e) => e.isLiveRecord && e.done === 3));
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSendMessage;
  }
});

test('offscreen records dynamic live DASH manifests cleanly and respects custom SVG rasterSizePx', async () => {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x35])]);
  const moov = buildIsoBox('moov', [new Uint8Array(12)]);
  const vInit = new Uint8Array(ftyp.byteLength + moov.byteLength);
  vInit.set(ftyp, 0);
  vInit.set(moov, ftyp.byteLength);
  const seg1 = buildIsoBox('mdat', [new Uint8Array([1, 2, 3])]);
  const seg2 = buildIsoBox('mdat', [new Uint8Array([4, 5, 6])]);

  let dashPolls = 0;
  let seg1Fetches = 0;
  const prevSendMessage = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && msg.done >= 1) {
      queueMicrotask(() => {
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
          requestId: 'live-dash-1'
        });
      });
    }
  };

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('live.mpd')) {
      dashPolls += 1;
      const body = dashPolls === 1
        ? `
          <MPD type="dynamic">
            <Period>
              <AdaptationSet mimeType="video/mp4">
                <Representation id="v720" bandwidth="1500000" width="1280" height="720">
                  <SegmentList>
                    <Initialization sourceURL="init.mp4"/>
                    <SegmentURL media="dash_1.m4s"/>
                  </SegmentList>
                </Representation>
              </AdaptationSet>
            </Period>
          </MPD>`
        : `
          <MPD type="dynamic">
            <Period>
              <AdaptationSet mimeType="video/mp4">
                <Representation id="v720" bandwidth="1500000" width="1280" height="720">
                  <SegmentList>
                    <Initialization sourceURL="init.mp4"/>
                    <SegmentURL media="dash_1.m4s"/>
                    <SegmentURL media="dash_2.m4s"/>
                  </SegmentList>
                </Representation>
              </AdaptationSet>
            </Period>
          </MPD>`;
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => body };
    }
    if (target.endsWith('init.mp4')) {
      return { ok: true, status: 200, headers: { get: () => String(vInit.byteLength) }, arrayBuffer: async () => vInit.slice().buffer };
    }
    if (target.endsWith('dash_1.m4s')) {
      seg1Fetches += 1;
      return { ok: true, status: 200, headers: { get: () => String(seg1.byteLength) }, arrayBuffer: async () => seg1.slice().buffer };
    }
    return { ok: true, status: 200, headers: { get: () => String(seg2.byteLength) }, arrayBuffer: async () => seg2.slice().buffer };
  };

  try {
    const dashLiveResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE,
      requestId: 'live-dash-1',
      playlistUrl: 'https://cdn.example.com/dash/live.mpd',
      originalUrl: 'https://cdn.example.com/dash/live.mpd',
      pollIntervalMs: 10
    });
    assert.equal(dashLiveResp.ok, true);
    assert.equal(dashLiveResp.outputExtension, 'mp4');
    assert.ok(seg1Fetches === 1);
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSendMessage;
  }

  // Test OFFSCREEN_BUILD_ZIP_BLOB with mixed HTTP image and converted SVG at custom rasterSizePx
  const prevImage = globalThis.Image;
  const prevDocument = globalThis.document;
  const drawWidths = [];
  class FakeZipImage {
    set src(_v) {
      this.naturalWidth = 24;
      this.naturalHeight = 24;
      queueMicrotask(() => {
        if (typeof this.onload === 'function') this.onload();
      });
    }
  }
  globalThis.Image = FakeZipImage;
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        fillStyle: '',
        fillRect: () => {},
        drawImage: (_i, _x, _y, w) => drawWidths.push(w)
      }),
      toBlob: (cb, mime) => cb(new Blob([new Uint8Array([9, 8, 7])], { type: mime }))
    })
  };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => '4' },
    arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
  });

  try {
    const zipResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_ZIP_BLOB,
      requestId: 'zip-build-1',
      items: [
        { url: 'https://cdn.example.com/photo.jpg', filename: 'photo.jpg', ext: 'jpg' },
        {
          url: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E',
          filename: 'logo.svg',
          ext: 'svg',
          convertTo: 'png',
          rasterSizePx: 1024
        }
      ]
    });
    assert.equal(zipResp.ok, true);
    assert.equal(zipResp.outputExtension, 'zip');
    assert.equal(zipResp.entryCount, 2);
    assert.equal(drawWidths[0], 1024);
  } finally {
    globalThis.Image = prevImage;
    globalThis.document = prevDocument;
  }
});

test('offscreen extracts autonomous .m4a audio from muxed fMP4 HLS & MSE and captures tab MediaRecorder streams', async () => {
  const makeFullBox = (ver, size) => {
    const b = new Uint8Array(4 + size);
    b[0] = ver;
    return b;
  };
  const makeMvhd = (nextTrackId) => {
    const p = makeFullBox(0, 96);
    new DataView(p.buffer).setUint32(96, nextTrackId, false);
    return buildIsoBox('mvhd', [p]);
  };
  const makeTrak = (trackId, handler) => {
    const tkhd = makeFullBox(0, 80);
    new DataView(tkhd.buffer).setUint32(12, trackId, false);
    const hdlr = makeFullBox(0, 20);
    for (let i = 0; i < 4; i += 1) {
      hdlr[8 + i] = handler.charCodeAt(i);
    }
    return buildIsoBox('trak', [buildIsoBox('tkhd', [tkhd]), buildIsoBox('mdia', [buildIsoBox('hdlr', [hdlr])])]);
  };
  const makeTrex = (trackId) => {
    const p = makeFullBox(0, 20);
    new DataView(p.buffer).setUint32(4, trackId, false);
    return buildIsoBox('trex', [p]);
  };
  const makeMuxedInit = () => {
    const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x6d])]);
    const moov = buildIsoBox('moov', [
      makeMvhd(3),
      makeTrak(1, 'vide'),
      makeTrak(2, 'soun'),
      buildIsoBox('mvex', [makeTrex(1), makeTrex(2)])
    ]);
    const out = new Uint8Array(ftyp.byteLength + moov.byteLength);
    out.set(ftyp, 0);
    out.set(moov, ftyp.byteLength);
    return out;
  };
  const makeFrag = (trackId, byteVal) => {
    const tfhd = makeFullBox(0, 8);
    new DataView(tfhd.buffer).setUint32(4, trackId, false);
    const moof = buildIsoBox('moof', [buildIsoBox('traf', [buildIsoBox('tfhd', [tfhd])])]);
    const mdat = buildIsoBox('mdat', [new Uint8Array([byteVal, byteVal])]);
    const out = new Uint8Array(moof.byteLength + mdat.byteLength);
    out.set(moof, 0);
    out.set(mdat, moof.byteLength);
    return out;
  };

  const muxedInit = makeMuxedInit();
  const vidFrag = makeFrag(1, 0xaa);
  const audFrag = makeFrag(2, 0xbb);

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('muxed.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.0,\nseg0.m4s\n#EXT-X-ENDLIST'
      };
    }
    if (target.endsWith('init.mp4')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => String(muxedInit.byteLength) },
        arrayBuffer: async () => muxedInit.slice().buffer
      };
    }
    const mergedSeg = new Uint8Array(vidFrag.byteLength + audFrag.byteLength);
    mergedSeg.set(vidFrag, 0);
    mergedSeg.set(audFrag, vidFrag.byteLength);
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(mergedSeg.byteLength) },
      arrayBuffer: async () => mergedSeg.buffer
    };
  };

  const hlsAudioResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'mux-audio-1',
    playlistUrl: 'https://cdn.example.com/muxed.m3u8',
    originalUrl: 'https://cdn.example.com/muxed.m3u8',
    audioOnly: true
  });
  assert.equal(hlsAudioResp.ok, true);
  assert.equal(hlsAudioResp.outputExtension, 'm4a');
  const hlsAudioBytes = new Uint8Array(await createdBlobs.get(hlsAudioResp.blobUrl).arrayBuffer());
  assert.equal(countTracksInInit(hlsAudioBytes), 1);

  const mseCombined = new Uint8Array(muxedInit.byteLength + vidFrag.byteLength + audFrag.byteLength);
  mseCombined.set(muxedInit, 0);
  mseCombined.set(vidFrag, muxedInit.byteLength);
  mseCombined.set(audFrag, muxedInit.byteLength + vidFrag.byteLength);
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-audio-1',
    track: 'video',
    chunkBase64: Buffer.from(mseCombined).toString('base64')
  });
  const mseAudioResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'finalize',
    requestId: 'mse-audio-1',
    videoMime: 'video/mp4; codecs="avc1.42E01E"',
    audioMime: '',
    audioOnly: true
  });
  assert.equal(mseAudioResp.ok, true);
  assert.equal(mseAudioResp.outputExtension, 'm4a');

  // Test OFFSCREEN_START_TAB_CAPTURE + OFFSCREEN_STOP_TAB_CAPTURE
  const prevMediaDevicesDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');
  const prevMediaRecorder = globalThis.MediaRecorder;
  const prevAudioCtx = globalThis.AudioContext;
  const prevSendMessage = globalThis.chrome.runtime.sendMessage;

  let stoppedTracks = 0;
  let audioCtxClosed = false;
  const capProgress = [];

  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => ({
        getAudioTracks: () => [{ kind: 'audio' }],
        getTracks: () => [{ stop: () => { stoppedTracks += 1; } }]
      })
    }
  });
  globalThis.AudioContext = class FakeAudioContext {
    constructor() {
      this.destination = {};
    }
    createMediaStreamSource() {
      return { connect: () => {} };
    }
    async close() {
      audioCtxClosed = true;
    }
  };
  let recorderVideoBits = 0;
  globalThis.MediaRecorder = class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return mime === 'video/webm;codecs=vp9,opus';
    }
    constructor(_stream, opts) {
      recorderVideoBits = opts && opts.videoBitsPerSecond ? opts.videoBitsPerSecond : 0;
      this.mimeType = opts && opts.mimeType ? opts.mimeType : 'video/webm';
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onstop = null;
    }
    start() {
      this.state = 'recording';
      queueMicrotask(() => {
        if (this.ondataavailable) {
          this.ondataavailable({ data: new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'video/webm' }) });
        }
      });
    }
    stop() {
      this.state = 'inactive';
      if (this.onstop) {
        this.onstop();
      }
    }
  };
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    capProgress.push(msg);
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && msg.isTabCapture && msg.bytes > 0) {
      queueMicrotask(() => {
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_TAB_CAPTURE,
          requestId: 'tab-cap-1'
        });
      });
    }
    return { ok: true };
  };

  try {
    const capResp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_START_TAB_CAPTURE,
      requestId: 'tab-cap-1',
      streamId: 'tab_stream_abc',
      originalUrl: 'https://example.com/live',
      tabCaptureBitrateMbps: 12
    });
    assert.equal(capResp.ok, true);
    assert.equal(capResp.outputExtension, 'webm');
    assert.equal(capResp.byteLength, 5);
    assert.equal(recorderVideoBits, 12000000);
    assert.equal(stoppedTracks, 1);
    assert.equal(audioCtxClosed, true);
    assert.ok(capProgress.some((m) => m.isTabCapture && m.bytes === 5));
  } finally {
    if (prevMediaDevicesDesc) {
      Object.defineProperty(globalThis.navigator, 'mediaDevices', prevMediaDevicesDesc);
    } else {
      delete globalThis.navigator.mediaDevices;
    }
    globalThis.MediaRecorder = prevMediaRecorder;
    globalThis.AudioContext = prevAudioCtx;
    globalThis.chrome.runtime.sendMessage = prevSendMessage;
  }
});

test('offscreen handles OFFSCREEN_EXTRACT_SVG_SYMBOL and OFFSCREEN_DECODE_WAV natively', async () => {
  const prevFetch = globalThis.fetch;
  const prevAudioCtx = globalThis.AudioContext;
  let closedWavCtx = false;

  const spriteXml = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="star" viewBox="0 0 24 24"><!-- c --><path d="M1 1"/></symbol></svg>';
  globalThis.fetch = async (url) => {
    if (String(url).includes('sprite.svg')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => spriteXml
      };
    }
    if (String(url).includes('clip.mp4')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => new Uint8Array([0, 1, 2, 3]).buffer
      };
    }
    return { ok: false, status: 404, headers: { get: () => null } };
  };
  globalThis.AudioContext = class FakeDecodeAudioContext {
    async decodeAudioData() {
      return {
        numberOfChannels: 1,
        length: 4,
        sampleRate: 44100,
        getChannelData: () => new Float32Array([0, 0.25, -0.25, 0])
      };
    }
    async close() {
      closedWavCtx = true;
    }
  };

  try {
    const svgRes = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_EXTRACT_SVG_SYMBOL,
      requestId: 'svg-sym-1',
      targetUrl: 'https://cdn.example.com/sprite.svg#star',
      symbolId: 'star'
    });
    assert.equal(svgRes.ok, true);
    assert.equal(svgRes.outputExtension, 'svg');
    const extractedBlob = createdBlobs.get(svgRes.blobUrl);
    const extractedXml = await extractedBlob.text();
    assert.equal(extractedXml, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M1 1"/></svg>');

    const wavRes = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_DECODE_WAV,
      requestId: 'wav-1',
      targetUrl: 'https://cdn.example.com/clip.mp4'
    });
    assert.equal(wavRes.ok, true);
    assert.equal(wavRes.outputExtension, 'wav');
    assert.equal(wavRes.byteLength, 44 + 4 * 2);
    assert.equal(closedWavCtx, true);

    // WebCodecs AudioEncoder -> Ogg/Opus export when audioExportFormat is 'opus'
    const prevAudioEncoder = globalThis.AudioEncoder;
    const prevAudioData = globalThis.AudioData;
    const prevOfflineAudioContext = globalThis.OfflineAudioContext;
    globalThis.OfflineAudioContext = class FakeOfflineAudioContext {
      constructor(ch, len, sr) {
        this.channels = ch;
        this.len = len;
        this.sr = sr;
        this.destination = {};
      }
      createBufferSource() {
        return { buffer: null, connect: () => {}, start: () => {} };
      }
      async startRendering() {
        return {
          numberOfChannels: this.channels,
          length: 4,
          sampleRate: this.sr,
          getChannelData: () => new Float32Array([0, 0.25, -0.25, 0])
        };
      }
    };
    globalThis.AudioData = class FakeAudioData {
      constructor(init) {
        this.init = init;
      }
      close() {}
    };
    globalThis.AudioEncoder = class FakeAudioEncoder {
      constructor({ output }) {
        this._output = output;
      }
      configure() {}
      encode() {
        this._output({
          byteLength: 16,
          duration: 20000,
          copyTo: (dest) => new Uint8Array(dest.buffer, dest.byteOffset, 16).fill(0x42)
        });
      }
      async flush() {}
      close() {}
    };
    try {
      const opusRes = await dispatchOffscreenMessage({
        target: 'offscreen',
        type: MESSAGE_TYPES.OFFSCREEN_DECODE_WAV,
        requestId: 'opus-1',
        targetUrl: 'https://cdn.example.com/clip.mp4',
        audioFormat: 'opus'
      });
      assert.equal(opusRes.ok, true);
      assert.equal(opusRes.outputExtension, 'opus');
      const opusBlob = createdBlobs.get(opusRes.blobUrl);
      const opusBytes = new Uint8Array(await opusBlob.arrayBuffer());
      assert.equal(String.fromCharCode(...opusBytes.slice(0, 4)), 'OggS');
    } finally {
      globalThis.AudioEncoder = prevAudioEncoder;
      globalThis.AudioData = prevAudioData;
      globalThis.OfflineAudioContext = prevOfflineAudioContext;
    }
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.AudioContext = prevAudioCtx;
  }
});

function toExactArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function buildTestWebm(trackType, clusterTimestamp, payloadByte) {
  const ebml = buildEbmlElement(0x1a45dfa3, [buildEbmlElement(0x4286, [new Uint8Array([1])])]);
  const info = buildEbmlElement(0x1549a966, [buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])])]);
  const tracks = buildEbmlElement(0x1654ae6b, [
    buildEbmlElement(0xae, [
      buildEbmlElement(0xd7, [new Uint8Array([1])]),
      buildEbmlElement(0x83, [new Uint8Array([trackType])])
    ])
  ]);
  const cluster = buildEbmlElement(0x1f43b675, [
    buildEbmlElement(0xe7, [new Uint8Array([clusterTimestamp & 0xff])]),
    buildEbmlElement(0xa3, [new Uint8Array([0x81, 0x00, 0x00, 0x80, payloadByte])])
  ]);
  const seg = buildEbmlElement(0x18538067, [info, tracks, cluster]);
  return new Uint8Array(Buffer.concat([ebml, seg]));
}

function buildTestAdtsSegment(fill = 0x55) {
  const frameLen = 19;
  const adts = new Uint8Array(frameLen);
  adts[0] = 0xff;
  adts[1] = 0xf1;
  adts[2] = (1 << 6) | (3 << 2);
  adts[3] = (2 << 6);
  adts[4] = (frameLen >> 3) & 0xff;
  adts[5] = ((frameLen & 0x07) << 5) | 0x1f;
  adts[6] = 0xfc;
  adts.fill(fill, 7);
  return adts;
}

test('offscreen muxes dual-track WebM MSE streams, DASH WebM audio, HLS fMP4+ADTS AAC, and progressiveMux pairs', async () => {
  const toB64 = (bytes) => Buffer.from(bytes).toString('base64');

  // 1. MSE dual-track WebM (video/webm + audio/webm)
  const webmVideo = buildTestWebm(1, 0, 0xaa);
  const webmAudio = buildTestWebm(2, 10, 0xbb);
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-dual-webm',
    track: 'video',
    chunkBase64: toB64(webmVideo)
  });
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-dual-webm',
    track: 'audio',
    chunkBase64: toB64(webmAudio)
  });
  const mseWebmResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'finalize',
    requestId: 'mse-dual-webm',
    videoMime: 'video/webm; codecs="vp9"',
    audioMime: 'audio/webm; codecs="opus"'
  });
  assert.equal(mseWebmResp.ok, true);
  assert.equal(mseWebmResp.outputExtension, 'webm');
  const mergedWebmBytes = new Uint8Array(await createdBlobs.get(mseWebmResp.blobUrl).arrayBuffer());
  assert.equal(countTracksInWebmInit(mergedWebmBytes), 2);

  // 2. DASH WebM + HLS fMP4 with separate ADTS .aac audio (without AUDIO= attr) + progressiveMux
  const vInit = makeFmp4Init(1);
  const vFrag = makeMediaChunk(1, 0x33);
  const aInit = makeFmp4Init(1);
  const aFrag = makeMediaChunk(1, 0x44);
  const progVideo = Buffer.concat([vInit, vFrag]);
  const progAudio = Buffer.concat([aInit, aFrag]);
  const adtsSeg = buildTestAdtsSegment(0x77);
  const dashMpd = [
    '<?xml version="1.0"?>',
    '<MPD type="static" mediaPresentationDuration="PT4S">',
    '<Period>',
    '<AdaptationSet contentType="video" mimeType="video/webm" width="1280" height="720">',
    '<Representation id="vp9" bandwidth="1500000"><BaseURL>vp9_only.webm</BaseURL></Representation>',
    '</AdaptationSet>',
    '<AdaptationSet contentType="audio" mimeType="audio/webm" lang="en">',
    '<Representation id="opus" bandwidth="128000"><BaseURL>opus_only.webm</BaseURL></Representation>',
    '</AdaptationSet>',
    '</Period>',
    '</MPD>'
  ].join('');

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('dash_webm.mpd')) {
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => dashMpd };
    }
    if (target.endsWith('vp9_only.webm')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => toExactArrayBuffer(webmVideo) };
    }
    if (target.endsWith('opus_only.webm')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => toExactArrayBuffer(webmAudio) };
    }
    if (target.endsWith('hls_adts_master.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="Main",DEFAULT=YES,URI="aac_audio.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720',
          'fmp4_video.m3u8'
        ].join('\n')
      };
    }
    if (target.endsWith('fmp4_video.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => ['#EXTM3U', '#EXT-X-MAP:URI="v_init.mp4"', '#EXTINF:2.0,', 'v1.m4s', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    if (target.endsWith('aac_audio.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'a1.aac', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    if (target.endsWith('v_init.mp4')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => vInit.buffer };
    }
    if (target.endsWith('v1.m4s')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => vFrag.buffer };
    }
    if (target.endsWith('a1.aac')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => adtsSeg.buffer };
    }
    if (target.endsWith('DASH_720.mp4')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => toExactArrayBuffer(progVideo) };
    }
    if (target.endsWith('DASH_AUDIO_128.mp4')) {
      return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => toExactArrayBuffer(progAudio) };
    }
    throw new Error(`Unexpected fetch ${target}`);
  };

  const dashWebmResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'dash-webm-1',
    originalUrl: 'https://cdn.example.com/dash_webm.mpd',
    playlistUrl: 'https://cdn.example.com/dash_webm.mpd'
  });
  assert.equal(dashWebmResp.ok, true);
  assert.equal(dashWebmResp.outputExtension, 'webm');
  assert.equal(countTracksInWebmInit(await createdBlobs.get(dashWebmResp.blobUrl).arrayBuffer()), 2);

  const hlsAdtsResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'hls-adts-1',
    originalUrl: 'https://cdn.example.com/hls_adts_master.m3u8',
    playlistUrl: 'https://cdn.example.com/hls_adts_master.m3u8'
  });
  assert.equal(hlsAdtsResp.ok, true);
  assert.equal(hlsAdtsResp.outputExtension, 'mp4');
  const hlsAdtsBuf = await createdBlobs.get(hlsAdtsResp.blobUrl).arrayBuffer();
  assert.equal(countTracksInInit(hlsAdtsBuf), 2);
  assert.equal(hasAudioTrackInInit(hlsAdtsBuf), true);

  const progMuxResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'prog-mux-1',
    originalUrl: 'https://v.redd.it/clip1/DASH_720.mp4',
    playlistUrl: 'https://v.redd.it/clip1/DASH_720.mp4',
    audioUrl: 'https://v.redd.it/clip1/DASH_AUDIO_128.mp4',
    progressiveMux: true
  });
  assert.equal(progMuxResp.ok, true);
  assert.equal(progMuxResp.outputExtension, 'mp4');
  assert.equal(countTracksInInit(await createdBlobs.get(progMuxResp.blobUrl).arrayBuffer()), 2);

  // Sibling non-master video sub-playlist + explicit audioUrl sub-playlist (e.g. X avc1 + mp4a without master)
  const siblingSubResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'hls-sibling-sub-1',
    originalUrl: 'https://cdn.example.com/fmp4_video.m3u8',
    playlistUrl: 'https://cdn.example.com/fmp4_video.m3u8',
    audioUrl: 'https://cdn.example.com/aac_audio.m3u8'
  });
  assert.equal(siblingSubResp.ok, true);
  assert.equal(siblingSubResp.outputExtension, 'mp4');
  const siblingSubBuf = await createdBlobs.get(siblingSubResp.blobUrl).arrayBuffer();
  assert.equal(countTracksInInit(siblingSubBuf), 2);
  assert.equal(hasAudioTrackInInit(siblingSubBuf), true);

  // Mixed MSE: fMP4 video + WebM Opus audio -> muxed 2-track MP4
  const opusHead = new Uint8Array(19);
  opusHead.set(new TextEncoder().encode('OpusHead'), 0);
  opusHead[8] = 1;
  opusHead[9] = 2;
  new DataView(opusHead.buffer).setUint16(10, 312, true);
  new DataView(opusHead.buffer).setUint32(12, 48000, true);
  const opusWebmAudio = new Uint8Array(Buffer.concat([
    buildEbmlElement(0x1a45dfa3, [buildEbmlElement(0x4286, [new Uint8Array([1])])]),
    buildEbmlElement(0x18538067, [
      buildEbmlElement(0x1549a966, [buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])])]),
      buildEbmlElement(0x1654ae6b, [
        buildEbmlElement(0xae, [
          buildEbmlElement(0xd7, [new Uint8Array([1])]),
          buildEbmlElement(0x83, [new Uint8Array([2])]),
          buildEbmlElement(0x86, [new TextEncoder().encode('A_OPUS')]),
          buildEbmlElement(0x63a2, [opusHead])
        ])
      ]),
      buildEbmlElement(0x1f43b675, [
        buildEbmlElement(0xe7, [new Uint8Array([0])]),
        buildEbmlElement(0xa3, [new Uint8Array([0x81, 0x00, 0x00, 0x80, 16 << 3, 0xaa])])
      ])
    ])
  ]));

  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-mixed-mp4-opus',
    track: 'video',
    chunkBase64: toB64(progVideo)
  });
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-mixed-mp4-opus',
    track: 'audio',
    chunkBase64: toB64(opusWebmAudio)
  });
  const mixedMp4Resp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'finalize',
    requestId: 'mse-mixed-mp4-opus',
    videoMime: 'video/mp4; codecs="avc1.42e01e"',
    audioMime: 'audio/webm; codecs="opus"'
  });
  assert.equal(mixedMp4Resp.ok, true);
  assert.equal(mixedMp4Resp.outputExtension, 'mp4');
  const mixedMp4Bytes = await createdBlobs.get(mixedMp4Resp.blobUrl).arrayBuffer();
  assert.equal(countTracksInInit(mixedMp4Bytes), 2);
  assert.equal(hasAudioTrackInInit(mixedMp4Bytes), true);

  // Mixed MSE: WebM video + fMP4 audio -> muxed 2-track MKV
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-mixed-webm-aac',
    track: 'video',
    chunkBase64: toB64(webmVideo)
  });
  await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'append',
    requestId: 'mse-mixed-webm-aac',
    track: 'audio',
    chunkBase64: toB64(progAudio)
  });
  const mixedMkvResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'finalize',
    requestId: 'mse-mixed-webm-aac',
    videoMime: 'video/webm; codecs="vp9"',
    audioMime: 'audio/mp4; codecs="mp4a.40.2"'
  });
  assert.equal(mixedMkvResp.ok, true);
  assert.equal(mixedMkvResp.outputExtension, 'mkv');
  assert.equal(countTracksInWebmInit(await createdBlobs.get(mixedMkvResp.blobUrl).arrayBuffer()), 2);
});

/**
 * Serves fixed progressive video and audio bodies and runs a progressiveMux build.
 * @param {string} requestId
 * @param {Uint8Array} videoBytes
 * @param {Uint8Array} audioBytes
 * @returns {Promise<object>}
 */
async function runProgressiveMuxBuild(requestId, videoBytes, audioBytes) {
  globalThis.fetch = async (url) => {
    const target = String(url);
    const body = target.endsWith('video.bin') ? videoBytes : audioBytes;
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => toExactArrayBuffer(body) };
  };
  return dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId,
    originalUrl: 'https://cdn.example.com/clip/video.bin',
    playlistUrl: 'https://cdn.example.com/clip/video.bin',
    audioUrl: 'https://cdn.example.com/clip/audio.bin',
    progressiveMux: true
  });
}

test('progressiveMux merges a WebM video with a WebM audio file into a two-track .webm', async () => {
  const resp = await runProgressiveMuxBuild('prog-webm-webm', buildTestWebm(1, 0, 0xaa), buildTestWebm(2, 10, 0xbb));
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'webm');
  assert.equal(countTracksInWebmInit(await createdBlobs.get(resp.blobUrl).arrayBuffer()), 2);
});

test('progressiveMux merges a WebM video with an fMP4 AAC audio file into a two-track .mkv', async () => {
  const audio = new Uint8Array(Buffer.concat([makeFmp4Init(1), makeMediaChunk(1, 0x44)]));
  const resp = await runProgressiveMuxBuild('prog-webm-aac', buildTestWebm(1, 0, 0xaa), audio);
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'mkv');
  assert.equal(countTracksInWebmInit(await createdBlobs.get(resp.blobUrl).arrayBuffer()), 2);
});

test('progressiveMux reports MISSING_AUDIO_TRACK instead of saving a silent video when audio cannot be merged', async () => {
  const garbageAudio = new Uint8Array(32).fill(0x7f);
  const webmResp = await runProgressiveMuxBuild('prog-webm-bad-audio', buildTestWebm(1, 0, 0xaa), garbageAudio);
  assert.equal(webmResp.ok, false);
  assert.match(String(webmResp.error), /MISSING_AUDIO_TRACK/);

  const mp4Video = new Uint8Array(Buffer.concat([makeFmp4Init(1), makeMediaChunk(1, 0x33)]));
  const mp4Resp = await runProgressiveMuxBuild('prog-mp4-bad-audio', mp4Video, garbageAudio);
  assert.equal(mp4Resp.ok, false);
  assert.match(String(mp4Resp.error), /MISSING_AUDIO_TRACK/);
});

test('progressiveMux fMP4 video and audio files still merge into a two-track .mp4', async () => {
  const video = new Uint8Array(Buffer.concat([makeFmp4Init(1), makeMediaChunk(1, 0x33)]));
  const audio = new Uint8Array(Buffer.concat([makeFmp4Init(1), makeMediaChunk(1, 0x44)]));
  const resp = await runProgressiveMuxBuild('prog-mp4-mp4', video, audio);
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'mp4');
  assert.equal(countTracksInInit(await createdBlobs.get(resp.blobUrl).arrayBuffer()), 2);
});

/**
 * Builds a minimal EBML file declaring the given track types and DocType.
 * @param {Array<number>} trackTypes
 * @param {string} docType
 * @returns {Uint8Array}
 */
function buildTestEbmlWithTracks(trackTypes, docType) {
  const ebml = buildEbmlElement(0x1a45dfa3, [
    buildEbmlElement(0x4282, [new Uint8Array(Buffer.from(docType, 'ascii'))])
  ]);
  const info = buildEbmlElement(0x1549a966, [buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])])]);
  const tracks = buildEbmlElement(0x1654ae6b, trackTypes.map((trackType, index) => buildEbmlElement(0xae, [
    buildEbmlElement(0xd7, [new Uint8Array([index + 1])]),
    buildEbmlElement(0x83, [new Uint8Array([trackType])])
  ])));
  const cluster = buildEbmlElement(0x1f43b675, [
    buildEbmlElement(0xe7, [new Uint8Array([0])]),
    buildEbmlElement(0xa3, [new Uint8Array([0x81, 0x00, 0x00, 0x80, 0xaa])])
  ]);
  return new Uint8Array(Buffer.concat([ebml, buildEbmlElement(0x18538067, [info, tracks, cluster])]));
}

test('progressiveMux returns a WebM video that already has an audio track untouched as .webm', async () => {
  const video = buildTestEbmlWithTracks([1, 2], 'webm');
  const resp = await runProgressiveMuxBuild('prog-webm-muxed', video, buildTestWebm(2, 10, 0xbb));
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'webm');
  assert.equal(createdBlobs.get(resp.blobUrl).type, 'video/webm');
  const saved = new Uint8Array(await createdBlobs.get(resp.blobUrl).arrayBuffer());
  assert.deepEqual(Array.from(saved), Array.from(video));
});

test('progressiveMux names a Matroska DocType progressive video .mkv', async () => {
  const video = buildTestEbmlWithTracks([1, 2], 'matroska');
  const resp = await runProgressiveMuxBuild('prog-mkv-muxed', video, buildTestWebm(2, 10, 0xbb));
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'mkv');
  assert.equal(createdBlobs.get(resp.blobUrl).type, 'video/x-matroska');
});

test('progressiveMux maps a NUL-padded Matroska DocType to .mkv', async () => {
  const video = buildTestEbmlWithTracks([1, 2], 'matroska\0');
  const resp = await runProgressiveMuxBuild('prog-mkv-nul-doctype', video, buildTestWebm(2, 10, 0xbb));
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'mkv');
  assert.equal(createdBlobs.get(resp.blobUrl).type, 'video/x-matroska');
});

test('progressiveMux saves a WebM video without a track list as-is when the audio cannot be merged', async () => {
  const ebmlOnly = buildEbmlElement(0x1a45dfa3, [
    buildEbmlElement(0x4282, [new Uint8Array(Buffer.from('webm', 'ascii'))])
  ]);
  const video = new Uint8Array(ebmlOnly);
  const garbageAudio = new Uint8Array(32).fill(0x7f);
  const resp = await runProgressiveMuxBuild('prog-webm-no-tracks', video, garbageAudio);
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'webm');
  assert.equal(createdBlobs.get(resp.blobUrl).type, 'video/webm');
  const saved = new Uint8Array(await createdBlobs.get(resp.blobUrl).arrayBuffer());
  assert.deepEqual(Array.from(saved), Array.from(video));
});

test('progressiveMux saves an MP4 video whose audio cannot be detected because parsing fails', async () => {
  const unparsableVideo = new Uint8Array(32);
  unparsableVideo.set([0x66, 0x74, 0x79, 0x70], 4);
  const garbageAudio = new Uint8Array(32).fill(0x7f);
  const resp = await runProgressiveMuxBuild('prog-mp4-unparsable', unparsableVideo, garbageAudio);
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'mp4');
});

test('DASH BaseURL-only MP4 video with unmergeable audio still saves the video', async () => {
  const mpdXml = `
    <MPD type="static" mediaPresentationDuration="PT4S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v720" bandwidth="1500000" width="1280" height="720">
            <BaseURL>video.bin</BaseURL>
            <SegmentBase indexRange="0-1"/>
          </Representation>
        </AdaptationSet>
        <AdaptationSet mimeType="audio/mp4" lang="en">
          <Representation id="a128" bandwidth="128000">
            <BaseURL>audio.bin</BaseURL>
            <SegmentBase indexRange="0-1"/>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
  const video = new Uint8Array(Buffer.concat([makeFmp4Init(1), makeMediaChunk(1, 0x33)]));
  const garbageAudio = new Uint8Array(32).fill(0x7f);
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('.mpd')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => mpdXml };
    }
    const body = target.endsWith('video.bin') ? video : garbageAudio;
    return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => toExactArrayBuffer(body) };
  };
  const resp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'dash-segmentbase-bad-audio',
    playlistUrl: 'https://cdn.example.com/dash/vod.mpd#dash-video-v720',
    originalUrl: 'https://cdn.example.com/dash/vod.mpd',
    audioUrl: 'https://cdn.example.com/dash/vod.mpd#dash-audio-a128',
    concurrency: 1
  });
  assert.equal(resp.ok, true);
  assert.equal(resp.outputExtension, 'mp4');
});

test('live DASH refresh falls back to pickStreamVariant when the representation id changes between polls', async () => {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x35])]);
  const moov = buildIsoBox('moov', [new Uint8Array(12)]);
  const vInit = new Uint8Array(ftyp.byteLength + moov.byteLength);
  vInit.set(ftyp, 0);
  vInit.set(moov, ftyp.byteLength);
  const seg1 = buildIsoBox('mdat', [new Uint8Array([1, 2, 3])]);
  const seg2 = buildIsoBox('mdat', [new Uint8Array([4, 5, 6])]);

  const makeMpd = (repId, segments) => `
    <MPD type="dynamic"><Period><AdaptationSet mimeType="video/mp4">
      <Representation id="${repId}" bandwidth="1500000" width="1280" height="720">
        <SegmentList><Initialization sourceURL="init.mp4"/>
          ${segments.map((s) => `<SegmentURL media="${s}"/>`).join('')}
        </SegmentList>
      </Representation></AdaptationSet></Period></MPD>`;

  let polls = 0;
  const prevSendMessage = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && msg.done >= 2) {
      queueMicrotask(() => {
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
          requestId: 'live-dash-fallback'
        });
      });
    }
  };
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('live.mpd')) {
      polls += 1;
      const body = polls === 1 ? makeMpd('rep_a', ['s1.m4s']) : makeMpd('rep_b', ['s1.m4s', 's2.m4s']);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => body };
    }
    const data = target.endsWith('init.mp4') ? vInit : (target.endsWith('s1.m4s') ? seg1 : seg2);
    return { ok: true, status: 200, headers: { get: () => String(data.byteLength) }, arrayBuffer: async () => data.slice().buffer };
  };

  try {
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE,
      requestId: 'live-dash-fallback',
      playlistUrl: 'https://cdn.example.com/dash/live.mpd',
      originalUrl: 'https://cdn.example.com/dash/live.mpd',
      pollIntervalMs: 10
    });
    assert.equal(resp.ok, true, resp.error);
    assert.ok(polls >= 2);
    assert.equal(resp.outputExtension, 'mp4');
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSendMessage;
  }
});

test('OFFSCREEN_BUILD_SUBTITLE_BLOB forwards subtitleFormat so HLS WebVTT segments become SRT', async () => {
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key.endsWith('sub_srt.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => ['#EXTM3U', '#EXTINF:4.0,', 'cue1.vtt', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    const bytes = new TextEncoder().encode('WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nBonjour\n');
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      arrayBuffer: async () => bytes.buffer
    };
  };

  const resp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB,
    requestId: 'sub-srt-forward',
    subtitleUrl: 'https://cdn.example.com/hls/sub_srt.m3u8',
    subtitleFormat: 'srt'
  });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(resp.outputExtension, 'srt');
  const srtText = await createdBlobs.get(resp.blobUrl).text();
  assert.ok(srtText.includes('00:00:01,000 --> 00:00:02,500'));
  assert.ok(!srtText.includes('WEBVTT'));
});

test('failed HLS build stops the worker pool early and aborts in-flight fetches (BUILD_FINISHED)', async () => {
  const segmentFetches = [];
  let hangingSignal = null;
  globalThis.fetch = async (url, init = {}) => {
    const key = String(url);
    if (key.endsWith('pool.m3u8')) {
      const lines = ['#EXTM3U'];
      for (let i = 0; i < 12; i += 1) {
        lines.push('#EXTINF:2.0,', `seg${i}.ts`);
      }
      lines.push('#EXT-X-ENDLIST');
      return { ok: true, status: 200, headers: new Headers(), text: async () => lines.join('\n') };
    }
    segmentFetches.push(key);
    if (key.endsWith('seg0.ts')) {
      hangingSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    }
    return { ok: false, status: 404, headers: new Headers() };
  };

  const resp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'pool-fail-fast',
    playlistUrl: 'https://cdn.example.com/hls/pool.m3u8',
    originalUrl: 'https://cdn.example.com/hls/pool.m3u8',
    concurrency: 2
  });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /HTTP 404/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(segmentFetches.length <= 3, `pool kept pulling items: ${segmentFetches.length} fetches`);
  assert.ok(hangingSignal && hangingSignal.aborted, 'in-flight fetch must be aborted when the build ends');
});

const LATE_SIBLING_FAILURE_TICKS = 40;
const LATE_SIBLING_MAX_RELEASE_TICKS = 70;
const LATE_SIBLING_MAX_FETCHES_AFTER_FAILURE = 1;
// Measured over the sweep: with the pool's failed flag, a fetch starts after the failure for 25 of the 71 release
// delays (the sibling was already between two items); without the flag the sibling keeps pulling for 38 of them.
const LATE_SIBLING_MAX_DELAYS_WITH_LATE_FETCH = 30;

test('failed HLS build never starts new segments even when a sibling worker finishes right after the failure', async () => {
  // The abort of the build signal only happens once the failure has propagated, so a sibling worker that
  // completes in the few microtasks between the failure and that abort must be stopped by the pool itself.
  // The sibling's release delay is swept around the failure time so it lands inside that window whatever the
  // exact number of async hops is.
  let delaysWithLateFetch = 0;
  for (let releaseTickDelay = 0; releaseTickDelay <= LATE_SIBLING_MAX_RELEASE_TICKS; releaseTickDelay += 1) {
    const segmentFetches = [];
    let releaseSeg0 = null;
    let fetchesWhenFailureReturned = -1;
    globalThis.fetch = async (url) => {
      const key = String(url);
      if (key.endsWith('late.m3u8')) {
        const lines = ['#EXTM3U'];
        for (let i = 0; i < 12; i += 1) {
          lines.push('#EXTINF:2.0,', `seg${i}.ts`);
        }
        lines.push('#EXT-X-ENDLIST');
        return { ok: true, status: 200, headers: new Headers(), text: async () => lines.join('\n') };
      }
      segmentFetches.push(key);
      if (key.endsWith('seg0.ts')) {
        // Ignores the abort signal: it completes only when seg1 triggers it, so the worker owning seg0
        // becomes free to pull the next item while the pool is already failing.
        return new Promise((resolve) => {
          releaseSeg0 = () => resolve({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-length': '4' }),
            arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
          });
        });
      }
      if (key.endsWith('seg1.ts')) {
        const releaseAfterTicks = async () => {
          for (let tick = 0; tick < releaseTickDelay; tick += 1) {
            await Promise.resolve();
          }
          if (releaseSeg0) {
            releaseSeg0();
          }
        };
        releaseAfterTicks();
        for (let tick = 0; tick < LATE_SIBLING_FAILURE_TICKS; tick += 1) {
          await Promise.resolve();
        }
        fetchesWhenFailureReturned = segmentFetches.length;
        return { ok: false, status: 404, headers: new Headers() };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '4' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
      };
    };

    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: `pool-fail-late-sibling-${releaseTickDelay}`,
      playlistUrl: 'https://cdn.example.com/hls/late.m3u8',
      originalUrl: 'https://cdn.example.com/hls/late.m3u8',
      concurrency: 2
    });
    assert.equal(resp.ok, false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Items may legitimately start before the failure, and one sibling may start in the few microtasks
    // between the failing response and the pool noticing it; the pool must never keep pulling afterwards.
    assert.ok(fetchesWhenFailureReturned >= 0);
    const lateFetches = segmentFetches.length - fetchesWhenFailureReturned;
    assert.ok(
      lateFetches <= LATE_SIBLING_MAX_FETCHES_AFTER_FAILURE,
      `segments kept being fetched after the failure (release tick delay ${releaseTickDelay}): ${lateFetches} late fetches`
    );
    if (lateFetches > 0) {
      delaysWithLateFetch += 1;
    }
  }
  assert.ok(
    delaysWithLateFetch <= LATE_SIBLING_MAX_DELAYS_WITH_LATE_FETCH,
    `the pool kept pulling segments after the failure for ${delaysWithLateFetch} release delays`
  );
});

test('offscreen caps AES key and manifest fetches even without a shared byte tracker', async () => {
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key.endsWith('keyed.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => [
          '#EXTM3U',
          '#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/hls/big.key"',
          '#EXTINF:2.0,',
          'seg.ts',
          '#EXT-X-ENDLIST'
        ].join('\n')
      };
    }
    if (key.endsWith('big.key')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(LIMITS.MAX_KEY_FETCH_BYTES + 1) }),
        arrayBuffer: async () => new ArrayBuffer(16)
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '4' }),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
    };
  };
  const keyResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId: 'key-cap',
    playlistUrl: 'https://cdn.example.com/hls/keyed.m3u8',
    originalUrl: 'https://cdn.example.com/hls/keyed.m3u8'
  });
  assert.equal(keyResp.ok, false);
  assert.equal(keyResp.error, 'STREAM_TOO_LARGE');

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': String(LIMITS.MAX_TEXT_FETCH_BYTES + 1) }),
    arrayBuffer: async () => new ArrayBuffer(8)
  });
  const manifestResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB,
    requestId: 'manifest-cap',
    subtitleUrl: 'https://cdn.example.com/subs/huge.m3u8'
  });
  assert.equal(manifestResp.ok, false);
  assert.equal(manifestResp.error, 'STREAM_TOO_LARGE');
});

test('animated conversion of an HLS stream calls buildStreamBlob with the smallest sufficient variant, no audio, and only the TS window', async () => {
  const prevDocument = globalThis.document;
  const prevImage = globalThis.Image;
  const seekTargets = [];

  const makeCtx = (canvas) => ({
    clearRect: () => {},
    drawImage: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(canvas.width * canvas.height * 4) })
  });
  globalThis.document = {
    createElement: (tag) => {
      if (tag === 'video') {
        const listeners = {};
        let currentTime = 0;
        const video = {
          duration: 100,
          videoWidth: 854,
          videoHeight: 480,
          addEventListener: (name, fn) => { listeners[name] = fn; },
          removeEventListener: (name) => { delete listeners[name]; },
          removeAttribute: () => {},
          pause: () => {},
          load: () => {},
          get currentTime() { return currentTime; },
          set currentTime(value) {
            currentTime = value;
            seekTargets.push(value);
            queueMicrotask(() => { if (listeners.seeked) { listeners.seeked(); } });
          },
          set src(_value) {
            queueMicrotask(() => { if (listeners.loadeddata) { listeners.loadeddata(); } });
          }
        };
        return video;
      }
      const canvas = { width: 0, height: 0 };
      canvas.getContext = () => makeCtx(canvas);
      canvas.toBlob = (cb, mime) => cb(new Blob([new Uint8Array([1])], { type: mime }));
      return canvas;
    }
  };

  const fetched = [];
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key.startsWith('blob:')) {
      return { blob: async () => createdBlobs.get(key) };
    }
    fetched.push(key);
    if (key.endsWith('master.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",LANGUAGE="en",DEFAULT=YES,URI="audio.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"',
          'v1080.m3u8',
          '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,AUDIO="aud"',
          'v480.m3u8',
          '#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=426x240,AUDIO="aud"',
          'v240.m3u8'
        ].join('\n')
      };
    }
    if (key.endsWith('v480.m3u8')) {
      const lines = ['#EXTM3U'];
      for (let i = 0; i < 10; i += 1) {
        lines.push('#EXTINF:10.0,', `v480_seg${i}.ts`);
      }
      lines.push('#EXT-X-ENDLIST');
      return { ok: true, status: 200, headers: new Headers(), text: async () => lines.join('\n') };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': '8' }),
      arrayBuffer: async () => new Uint8Array(8).buffer
    };
  };

  try {
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED,
      requestId: 'anim-stream-1',
      targetUrl: 'https://cdn.example.com/hls/master.m3u8',
      isStream: true,
      presetId: 'gif',
      startSec: 40,
      durationSec: 10
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.outputExtension, 'gif');

    assert.ok(fetched.some((u) => u.endsWith('v480.m3u8')), 'smallest sufficient variant playlist fetched');
    assert.ok(!fetched.some((u) => u.endsWith('v1080.m3u8')));
    assert.ok(!fetched.some((u) => u.endsWith('audio.m3u8')), 'audio playlist skipped');
    const segmentFetches = fetched.filter((u) => /v480_seg\d+\.ts$/.test(u)).sort();
    assert.deepEqual(segmentFetches.map((u) => u.match(/seg(\d+)/)[1]), ['3', '4', '5']);
    // Window [40, 50] starts 10 s into segment 3 (which begins at 30 s).
    assert.equal(seekTargets[0], 10);
  } finally {
    globalThis.document = prevDocument;
    globalThis.Image = prevImage;
  }
});

test('sticker pack build uses a fresh byte tracker per item so cumulative downloads do not hit the 512 MB cap', async () => {
  const prevDocument = globalThis.document;
  const prevImage = globalThis.Image;
  const makeCtx = (canvas) => ({
    clearRect: () => {},
    drawImage: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(canvas.width * canvas.height * 4) })
  });
  globalThis.document = {
    createElement: () => {
      const canvas = { width: 0, height: 0 };
      canvas.getContext = () => makeCtx(canvas);
      canvas.toBlob = (cb, mime) => cb(new Blob([new Uint8Array([1])], { type: mime }));
      return canvas;
    }
  };
  globalThis.Image = class FakeImage {
    constructor() {
      this.naturalWidth = 8;
      this.naturalHeight = 8;
      this.width = 8;
      this.height = 8;
      this.onload = null;
      this.onerror = null;
    }
    set src(_value) {
      queueMicrotask(() => { if (this.onload) { this.onload(); } });
    }
  };
  // Two sources of 260 MB each: individually under the 512 MB cap, together over it
  const perItemBytes = Math.floor(LIMITS.MAX_HLS_BUFFER_BYTES / 2) + 4 * 1024 * 1024;
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key.startsWith('blob:')) {
      return { blob: async () => createdBlobs.get(key) };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(perItemBytes)
    };
  };

  try {
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK,
      requestId: 'pack-tracker-1',
      presetId: 'gif',
      items: [
        { url: 'https://cdn.example.com/a.png', mimeType: 'image/png' },
        { url: 'https://cdn.example.com/b.png', mimeType: 'image/png' }
      ]
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.failedCount, 0);
    assert.equal(resp.entryCount, 2);
  } finally {
    globalThis.document = prevDocument;
    globalThis.Image = prevImage;
  }
});

function installTabCaptureEnvironment({ recorderFactory, storageApi }) {
  const prev = {
    mediaDevices: Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices'),
    storage: Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage'),
    recorder: globalThis.MediaRecorder
  };
  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia: async () => ({
        getAudioTracks: () => [],
        getVideoTracks: () => [],
        getTracks: () => []
      })
    }
  });
  Object.defineProperty(globalThis.navigator, 'storage', {
    configurable: true,
    value: storageApi
  });
  globalThis.MediaRecorder = recorderFactory;
  return () => {
    for (const [name, desc] of [['mediaDevices', prev.mediaDevices], ['storage', prev.storage]]) {
      if (desc) {
        Object.defineProperty(globalThis.navigator, name, desc);
      } else {
        delete globalThis.navigator[name];
      }
    }
    globalThis.MediaRecorder = prev.recorder;
  };
}

function makeTabCaptureDeps() {
  return {
    activeTabCaptures: new Map(),
    activeBuildControllers: new Map(),
    activeBlobUrls: new Set(),
    blobCleanupByUrl: new Map(),
    notifyProgress: () => {}
  };
}

test('tab capture does not create a Blob URL when onstop fires after a recorder error (P-14)', async () => {
  const { startTabCaptureRecording } = await import('../src/offscreen/tab_capture.js');
  let recorder = null;
  class ErroringRecorder {
    static isTypeSupported() { return true; }
    constructor() {
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onerror = null;
      this.onstop = null;
      recorder = this;
    }
    start() {
      this.state = 'recording';
      queueMicrotask(() => {
        this.ondataavailable({ data: new Blob([new Uint8Array([1, 2, 3])]) });
        this.onerror();
        // Browsers fire stop after an error; the handler must not finalize a failed capture
        this.state = 'inactive';
        this.onstop();
      });
    }
    stop() {
      this.state = 'inactive';
    }
  }
  const restore = installTabCaptureEnvironment({ recorderFactory: ErroringRecorder, storageApi: undefined });
  const deps = makeTabCaptureDeps();
  try {
    await assert.rejects(
      startTabCaptureRecording({ streamId: 'stream-1', requestId: 'tab-err-1' }, deps),
      /TAB_CAPTURE_FAILED/
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(deps.activeBlobUrls.size, 0);
    assert.equal(deps.blobCleanupByUrl.size, 0);
    assert.ok(recorder);
  } finally {
    restore();
  }
});

test('tab capture stops the recorder and fails with TAB_CAPTURE_FAILED when an OPFS append rejects (P-15)', async () => {
  const { startTabCaptureRecording } = await import('../src/offscreen/tab_capture.js');
  let removedFile = '';
  const failingStorage = {
    getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async () => ({
          createWritable: async () => ({
            write: async () => { throw new Error('QuotaExceededError'); },
            abort: async () => {},
            close: async () => {}
          })
        }),
        removeEntry: async (name) => { removedFile = name; }
      })
    })
  };
  let recorder = null;
  class SteadyRecorder {
    static isTypeSupported() { return true; }
    constructor() {
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onerror = null;
      this.onstop = null;
      recorder = this;
    }
    start() {
      this.state = 'recording';
      queueMicrotask(() => {
        this.ondataavailable({ data: new Blob([new Uint8Array([1, 2, 3])]) });
      });
    }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => { if (this.onstop) { this.onstop(); } });
    }
  }
  const restore = installTabCaptureEnvironment({ recorderFactory: SteadyRecorder, storageApi: failingStorage });
  const deps = makeTabCaptureDeps();
  let timer;
  try {
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('capture kept recording after a failed append')), 1000);
    });
    await assert.rejects(
      Promise.race([startTabCaptureRecording({ streamId: 'stream-2', requestId: 'tab-opfs-1' }, deps), guard]),
      /TAB_CAPTURE_FAILED/
    );
    assert.equal(recorder.state, 'inactive');
    assert.equal(deps.activeBlobUrls.size, 0);
    assert.equal(deps.activeTabCaptures.size, 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(removedFile, /^tab-opfs-1_\d+\.bin$/);
  } finally {
    clearTimeout(timer);
    restore();
  }
});

/** A disk-like fake OPFS that keeps what was written and reports a storage estimate. */
function createEstimatingDiskStorage(headroomBytes) {
  const written = [];
  const storage = {
    getDirectory: async () => ({
      getDirectoryHandle: async () => ({
        getFileHandle: async () => ({
          createWritable: async () => ({
            write: async (chunk) => { written.push(chunk); },
            close: async () => {},
            abort: async () => {}
          }),
          getFile: async () => new Blob(written)
        }),
        removeEntry: async () => {}
      })
    })
  };
  if (headroomBytes !== undefined) {
    storage.estimate = async () => ({ quota: headroomBytes + 1000, usage: 1000 });
  }
  return { storage, written };
}

/** A recorder that delivers `chunkCount` chunks of `chunkBytes` bytes, then is stopped by the user. */
function createChunkedRecorderFactory({ chunkCount, chunkBytes, onCreate }) {
  return class ChunkedRecorder {
    static isTypeSupported() { return true; }
    constructor() {
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onerror = null;
      this.onstop = null;
      this.stopCalls = 0;
      onCreate(this);
    }
    start() {
      this.state = 'recording';
      queueMicrotask(() => {
        setTimeout(() => {
          for (let i = 0; i < chunkCount; i += 1) {
            this.ondataavailable({ data: new Blob([new Uint8Array(chunkBytes)]) });
          }
          // The user stops the capture once every chunk was delivered (a no-op when a cap stopped it first).
          this.stop();
        }, 5);
      });
    }
    stop() {
      this.stopCalls += 1;
      if (this.state === 'inactive') {
        return;
      }
      this.state = 'inactive';
      queueMicrotask(() => { if (this.onstop) { this.onstop(); } });
    }
  };
}

async function runCappedTabCapture({ headroomBytes, otherCaptures = 0, requestId }) {
  const { startTabCaptureRecording } = await import('../src/offscreen/tab_capture.js');
  const { storage, written } = createEstimatingDiskStorage(headroomBytes);
  let recorder = null;
  const factory = createChunkedRecorderFactory({
    chunkCount: 3,
    chunkBytes: 50,
    onCreate: (created) => { recorder = created; }
  });
  const restore = installTabCaptureEnvironment({ recorderFactory: factory, storageApi: storage });
  const deps = makeTabCaptureDeps();
  for (let i = 0; i < otherCaptures; i += 1) {
    deps.activeTabCaptures.set(`other-${i}`, { recorder: { state: 'recording' } });
  }
  try {
    const result = await startTabCaptureRecording({ streamId: 'stream-cap', requestId }, deps);
    return { result, recorder, written, deps };
  } finally {
    restore();
  }
}

test('tab capture on disk stops and saves what it has when it reaches its share of the storage headroom', async () => {
  // 150 bytes of headroom, share 0.8 of one capture: 120 bytes, so two chunks of 50 fit and the third does not.
  const { result, recorder, written } = await runCappedTabCapture({ headroomBytes: 150, requestId: 'tab-cap-1' });
  assert.equal(result.byteLength, 100);
  assert.equal(written.length, 2);
  assert.equal(recorder.state, 'inactive');
  assert.ok(recorder.stopCalls >= 1);
  assert.match(result.blobUrl, /^blob:/);
});

test('tab capture on disk splits the headroom share between the captures that are running', async () => {
  // Two captures running: 150 * 0.8 / 2 = 60 bytes, so only the first chunk of 50 fits.
  const { result, written } = await runCappedTabCapture({ headroomBytes: 150, otherCaptures: 1, requestId: 'tab-cap-2' });
  assert.equal(result.byteLength, 50);
  assert.equal(written.length, 1);
});

test('tab capture on disk with an unknown storage headroom keeps recording without a cap', async () => {
  const { result, written } = await runCappedTabCapture({ headroomBytes: undefined, requestId: 'tab-cap-3' });
  assert.equal(result.byteLength, 150);
  assert.equal(written.length, 3);
});

test('audio decode rejects oversized input before decodeAudioData and oversized WAV output after decode (P-16)', async () => {
  const { decodeMediaPartsToAudioBlob } = await import('../src/offscreen/audio_transcoder.js');
  const prevAudioCtx = globalThis.AudioContext;
  let decodeCalls = 0;
  let nextDecoded = null;
  globalThis.AudioContext = class FakeAudioContext {
    async decodeAudioData() {
      decodeCalls += 1;
      return nextDecoded;
    }
    async close() {}
  };
  try {
    // Untouched ArrayBuffer: lazily allocated, never copied because the guard rejects first
    const oversizedInput = new ArrayBuffer(LIMITS.MAX_AUDIO_DECODE_INPUT_BYTES + 1);
    await assert.rejects(decodeMediaPartsToAudioBlob([oversizedInput]), /STREAM_TOO_LARGE/);
    assert.equal(decodeCalls, 0);

    // 2 channels * 2 bytes per sample pushes the WAV past the 32-bit RIFF size limit
    nextDecoded = {
      numberOfChannels: 2,
      sampleRate: 48000,
      length: Math.ceil(LIMITS.MAX_WAV_OUTPUT_BYTES / 4) + 1
    };
    await assert.rejects(decodeMediaPartsToAudioBlob([new Uint8Array(8)]), /STREAM_TOO_LARGE/);
    assert.equal(decodeCalls, 1);
  } finally {
    globalThis.AudioContext = prevAudioCtx;
  }
});

test('direct WAV decode reads the mp4 mvhd duration and refuses an oversized estimate before decoding (A5)', async () => {
  const prevFetch = globalThis.fetch;
  const prevAudioCtx = globalThis.AudioContext;
  let decodeCalls = 0;
  const mvhdBody = new Uint8Array(100);
  const mvhdView = new DataView(mvhdBody.buffer);
  const float32BytesPerSec = LIMITS.WAV_ESTIMATE_SAMPLE_RATE * LIMITS.WAV_PRECHECK_CHANNELS * 4;
  mvhdView.setUint32(12, 1, false);
  mvhdView.setUint32(16, Math.ceil(LIMITS.MAX_DECODED_PCM_BYTES / float32BytesPerSec) + 1, false);
  const hugeMp4 = new Uint8Array([
    ...buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x35])]),
    ...buildIsoBox('moov', [buildIsoBox('mvhd', [mvhdBody])])
  ]);
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => hugeMp4.buffer.slice(hugeMp4.byteOffset, hugeMp4.byteOffset + hugeMp4.byteLength)
  });
  globalThis.AudioContext = class FakeAudioContext {
    async decodeAudioData() {
      decodeCalls += 1;
      return { numberOfChannels: 1, sampleRate: 8000, length: 8, getChannelData: () => new Float32Array(8) };
    }
    async close() {}
  };
  try {
    const res = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_DECODE_WAV,
      requestId: 'wav-mvhd-1',
      targetUrl: 'https://cdn.example.com/huge.mp4'
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'STREAM_TOO_LARGE');
    assert.equal(decodeCalls, 0);
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.AudioContext = prevAudioCtx;
  }
});

test('WAV pre-decode estimate uses the sample rate of the audio context (N-D)', async () => {
  const { decodeMediaPartsToAudioBlob } = await import('../src/offscreen/audio_transcoder.js');
  const prevAudioCtx = globalThis.AudioContext;
  const contextRate = 44100;
  let decodeCalls = 0;
  globalThis.AudioContext = class FakeAudioContext {
    constructor() {
      this.sampleRate = contextRate;
    }
    async decodeAudioData() {
      decodeCalls += 1;
      return { numberOfChannels: 1, sampleRate: contextRate, length: 8, getChannelData: () => new Float32Array(8) };
    }
    async close() {}
  };
  try {
    const bytesPerSec48k = LIMITS.WAV_ESTIMATE_SAMPLE_RATE * LIMITS.WAV_PRECHECK_CHANNELS * 4;
    const betweenSec = Math.floor(LIMITS.MAX_DECODED_PCM_BYTES / bytesPerSec48k) + 1;
    // Too long at 48 kHz, but a 44.1 kHz context decodes it to fewer bytes than the cap
    assert.ok(betweenSec * contextRate * LIMITS.WAV_PRECHECK_CHANNELS * 4 < LIMITS.MAX_DECODED_PCM_BYTES);
    const ok = await decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: betweenSec });
    assert.equal(ok.extension, 'wav');
    assert.equal(decodeCalls, 1);
    const beyondSec = Math.ceil(LIMITS.MAX_DECODED_PCM_BYTES / (contextRate * LIMITS.WAV_PRECHECK_CHANNELS * 4)) + 1;
    await assert.rejects(
      decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: beyondSec }),
      /STREAM_TOO_LARGE/
    );
    assert.equal(decodeCalls, 1);
  } finally {
    globalThis.AudioContext = prevAudioCtx;
  }
});

test('WAV export refuses a decoded size above the decoded PCM cap right after decodeAudioData (A4)', async () => {
  const { decodeMediaPartsToAudioBlob } = await import('../src/offscreen/audio_transcoder.js');
  const prevAudioCtx = globalThis.AudioContext;
  let decodeCalls = 0;
  globalThis.AudioContext = class FakeAudioContext {
    async decodeAudioData() {
      decodeCalls += 1;
      // 2 channels float32: over the PCM cap, but under the RIFF container cap as 16-bit samples
      return {
        numberOfChannels: 2,
        sampleRate: 48000,
        length: Math.ceil(LIMITS.MAX_DECODED_PCM_BYTES / 8) + 1,
        getChannelData: () => { throw new Error('encoding must not start'); }
      };
    }
    async close() {}
  };
  try {
    await assert.rejects(decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav'), /STREAM_TOO_LARGE/);
    assert.equal(decodeCalls, 1);
  } finally {
    globalThis.AudioContext = prevAudioCtx;
  }
});

test('audio decode refuses before decodeAudioData when the duration hint predicts an oversized output (P-31)', async () => {
  const { decodeMediaPartsToAudioBlob } = await import('../src/offscreen/audio_transcoder.js');
  const prevAudioCtx = globalThis.AudioContext;
  let decodeCalls = 0;
  globalThis.AudioContext = class FakeAudioContext {
    async decodeAudioData() {
      decodeCalls += 1;
      return { numberOfChannels: 1, sampleRate: 8000, length: 8000, getChannelData: () => new Float32Array(8000) };
    }
    async close() {}
  };
  try {
    const bytesPerSec = LIMITS.WAV_ESTIMATE_SAMPLE_RATE * LIMITS.WAV_ESTIMATE_CHANNELS * 2;
    const wavCapSec = Math.ceil(LIMITS.MAX_WAV_OUTPUT_BYTES / bytesPerSec) + 1;
    await assert.rejects(
      decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: wavCapSec }),
      /STREAM_TOO_LARGE/
    );
    assert.equal(decodeCalls, 0);

    // A small hint, or no hint, still decodes
    const ok = await decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: 10 });
    assert.equal(ok.extension, 'wav');
    assert.equal(decodeCalls, 1);
    await decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav');
    assert.equal(decodeCalls, 2);

    // Opus exports are bounded by the decoded PCM cap, not by the WAV container cap
    const opusCapSec = Math.ceil(LIMITS.MAX_DECODED_PCM_BYTES / bytesPerSec) + 1;
    assert.ok(opusCapSec < wavCapSec, 'the PCM cap is the tighter bound in this configuration');
    await assert.rejects(
      decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'opus', { durationHintSec: opusCapSec }),
      /STREAM_TOO_LARGE/
    );
    assert.equal(decodeCalls, 2);
    // The decoded PCM cap now bounds WAV exports too, below the 4 GiB container cap
    await assert.rejects(
      decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: opusCapSec }),
      /STREAM_TOO_LARGE/
    );
    assert.equal(decodeCalls, 2);
  } finally {
    globalThis.AudioContext = prevAudioCtx;
  }
});

// ---------------------------------------------------------------------------
// Live DVR recording: raw segments are spooled per batch and streamed at Stop & Save
// ---------------------------------------------------------------------------

const LIVE_TEST_SEGMENT_PAD_BYTES = 2000;
/**
 * Retention bound for the no-leak test: at any fetch, at most one in-flight batch plus the previous
 * batch that is still being released may be alive, so two batches of `concurrency` segments.
 */
const LIVE_TEST_RETENTION_BATCHES = 2;
const LIVE_TEST_CONCURRENCY = 2;

function makePaddedMediaChunk(trackId, markerByte, padBytes) {
  const tfhdPayload = makeFullBoxPayload(0, 8);
  new DataView(tfhdPayload.buffer).setUint32(4, trackId, false);
  const moof = buildIsoBox('moof', [buildIsoBox('traf', [buildIsoBox('tfhd', [tfhdPayload])])]);
  const mdat = buildIsoBox('mdat', [new Uint8Array(padBytes).fill(markerByte)]);
  const out = new Uint8Array(moof.byteLength + mdat.byteLength);
  out.set(moof, 0);
  out.set(mdat, moof.byteLength);
  return out;
}

/** Installs a fake OPFS on navigator.storage; fake writables keep COPIES of what they are given. */
function installFakeOpfs() {
  const files = new Map();
  const stats = { created: [], removed: [], writtenBytes: 0, failWrite: null };
  const dir = {
    getFileHandle: async (name) => {
      const entry = { chunks: [] };
      files.set(name, entry);
      stats.created.push(name);
      return {
        createWritable: async () => ({
          write: async (chunk) => {
            if (stats.failWrite && stats.failWrite(name)) {
              throw new Error('FAKE_WRITE_FAILED');
            }
            const copy = chunk.slice();
            entry.chunks.push(copy);
            stats.writtenBytes += copy.byteLength;
          },
          close: async () => {},
          abort: async () => {}
        }),
        getFile: async () => new Blob(entry.chunks)
      };
    },
    removeEntry: async (name) => {
      stats.removed.push(name);
      files.delete(name);
    }
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage');
  Object.defineProperty(globalThis.navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) }
  });
  return {
    files,
    stats,
    restore() {
      if (previous) {
        Object.defineProperty(globalThis.navigator, 'storage', previous);
      } else {
        delete globalThis.navigator.storage;
      }
    }
  };
}

function textResponse(text) {
  return { ok: true, status: 200, headers: { get: () => null }, text: async () => text };
}

function binaryResponse(bytes) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(bytes.byteLength) : null) },
    arrayBuffer: async () => buffer
  };
}

function buildMediaPlaylistText({ initUri, segmentUris, live }) {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
  if (initUri) {
    lines.push(`#EXT-X-MAP:URI="${initUri}"`);
  }
  for (const uri of segmentUris) {
    lines.push('#EXTINF:2.0,', uri);
  }
  if (!live) {
    lines.push('#EXT-X-ENDLIST');
  }
  return lines.join('\n');
}

const LIVE_TEST_MASTER_TEXT = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Main",DEFAULT=YES,URI="audio.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,AUDIO="aud"',
  'video.m3u8'
].join('\n');

/**
 * Serves a playlist set and binary routes by URL suffix. `onBinary(suffix, bytes)` may run async
 * checks before a binary response is returned.
 */
function installRoutedFetch({ texts, binaries, onBinary }) {
  globalThis.fetch = async (url) => {
    const target = String(url);
    for (const [suffix, text] of Object.entries(texts)) {
      if (target.endsWith(suffix)) {
        return textResponse(text);
      }
    }
    for (const [suffix, bytes] of Object.entries(binaries)) {
      if (target.endsWith(suffix)) {
        if (onBinary) {
          await onBinary(suffix, bytes);
        }
        return binaryResponse(bytes);
      }
    }
    throw new Error(`Unexpected fetch ${target}`);
  };
}

/**
 * Starts a live recording that stops itself once a progress event reports `stopAtSegments`.
 * @returns {Promise<object>} the offscreen response
 */
async function recordLiveForTest({ requestId, url, stopAtSegments, extra = {} }) {
  const prevSendMessage = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (
      stopAtSegments
      && msg
      && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS
      && msg.isLiveRecord
      && msg.total === 0
      && msg.done >= stopAtSegments
    ) {
      queueMicrotask(() => {
        dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD, requestId });
      });
    }
    return { ok: true };
  };
  try {
    return await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE,
      requestId,
      playlistUrl: url,
      originalUrl: url,
      pollIntervalMs: 10,
      ...extra
    });
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSendMessage;
  }
}

function tickMacrotask() {
  return new Promise((resolve) => setImmediate(resolve));
}

function buildFmp4Fixture({ segmentCount, live, withAudio, audioKind = 'fmp4', pad = LIVE_TEST_SEGMENT_PAD_BYTES }) {
  const videoUris = Array.from({ length: segmentCount }, (_, i) => `v${i + 1}.m4s`);
  const audioExt = audioKind === 'adts' ? 'aac' : 'm4s';
  const audioUris = Array.from({ length: segmentCount }, (_, i) => `a${i + 1}.${audioExt}`);
  const texts = {};
  const binaries = { 'v_init.mp4': makeFmp4Init(1) };
  texts['video.m3u8'] = buildMediaPlaylistText({ initUri: 'v_init.mp4', segmentUris: videoUris, live });
  videoUris.forEach((uri, i) => {
    binaries[uri] = makePaddedMediaChunk(1, 0x10 + i, pad);
  });
  if (withAudio) {
    texts['master.m3u8'] = LIVE_TEST_MASTER_TEXT;
    texts['audio.m3u8'] = buildMediaPlaylistText({
      initUri: audioKind === 'fmp4' ? 'a_init.mp4' : '',
      segmentUris: audioUris,
      live
    });
    if (audioKind === 'fmp4') {
      binaries['a_init.mp4'] = makeFmp4Init(1);
    }
    audioUris.forEach((uri, i) => {
      binaries[uri] = audioKind === 'adts' ? buildTestAdtsSegment(0x40 + i) : makePaddedMediaChunk(1, 0x80 + i, pad);
    });
  }
  return { texts, binaries, entryUrl: withAudio ? 'https://cdn.example.com/live/master.m3u8' : 'https://cdn.example.com/live/video.m3u8' };
}

async function blobBytes(url) {
  return new Uint8Array(await createdBlobs.get(url).arrayBuffer());
}

test('live recording keeps at most about two batches of fetched segments alive and writes each batch before the next', async (t) => {
  const segmentCount = 12;
  const fixture = buildFmp4Fixture({ segmentCount, live: true, withAudio: true });
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  const refs = [];
  let delivered = 0;
  let maxAlive = 0;
  let maxLag = 0;
  const original = fixture.binaries;
  // Hand out a fresh ArrayBuffer per fetch so every delivered buffer can be tracked by a WeakRef.
  installRoutedFetch({
    texts: fixture.texts,
    binaries: original,
    onBinary: async (suffix, bytes) => {
      await tickMacrotask();
      forceGc();
      const alive = refs.filter((ref) => ref.deref() !== undefined).length;
      maxAlive = Math.max(maxAlive, alive);
      maxLag = Math.max(maxLag, delivered - opfs.stats.writtenBytes);
      delivered += bytes.byteLength;
    }
  });
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const response = await baseFetch(url);
    if (typeof response.arrayBuffer === 'function') {
      const trackedBuffer = await response.arrayBuffer();
      refs.push(new WeakRef(trackedBuffer));
      return { ...response, arrayBuffer: async () => trackedBuffer };
    }
    return response;
  };
  try {
    const resp = await recordLiveForTest({
      requestId: 'live-retention-1',
      url: fixture.entryUrl,
      stopAtSegments: segmentCount,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(countTracksInInit(await blobBytes(resp.blobUrl)), 2);
    const retentionBound = LIVE_TEST_RETENTION_BATCHES * LIVE_TEST_CONCURRENCY;
    t.diagnostic(`fetched ${refs.length} buffers, peak alive ${maxAlive} (bound ${retentionBound}), peak write lag ${maxLag} bytes (segment ${segmentSize})`);
    assert.ok(maxAlive >= 1, 'the probe must observe in-flight buffers');
    assert.ok(
      maxAlive <= retentionBound,
      `alive fetched buffers peaked at ${maxAlive}, bound ${retentionBound} (of ${refs.length} fetched)`
    );
    assert.ok(refs.length >= segmentCount * 2, 'both tracks must have been fetched');
    assert.ok(
      maxLag <= LIVE_TEST_CONCURRENCY * segmentSize,
      `delivered-but-unwritten bytes peaked at ${maxLag}, bound ${LIVE_TEST_CONCURRENCY * segmentSize}`
    );
    // The raw per-track files are gone as soon as the output exists; only the output file remains.
    assert.equal(opfs.files.size, 1);
    assert.equal(opfs.stats.removed.length, opfs.stats.created.length - 1);
    await dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB, blobUrl: resp.blobUrl });
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

for (const [label, audioKind, withAudio] of [
  ['fMP4 video only', 'fmp4', false],
  ['fMP4 video + fMP4 audio', 'fmp4', true],
  ['fMP4 video + ADTS audio', 'adts', true]
]) {
  test(`live recording of ${label} is byte-identical to the VOD build of the same segments`, async () => {
    const segmentCount = 5;
    const opfs = installFakeOpfs();
    try {
      const vodFixture = buildFmp4Fixture({ segmentCount, live: false, withAudio, audioKind });
      installRoutedFetch(vodFixture);
      const vodResp = await dispatchOffscreenMessage({
        target: 'offscreen',
        type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
        requestId: `vod-equiv-${label}`,
        playlistUrl: vodFixture.entryUrl,
        originalUrl: vodFixture.entryUrl,
        concurrency: LIVE_TEST_CONCURRENCY
      });
      assert.equal(vodResp.ok, true, vodResp.error);
      const vodBytes = await blobBytes(vodResp.blobUrl);

      const liveFixture = buildFmp4Fixture({ segmentCount, live: true, withAudio, audioKind });
      installRoutedFetch(liveFixture);
      const liveResp = await recordLiveForTest({
        requestId: `live-equiv-${label}`,
        url: liveFixture.entryUrl,
        stopAtSegments: segmentCount,
        extra: { concurrency: LIVE_TEST_CONCURRENCY }
      });
      assert.equal(liveResp.ok, true, liveResp.error);
      assert.equal(liveResp.outputExtension, vodResp.outputExtension);
      assert.equal(liveResp.byteLength, vodBytes.byteLength);
      const liveBytes = await blobBytes(liveResp.blobUrl);
      assert.deepEqual(liveBytes, vodBytes);
      assert.ok(opfs.stats.created.length >= (withAudio ? 3 : 1), 'the live recording must have used disk spools');
      if (withAudio) {
        assert.equal(countTracksInInit(liveBytes), 2);
      }
    } finally {
      globalThis.fetch = prevFetch;
      opfs.restore();
    }
  });
}

test('live recording of fMP4 video + ADTS audio with mux.js loaded keeps both tracks', async () => {
  const segmentCount = 4;
  const MUXED_TRACK_COUNT = 2;
  const prevMux = globalThis.muxjs;
  let opfs = null;
  try {
    opfs = installFakeOpfs();
    globalThis.muxjs = loadMuxjs();
    const fixture = buildFmp4Fixture({ segmentCount, live: true, withAudio: true, audioKind: 'adts' });
    installRoutedFetch(fixture);
    const resp = await recordLiveForTest({
      requestId: 'live-adts-real-mux',
      url: fixture.entryUrl,
      stopAtSegments: segmentCount,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(countTracksInInit(await blobBytes(resp.blobUrl)), MUXED_TRACK_COUNT);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMux === undefined) {
      delete globalThis.muxjs;
    } else {
      globalThis.muxjs = prevMux;
    }
    if (opfs) {
      opfs.restore();
    }
  }
});

test('live recording of MPEG-TS flushes the transmuxer per window of segments and once at the end', async () => {
  const prevMux = globalThis.muxjs;
  const log = [];
  const fakeInit = makeFmp4Init(1);
  class LoggingTransmuxer {
    constructor() {
      this.handlers = [];
      this.pending = [];
    }
    on(event, fn) {
      if (event === 'data') {
        this.handlers.push(fn);
      }
    }
    push(chunk) {
      log.push('push');
      this.pending.push(chunk[0]);
    }
    flush() {
      log.push('flush');
      for (const marker of this.pending) {
        for (const fn of this.handlers) {
          fn({ initSegment: fakeInit, data: makeMediaChunk(1, marker) });
        }
      }
      this.pending = [];
    }
    endTimeline() {
      log.push('endTimeline');
    }
  }
  globalThis.muxjs = { Transmuxer: LoggingTransmuxer };
  const opfs = installFakeOpfs();
  try {
    const segmentCount = 5;
    const uris = Array.from({ length: segmentCount }, (_, i) => `t${i + 1}.ts`);
    const binaries = {};
    uris.forEach((uri, i) => {
      binaries[uri] = new Uint8Array([0x40 + i, 0x47, 0x00, 0x01]);
    });
    installRoutedFetch({
      texts: { 'video.m3u8': buildMediaPlaylistText({ initUri: '', segmentUris: uris, live: true }) },
      binaries
    });
    const resp = await recordLiveForTest({
      requestId: 'live-ts-1',
      url: 'https://cdn.example.com/live/video.m3u8',
      stopAtSegments: segmentCount,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.outputExtension, 'mp4');
    // 5 segments with a window of 2: flush after 2, after 4, then the final flush
    assert.equal(log.filter((entry) => entry === 'push').length, segmentCount);
    assert.equal(log.filter((entry) => entry === 'flush').length, 3);
    assert.equal(log[log.length - 1], 'endTimeline');
    const out = await blobBytes(resp.blobUrl);
    const expectedLength = fakeInit.byteLength + segmentCount * makeMediaChunk(1, 0x40).byteLength;
    assert.equal(out.byteLength, expectedLength);
    assert.deepEqual([...out.subarray(0, fakeInit.byteLength)], [...fakeInit]);
  } finally {
    globalThis.muxjs = prevMux;
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording without a transmuxer hands the raw TS bytes off with the .ts extension', async () => {
  const prevMux = globalThis.muxjs;
  globalThis.muxjs = undefined;
  const opfs = installFakeOpfs();
  try {
    const uris = ['t1.ts', 't2.ts', 't3.ts'];
    const binaries = {};
    uris.forEach((uri, i) => {
      binaries[uri] = new Uint8Array([0x47, i, i, i]);
    });
    installRoutedFetch({
      texts: { 'video.m3u8': buildMediaPlaylistText({ initUri: '', segmentUris: uris, live: true }) },
      binaries
    });
    const resp = await recordLiveForTest({
      requestId: 'live-ts-raw-1',
      url: 'https://cdn.example.com/live/video.m3u8',
      stopAtSegments: 3
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.outputExtension, 'ts');
    assert.equal(resp.byteLength, 12);
    assert.equal(createdBlobs.get(resp.blobUrl).type, 'video/mp2t');
    // The raw video file is the output: it stays until the blob is revoked
    assert.equal(opfs.files.size, 1);
    await dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB, blobUrl: resp.blobUrl });
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.muxjs = prevMux;
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording stops and saves the spooled segments when the byte cap is reached', async () => {
  const segmentCount = 10;
  const fixture = buildFmp4Fixture({ segmentCount, live: true, withAudio: false });
  const initSize = fixture.binaries['v_init.mp4'].byteLength;
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  try {
    installRoutedFetch(fixture);
    // Room for the init plus three segments: the second batch of two cannot fit whole, but its first
    // segment did, so it is kept (the capped batch no longer drops the segments fetched before the cap)
    const resp = await recordLiveForTest({
      requestId: 'live-cap-1',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY, maxBufferBytes: initSize + 3 * segmentSize + 1 }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(resp.byteLength, initSize + 3 * segmentSize);
    assert.ok(resp.byteLength < initSize + segmentCount * segmentSize);
    await dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB, blobUrl: resp.blobUrl });
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording that hits the byte cap on the audio batch ends both tracks at the same segment count (A2)', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: true });
  const initBytes = fixture.binaries['v_init.mp4'].byteLength + fixture.binaries['a_init.mp4'].byteLength;
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  try {
    // The video batch of two fits, then only one of the two audio segments of that batch does
    const expected = await buildVodBytesForTest(1, 'live-cap-audio-vod', true);
    installRoutedFetch(fixture);
    const resp = await recordLiveForTest({
      requestId: 'live-cap-audio',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY, maxBufferBytes: initBytes + 3 * segmentSize + 1 }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
    await dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB, blobUrl: resp.blobUrl });
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live DASH recording stops and saves when a poll spans more than one period (A3)', async () => {
  const vInit = new Uint8Array([...buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x35])]), ...buildIsoBox('moov', [new Uint8Array(12)])]);
  const seg = buildIsoBox('mdat', [new Uint8Array([1, 2, 3])]);
  const period = (name, count) => `
      <Period id="${name}">
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v720" bandwidth="1500000" width="1280" height="720">
            <SegmentList duration="2">
              <Initialization sourceURL="init.mp4"/>
              ${Array.from({ length: count }, (_, i) => `<SegmentURL media="${name}_${i + 1}.m4s"/>`).join('')}
            </SegmentList>
          </Representation>
        </AdaptationSet>
      </Period>`;
  const buildMpd = (periods) => `<MPD type="dynamic" mediaPresentationDuration="PT60S">${periods.join('')}</MPD>`;
  let mpdPolls = 0;
  const fetched = [];
  const opfs = installFakeOpfs();
  try {
    globalThis.fetch = async (url) => {
      const suffix = String(url).slice(String(url).lastIndexOf('/') + 1);
      fetched.push(suffix);
      if (suffix === 'live.mpd') {
        mpdPolls += 1;
        return textResponse(buildMpd(mpdPolls === 1 ? [period('p1', 1)] : [period('p1', 1), period('p2', 2)]));
      }
      return binaryResponse(suffix === 'init.mp4' ? vInit : seg);
    };
    const resp = await recordLiveForTest({
      requestId: 'live-multi-period',
      url: 'https://cdn.example.com/dash/live.mpd',
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.MULTI_PERIOD);
    assert.equal(mpdPolls, 2);
    assert.deepEqual(fetched.filter((name) => name.startsWith('p')), ['p1_1.m4s']);
    assert.equal(resp.byteLength, vInit.byteLength + seg.byteLength);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

/** True when a recorded output holds the payload of a padded test segment (its marker byte fills the pad). */
function outputHasSegmentMarker(bytes, markerByte) {
  let count = 0;
  for (const byte of bytes) {
    if (byte === markerByte) {
      count += 1;
    }
  }
  return count >= LIVE_TEST_SEGMENT_PAD_BYTES / 2;
}

/** Builds a live HLS fixture whose audio playlist lists only the first `audioCount` segments. */
function buildUnequalTracksFixture(videoCount, audioCount) {
  const fixture = buildFmp4Fixture({ segmentCount: videoCount, live: true, withAudio: true });
  fixture.texts['audio.m3u8'] = buildMediaPlaylistText({
    initUri: 'a_init.mp4',
    segmentUris: Array.from({ length: audioCount }, (_, i) => `a${i + 1}.m4s`),
    live: true
  });
  return fixture;
}

const LIVE_TEST_VIDEO_MARKER_BASE = 0x10;
const LIVE_TEST_AUDIO_MARKER_BASE = 0x80;

test('size cap in a later batch of unequal tracks keeps the longer track segments that fit (S3)', async () => {
  // Video 6 segments, audio 3: with a concurrency of 2 the audio has no segment in the third batch.
  const fixture = buildUnequalTracksFixture(6, 3);
  const initBytes = fixture.binaries['v_init.mp4'].byteLength + fixture.binaries['a_init.mp4'].byteLength;
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  try {
    installRoutedFetch(fixture);
    // Batch 0: v1 v2 a1 a2, batch 1: v3 v4 a3, batch 2: only v5 fits
    const resp = await recordLiveForTest({
      requestId: 'live-cap-unequal',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY, maxBufferBytes: initBytes + 8 * segmentSize + 1 }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    const bytes = await blobBytes(resp.blobUrl);
    for (let i = 0; i < 5; i += 1) {
      assert.equal(outputHasSegmentMarker(bytes, LIVE_TEST_VIDEO_MARKER_BASE + i), true, `video segment ${i + 1}`);
    }
    assert.equal(outputHasSegmentMarker(bytes, LIVE_TEST_VIDEO_MARKER_BASE + 5), false);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(outputHasSegmentMarker(bytes, LIVE_TEST_AUDIO_MARKER_BASE + i), true, `audio segment ${i + 1}`);
    }
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('computeCapSegmentLimits does not cut the video recorded before a late audio spool existed (S3)', () => {
  // The audio spool was created at the second poll: 2 video segments before it, no audio segment yet.
  // The first audio batch pairs the video segment 3 with the audio segment 1 and is capped after that.
  // Pairing by total counts (the shorter of 3 and 1) would cut the video down to 1 segment.
  const batch = { preVideo: 2, preAudio: 0, videoPending: 1, audioPending: 3 };
  assert.deepEqual(offscreenModule.computeCapSegmentLimits(batch, 3, 1), { video: 3, audio: 1, emptiesTrack: false });
  // Capped before any audio segment of that batch: only the pre-batch video is kept, which is not empty
  assert.deepEqual(offscreenModule.computeCapSegmentLimits(batch, 3, 0), { video: 2, audio: 0, emptiesTrack: false });
});

test('a playlist fetch that is too large ends the recording as a size cap without trimming a track (S3)', async () => {
  const fixture = buildUnequalTracksFixture(4, 3);
  const opfs = installFakeOpfs();
  let videoPlaylistFetches = 0;
  try {
    installRoutedFetch(fixture);
    const routed = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('video.m3u8')) {
        videoPlaylistFetches += 1;
        if (videoPlaylistFetches >= 2) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => 'x'.repeat(LIMITS.MAX_TEXT_FETCH_BYTES + 1)
          };
        }
      }
      return routed(url);
    };
    const resp = await recordLiveForTest({
      requestId: 'live-cap-manifest',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    const bytes = await blobBytes(resp.blobUrl);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(outputHasSegmentMarker(bytes, LIVE_TEST_VIDEO_MARKER_BASE + i), true, `video segment ${i + 1}`);
    }
    for (let i = 0; i < 3; i += 1) {
      assert.equal(outputHasSegmentMarker(bytes, LIVE_TEST_AUDIO_MARKER_BASE + i), true, `audio segment ${i + 1}`);
    }
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('a size cap that leaves a track with no segment fails like a cap before the first segment (S3)', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 4, live: true, withAudio: true });
  const initBytes = fixture.binaries['v_init.mp4'].byteLength + fixture.binaries['a_init.mp4'].byteLength;
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  try {
    installRoutedFetch(fixture);
    // v1 fits and v2 does not, in the very first batch: the audio of that batch was never fetched
    const resp = await recordLiveForTest({
      requestId: 'live-cap-first-batch-audio',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY, maxBufferBytes: initBytes + segmentSize + 1 }
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'STREAM_TOO_LARGE');
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('a normal stop keeps the tail of the longer track when the two tracks differ in length (S3)', async () => {
  const fixture = buildUnequalTracksFixture(4, 3);
  const opfs = installFakeOpfs();
  try {
    installRoutedFetch(fixture);
    const resp = await recordLiveForTest({
      requestId: 'live-stop-unequal',
      url: fixture.entryUrl,
      stopAtSegments: 4,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal('liveEndReason' in resp, false);
    const bytes = await blobBytes(resp.blobUrl);
    assert.equal(outputHasSegmentMarker(bytes, LIVE_TEST_VIDEO_MARKER_BASE + 3), true);
    assert.equal(outputHasSegmentMarker(bytes, LIVE_TEST_AUDIO_MARKER_BASE + 2), true);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('computeCapSegmentLimits keeps the shorter prefix of the tracks that had segments in the batch (S3)', () => {
  const batch = { preVideo: 4, preAudio: 3, videoPending: 2, audioPending: 2 };
  assert.deepEqual(offscreenModule.computeCapSegmentLimits(batch, 6, 4), { video: 5, audio: 4, emptiesTrack: false });
  assert.deepEqual(offscreenModule.computeCapSegmentLimits(batch, 5, 3), { video: 4, audio: 3, emptiesTrack: false });
  // No audio segment in the batch: the audio keeps what it has and the video keeps its own prefix
  assert.deepEqual(
    offscreenModule.computeCapSegmentLimits({ preVideo: 4, preAudio: 3, videoPending: 2, audioPending: 0 }, 5, 3),
    { video: 5, audio: 3, emptiesTrack: false }
  );
  // First batch: video prefix of 1, no audio fetched yet, nothing is left to pair with
  assert.equal(
    offscreenModule.computeCapSegmentLimits({ preVideo: 0, preAudio: 0, videoPending: 2, audioPending: 2 }, 1, 0).emptiesTrack,
    true
  );
});

test('a Stop landing while the capped prefix is appended still reports the size cap and keeps the prefix (N2)', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 10, live: true, withAudio: false });
  const initSize = fixture.binaries['v_init.mp4'].byteLength;
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  let stopSent = false;
  opfs.stats.failWrite = () => {
    // The write of v3 (first segment of the capped second batch) is where the prefix is being appended
    if (!stopSent && opfs.stats.writtenBytes >= initSize + 2 * segmentSize) {
      stopSent = true;
      dispatchOffscreenMessage({
        target: 'offscreen',
        type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
        requestId: 'live-cap-stop-race'
      });
    }
    return false;
  };
  try {
    installRoutedFetch(fixture);
    const resp = await recordLiveForTest({
      requestId: 'live-cap-stop-race',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY, maxBufferBytes: initSize + 3 * segmentSize + 1 }
    });
    assert.equal(stopSent, true);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(resp.byteLength, initSize + 3 * segmentSize);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

/** A regression of the Period handling would poll forever: fail fast instead of hanging. */
const LIVE_DASH_TEST_TIMEOUT_MS = 15000;

const LIVE_DASH_TEST_VIDEO_INIT = new Uint8Array([
  ...buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x35])]),
  ...buildIsoBox('moov', [new Uint8Array(12)])
]);
const LIVE_DASH_TEST_SEGMENT = buildIsoBox('mdat', [new Uint8Array([1, 2, 3])]);

/** A dynamic MPD whose Periods are `{ id, segments }` entries; each Period has its own init segment. */
function buildMultiPeriodMpd(periods) {
  const body = periods.map(({ id, segments }) => `
    <Period id="${id}">
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v720" bandwidth="1500000" width="1280" height="720">
          <SegmentList duration="2">
            <Initialization sourceURL="init_${id}.mp4"/>
            ${Array.from({ length: segments }, (_, i) => `<SegmentURL media="${id}_${i + 1}.m4s"/>`).join('')}
          </SegmentList>
        </Representation>
      </AdaptationSet>
    </Period>`).join('');
  return `<MPD type="dynamic" mediaPresentationDuration="PT600S">${body}</MPD>`;
}

async function recordMultiPeriodMpds(requestId, manifests, stopAtSegments = 50) {
  let mpdPolls = 0;
  const fetched = [];
  globalThis.fetch = async (url) => {
    const suffix = String(url).slice(String(url).lastIndexOf('/') + 1);
    fetched.push(suffix);
    if (suffix === 'live.mpd') {
      mpdPolls += 1;
      return textResponse(manifests[Math.min(mpdPolls, manifests.length) - 1]);
    }
    return binaryResponse(suffix.startsWith('init_') ? LIVE_DASH_TEST_VIDEO_INIT : LIVE_DASH_TEST_SEGMENT);
  };
  const resp = await recordLiveForTest({
    requestId,
    url: 'https://cdn.example.com/dash/live.mpd',
    stopAtSegments,
    extra: { concurrency: LIVE_TEST_CONCURRENCY }
  });
  return { resp, fetched, mpdPolls: () => mpdPolls };
}

test('live DASH that always lists two Periods records the live-edge one until a third appears (S4)', { timeout: LIVE_DASH_TEST_TIMEOUT_MS }, async () => {
  const opfs = installFakeOpfs();
  try {
    const { resp, fetched } = await recordMultiPeriodMpds('live-ssai', [
      buildMultiPeriodMpd([{ id: 'a', segments: 2 }, { id: 'b', segments: 2 }]),
      buildMultiPeriodMpd([{ id: 'a', segments: 2 }, { id: 'b', segments: 3 }]),
      buildMultiPeriodMpd([{ id: 'a', segments: 2 }, { id: 'b', segments: 4 }, { id: 'c', segments: 1 }])
    ]);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.MULTI_PERIOD);
    // Only the live-edge Period of the first poll is recorded, with its own init segment, and the
    // segments of that Period that arrive in the stopping poll are kept
    assert.deepEqual(fetched.filter((name) => /^[abc]_\d/.test(name)), ['b_1.m4s', 'b_2.m4s', 'b_3.m4s', 'b_4.m4s']);
    assert.equal(fetched.includes('init_b.mp4'), true);
    assert.equal(fetched.includes('init_a.mp4'), false);
    assert.equal(resp.byteLength, LIVE_DASH_TEST_VIDEO_INIT.byteLength + 4 * LIVE_DASH_TEST_SEGMENT.byteLength);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live DASH whose recorded Period leaves the manifest for a new one stops with the multi-period reason (S4)', { timeout: LIVE_DASH_TEST_TIMEOUT_MS }, async () => {
  const opfs = installFakeOpfs();
  try {
    const { resp, fetched } = await recordMultiPeriodMpds('live-period-swap', [
      buildMultiPeriodMpd([{ id: 'a', segments: 2 }]),
      buildMultiPeriodMpd([{ id: 'b', segments: 2 }])
    ]);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.MULTI_PERIOD);
    assert.deepEqual(fetched.filter((name) => /^[abc]_\d/.test(name)), ['a_1.m4s', 'a_2.m4s']);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live DASH keeps recording one Period while older Periods leave the manifest (S4)', { timeout: LIVE_DASH_TEST_TIMEOUT_MS }, async () => {
  const opfs = installFakeOpfs();
  try {
    const { resp, fetched, mpdPolls } = await recordMultiPeriodMpds('live-period-slide', [
      buildMultiPeriodMpd([{ id: 'a', segments: 1 }, { id: 'b', segments: 1 }]),
      buildMultiPeriodMpd([{ id: 'b', segments: 2 }]),
      buildMultiPeriodMpd([{ id: 'b', segments: 3 }])
    ], 3);
    assert.equal(resp.ok, true, resp.error);
    assert.ok(mpdPolls() >= 3);
    assert.deepEqual(fetched.filter((name) => /^[abc]_\d/.test(name)).slice(0, 3), ['b_1.m4s', 'b_2.m4s', 'b_3.m4s']);
    assert.equal(fetched.includes('a_1.m4s'), false);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('selectLiveDashPeriod picks the live-edge Period first and then only follows the recorded one (S4)', () => {
  const seg = (periodKey, periodIndex, name) => ({ url: `https://cdn.example.com/${name}`, duration: 2, byteRange: null, periodIndex, periodKey });
  const playlist = {
    segments: [seg('id:a', 0, 'a1'), seg('id:b', 1, 'b1')],
    initSegmentUrl: 'https://cdn.example.com/init_a.mp4',
    periodInits: [
      { periodIndex: 0, periodKey: 'id:a', initSegmentUrl: 'https://cdn.example.com/init_a.mp4' },
      { periodIndex: 1, periodKey: 'id:b', initSegmentUrl: 'https://cdn.example.com/init_b.mp4' }
    ]
  };
  const first = offscreenModule.selectLiveDashPeriod(playlist, null);
  assert.equal(first.recordedKey, 'id:b');
  assert.equal(first.newerPeriodSeen, false);
  assert.deepEqual(first.playlist.segments.map((s) => s.url.split('/').pop()), ['b1']);
  assert.equal(first.playlist.initSegmentUrl, 'https://cdn.example.com/init_b.mp4');
  // The index of the recorded Period shifts when the older one leaves: the key still matches
  const shifted = { segments: [seg('id:b', 0, 'b1'), seg('id:b', 0, 'b2')] };
  const later = offscreenModule.selectLiveDashPeriod(shifted, 'id:b');
  assert.equal(later.newerPeriodSeen, false);
  assert.equal(later.playlist.segments.length, 2);
  const newer = offscreenModule.selectLiveDashPeriod({ segments: [seg('id:b', 0, 'b2'), seg('id:c', 1, 'c1')] }, 'id:b');
  assert.equal(newer.newerPeriodSeen, true);
  assert.equal(newer.playlist.segments.length, 1);
});

test('live recording that hits the byte cap before any segment is spooled fails and removes its temp files', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 4, live: true, withAudio: false });
  const initSize = fixture.binaries['v_init.mp4'].byteLength;
  const opfs = installFakeOpfs();
  try {
    installRoutedFetch(fixture);
    const resp = await recordLiveForTest({
      requestId: 'live-cap-0',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY, maxBufferBytes: initSize + 10 }
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'STREAM_TOO_LARGE');
    assert.ok(opfs.stats.created.length >= 1);
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('cancelling a live recording mid-way removes every temp file', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 12, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  let segmentFetches = 0;
  try {
    installRoutedFetch({
      ...fixture,
      onBinary: async (suffix) => {
        if (suffix.endsWith('.m4s')) {
          segmentFetches += 1;
          if (segmentFetches === 7) {
            dispatchOffscreenMessage({
              target: 'offscreen',
              type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
              requestId: 'live-cancel-1'
            });
          }
        }
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-cancel-1',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
    assert.ok(opfs.stats.created.length >= 2, 'both track spools were created');
    assert.equal(opfs.files.size, 0);
    assert.equal(createdBlobs.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

const LIVE_TEST_FIRST_WINDOW = 2;

/**
 * Serves a live playlist whose window grows by one segment per served poll. `onRequest` runs before
 * every request (suffix, per-suffix attempt number, polls served so far) and may throw or return a
 * response to simulate a failure; it returns undefined to let the request through.
 * @returns {{ polls: () => number, fetches: Map<string, number> }}
 */
function installGrowingLiveFetch(fixture, { onRequest } = {}) {
  const totalSegments = Object.keys(fixture.binaries).filter((name) => /^v\d+\.m4s$/.test(name)).length;
  const fetches = new Map();
  let polls = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    const suffix = target.slice(target.lastIndexOf('/') + 1);
    const attempt = (fetches.get(suffix) || 0) + 1;
    fetches.set(suffix, attempt);
    if (onRequest) {
      const early = await onRequest({ suffix, attempt, polls });
      if (early) {
        return early;
      }
    }
    if (suffix === 'master.m3u8') {
      return textResponse(fixture.texts['master.m3u8']);
    }
    if (suffix === 'video.m3u8' || suffix === 'audio.m3u8') {
      const isVideo = suffix === 'video.m3u8';
      if (isVideo) {
        polls += 1;
      }
      const visible = Math.min(totalSegments, LIVE_TEST_FIRST_WINDOW + polls - 1);
      const prefix = isVideo ? 'v' : 'a';
      const segmentUris = Array.from({ length: visible }, (_, i) => `${prefix}${i + 1}.m4s`);
      return textResponse(buildMediaPlaylistText({ initUri: `${prefix}_init.mp4`, segmentUris, live: true }));
    }
    const bytes = fixture.binaries[suffix];
    if (!bytes) {
      throw new Error(`Unexpected fetch ${target}`);
    }
    return binaryResponse(bytes);
  };
  return { polls: () => polls, fetches };
}

function notFoundResponse() {
  return { ok: false, status: 404, headers: { get: () => null } };
}

/** Builds the VOD output of the first `count` segments of a fixture, the expected live result. */
async function buildVodBytesForTest(count, requestId, withAudio = false) {
  const vodFixture = buildFmp4Fixture({ segmentCount: count, live: false, withAudio });
  installRoutedFetch(vodFixture);
  const vodResp = await dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId,
    playlistUrl: vodFixture.entryUrl,
    originalUrl: vodFixture.entryUrl,
    concurrency: LIVE_TEST_CONCURRENCY
  });
  assert.equal(vodResp.ok, true, vodResp.error);
  return blobBytes(vodResp.blobUrl);
}

test('live recording survives a segment that fails once at a later poll with no duplicate and no gap', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(5, 'live-resilience-vod-1');
    const served = installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix, attempt }) => (suffix === 'v4.m4s' && attempt === 1 ? notFoundResponse() : undefined)
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-1',
      url: fixture.entryUrl,
      stopAtSegments: 5,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v4.m4s'), 2);
    assert.equal(served.fetches.get('v1.m4s'), 1);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording stops and saves what it has after three consecutive failed polls', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(2, 'live-resilience-vod-2');
    const served = installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix }) => (suffix === 'v3.m4s' ? notFoundResponse() : undefined)
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-2',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v3.m4s'), LIMITS.LIVE_RECORD_MAX_FAILED_POLLS);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
    await dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB, blobUrl: resp.blobUrl });
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording survives a playlist re-fetch that fails once after its retries', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(4, 'live-resilience-vod-3');
    let playlistFailures = 0;
    installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix, polls }) => {
        if (suffix === 'video.m3u8' && polls === 1 && playlistFailures < LIMITS.SEGMENT_FETCH_RETRIES + 1) {
          playlistFailures += 1;
          throw new TypeError('Failed to fetch');
        }
        return undefined;
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-3',
      url: fixture.entryUrl,
      stopAtSegments: 4,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(playlistFailures, LIMITS.SEGMENT_FETCH_RETRIES + 1);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording that turns encrypted at a later poll saves what was recorded', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(2, 'live-resilience-vod-4');
    installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix, polls }) => {
        if (suffix === 'video.m3u8' && polls >= 1) {
          return textResponse([
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-MEDIA-SEQUENCE:0',
            '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"',
            '#EXTINF:2.0,',
            'v1.m4s'
          ].join('\n'));
        }
        return undefined;
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-4',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording whose first poll fails with nothing recorded still throws and cleans up', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix }) => (/^v\d+\.m4s$/.test(suffix) ? notFoundResponse() : undefined)
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-5',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, false);
    assert.match(String(resp.error), /404/);
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('cancelling a live recording during a failing streak still cancels and removes every temp file', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix, attempt }) => {
        if (suffix !== 'v3.m4s') {
          return undefined;
        }
        if (attempt === 2) {
          dispatchOffscreenMessage({
            target: 'offscreen',
            type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
            requestId: 'live-resilience-6'
          });
        }
        return notFoundResponse();
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-6',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
    assert.equal(opfs.files.size, 0);
    assert.equal(createdBlobs.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live DASH SegmentTemplate @duration recording records the newly exposed segments once and in order', async () => {
  const availabilityStartMs = Date.parse('2026-01-01T00:00:00Z');
  const firstPollMs = availabilityStartMs + 100000;
  // Elapsed 100 s with 2 s segments: numbers 36..47 are exposed, then 48..50 six seconds later.
  const firstNumbers = Array.from({ length: 12 }, (_, i) => 36 + i);
  const allNumbers = Array.from({ length: 15 }, (_, i) => 36 + i);
  const init = makeFmp4Init(1);
  const mpdText = `<MPD type="dynamic" availabilityStartTime="2026-01-01T00:00:00Z">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="1280" height="720">
          <SegmentTemplate timescale="1" duration="2" media="v-$Number$.m4s" initialization="init.mp4"/>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;
  let clockMs = firstPollMs;
  let mpdFetches = 0;
  const segmentFetches = [];
  const segmentBytes = new Map(allNumbers.map((n) => [n, makePaddedMediaChunk(1, n, LIVE_TEST_SEGMENT_PAD_BYTES)]));
  const prevNow = Date.now;
  const opfs = installFakeOpfs();
  try {
    Date.now = () => clockMs;
    globalThis.fetch = async (url) => {
      const suffix = String(url).slice(String(url).lastIndexOf('/') + 1);
      if (suffix === 'stream.mpd') {
        mpdFetches += 1;
        if (mpdFetches === 2) {
          clockMs = firstPollMs + 6000;
        }
        return textResponse(mpdText);
      }
      if (suffix === 'init.mp4') {
        return binaryResponse(init);
      }
      const number = Number(/^v-(\d+)\.m4s$/.exec(suffix)[1]);
      segmentFetches.push(number);
      return binaryResponse(segmentBytes.get(number));
    };
    const resp = await recordLiveForTest({
      requestId: 'live-dash-template-1',
      url: 'https://cdn.example.com/live/stream.mpd',
      stopAtSegments: allNumbers.length,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.deepEqual(segmentFetches.slice(0, firstNumbers.length), firstNumbers);
    assert.deepEqual(segmentFetches, allNumbers);
    const expectedBytes = init.byteLength + allNumbers.reduce((sum, n) => sum + segmentBytes.get(n).byteLength, 0);
    assert.equal(resp.byteLength, expectedBytes);
  } finally {
    Date.now = prevNow;
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording resets the failed poll counter after a successful poll', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 8, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(7, 'live-resilience-vod-8');
    const served = installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix, attempt }) => {
        const failFirst = suffix === 'v3.m4s' && attempt === 1;
        const failNext = suffix === 'v5.m4s' && attempt <= 2;
        return failFirst || failNext ? notFoundResponse() : undefined;
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-8',
      url: fixture.entryUrl,
      stopAtSegments: 6,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v5.m4s'), 3);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording retries a failed audio batch after its video batch was spooled without duplicates', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(5, 'live-resilience-vod-9', true);
    const served = installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix, attempt }) => (suffix === 'a4.m4s' && attempt === 1 ? notFoundResponse() : undefined)
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-9',
      url: fixture.entryUrl,
      stopAtSegments: 5,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v4.m4s'), 1);
    assert.equal(served.fetches.get('a4.m4s'), 2);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('pressing Stop during a failing streak saves what was recorded without waiting for more polls', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(2, 'live-resilience-vod-10');
    const served = installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix, attempt }) => {
        if (suffix !== 'v3.m4s') {
          return undefined;
        }
        if (attempt === 2) {
          dispatchOffscreenMessage({
            target: 'offscreen',
            type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
            requestId: 'live-resilience-10'
          });
        }
        return notFoundResponse();
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-10',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v3.m4s'), 2);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('a spool write failure at a later poll fails the recording and removes every temp file', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  let diskFull = false;
  opfs.stats.failWrite = () => diskFull;
  try {
    installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix }) => {
        if (suffix === 'v3.m4s') {
          diskFull = true;
        }
        return undefined;
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-11',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'FAKE_WRITE_FAILED');
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('an unknown error at a later poll saves what was recorded at once with no further fetch', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(2, 'live-resilience-vod-12');
    const served = installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix }) => {
        if (suffix === 'v3.m4s') {
          throw new RangeError('UNEXPECTED_FAILURE');
        }
        return undefined;
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-12',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.polls(), 2);
    assert.equal(served.fetches.has('v4.m4s'), false);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live DASH recording stops without queuing the segment list of an MPD that turned static', async () => {
  const vInit = new Uint8Array([...buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x35])]), ...buildIsoBox('moov', [new Uint8Array(12)])]);
  const seg1 = buildIsoBox('mdat', [new Uint8Array([1, 2, 3])]);
  const buildMpd = (type, segmentCount) => `
    <MPD type="${type}">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v720" bandwidth="1500000" width="1280" height="720">
            <SegmentList>
              <Initialization sourceURL="init.mp4"/>
              ${Array.from({ length: segmentCount }, (_, i) => `<SegmentURL media="dash_${i + 1}.m4s"/>`).join('')}
            </SegmentList>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
  let mpdPolls = 0;
  const fetched = [];
  const opfs = installFakeOpfs();
  try {
    globalThis.fetch = async (url) => {
      const suffix = String(url).slice(String(url).lastIndexOf('/') + 1);
      fetched.push(suffix);
      if (suffix === 'live.mpd') {
        mpdPolls += 1;
        return textResponse(mpdPolls === 1 ? buildMpd('dynamic', 1) : buildMpd('static', 3));
      }
      if (suffix === 'init.mp4') {
        return binaryResponse(vInit);
      }
      return binaryResponse(seg1);
    };
    const resp = await recordLiveForTest({
      requestId: 'live-resilience-7',
      url: 'https://cdn.example.com/dash/live.mpd',
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(mpdPolls, 2);
    assert.deepEqual(fetched.filter((name) => name.startsWith('dash_')), ['dash_1.m4s']);
    assert.equal(resp.byteLength, vInit.byteLength + seg1.byteLength);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('an error while registering the finished recording removes the output and the raw temp files', async () => {
  for (const withAudio of [true, false]) {
    const fixture = buildFmp4Fixture({ segmentCount: 4, live: true, withAudio });
    const opfs = installFakeOpfs();
    const prevCreate = URL.createObjectURL;
    URL.createObjectURL = () => {
      throw new Error('FAKE_BLOB_URL_FAILURE');
    };
    try {
      installRoutedFetch(fixture);
      const resp = await recordLiveForTest({
        requestId: `live-register-err-${withAudio}`,
        url: fixture.entryUrl,
        stopAtSegments: 4,
        extra: { concurrency: LIVE_TEST_CONCURRENCY }
      });
      assert.equal(resp.ok, false);
      assert.equal(resp.error, 'FAKE_BLOB_URL_FAILURE');
      assert.ok(opfs.stats.created.length >= 1);
      assert.equal(opfs.files.size, 0);
    } finally {
      URL.createObjectURL = prevCreate;
      globalThis.fetch = prevFetch;
      opfs.restore();
    }
  }
});

test('live recording falls back to the raw video bytes when the muxed output cannot be written', async () => {
  const segmentCount = 4;
  const fixture = buildFmp4Fixture({ segmentCount, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  opfs.stats.failWrite = (name) => name.includes('_out_');
  try {
    installRoutedFetch(fixture);
    const resp = await recordLiveForTest({
      requestId: 'live-fallback-1',
      url: fixture.entryUrl,
      stopAtSegments: segmentCount,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    const initSize = fixture.binaries['v_init.mp4'].byteLength;
    const segmentSize = fixture.binaries['v1.m4s'].byteLength;
    assert.equal(resp.byteLength, initSize + segmentCount * segmentSize);
    assert.equal(countTracksInInit(await blobBytes(resp.blobUrl)), 1);
    // Output and audio files are gone; the raw video file is the output until revoked
    assert.equal(opfs.files.size, 1);
    await dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB, blobUrl: resp.blobUrl });
    assert.equal(opfs.files.size, 0);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('a Stop sent before the first segment batch lands still saves that batch', async () => {
  const segmentCount = 6;
  const fixture = buildFmp4Fixture({ segmentCount, live: true, withAudio: false });
  const initSize = fixture.binaries['v_init.mp4'].byteLength;
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  try {
    installRoutedFetch({
      ...fixture,
      onBinary: async (suffix) => {
        if (suffix === 'v_init.mp4') {
          dispatchOffscreenMessage({
            target: 'offscreen',
            type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
            requestId: 'live-early-stop'
          });
        }
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-early-stop',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    // Exactly the first batch of `concurrency` segments is kept
    assert.equal(resp.byteLength, initSize + LIVE_TEST_CONCURRENCY * segmentSize);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

function makeSounFmp4Init(trackId) {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x6d])]);
  const mvhdPayload = makeFullBoxPayload(0, 96);
  new DataView(mvhdPayload.buffer).setUint32(96, trackId + 1, false);
  const tkhdPayload = makeFullBoxPayload(0, 80);
  new DataView(tkhdPayload.buffer).setUint32(12, trackId, false);
  const hdlrPayload = makeFullBoxPayload(0, 20);
  for (let i = 0; i < 4; i += 1) {
    hdlrPayload[8 + i] = 'soun'.charCodeAt(i);
  }
  const trexPayload = makeFullBoxPayload(0, 20);
  new DataView(trexPayload.buffer).setUint32(4, trackId, false);
  const moov = buildIsoBox('moov', [
    buildIsoBox('mvhd', [mvhdPayload]),
    buildIsoBox('trak', [buildIsoBox('tkhd', [tkhdPayload]), buildIsoBox('mdia', [buildIsoBox('hdlr', [hdlrPayload])])]),
    buildIsoBox('mvex', [buildIsoBox('trex', [trexPayload])])
  ]);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  return out;
}

function installTsLiveFixture(segmentCount) {
  const videoUris = Array.from({ length: segmentCount }, (_, i) => `t${i + 1}.ts`);
  const audioUris = Array.from({ length: segmentCount }, (_, i) => `s${i + 1}.ts`);
  const binaries = {};
  videoUris.forEach((uri, i) => {
    binaries[uri] = new Uint8Array([0x40 + i, 0x47, 0, 1]);
  });
  audioUris.forEach((uri, i) => {
    binaries[uri] = new Uint8Array([0x60 + i, 0x47, 0, 1]);
  });
  installRoutedFetch({
    texts: {
      'master.m3u8': LIVE_TEST_MASTER_TEXT,
      'video.m3u8': buildMediaPlaylistText({ initUri: '', segmentUris: videoUris, live: true }),
      'audio.m3u8': buildMediaPlaylistText({ initUri: '', segmentUris: audioUris, live: true })
    },
    binaries
  });
  return 'https://cdn.example.com/live/master.m3u8';
}

test('live TS video that already carries audio falls back to video-only instead of a third track', async () => {
  const prevMux = globalThis.muxjs;
  const soundInit = makeSounFmp4Init(1);
  class EmbeddedAudioTransmuxer {
    constructor() {
      this.handlers = [];
      this.pending = [];
    }
    on(event, fn) {
      if (event === 'data') {
        this.handlers.push(fn);
      }
    }
    push(chunk) {
      this.pending.push(chunk[0]);
    }
    flush() {
      for (const marker of this.pending) {
        for (const fn of this.handlers) {
          fn({ initSegment: soundInit, data: makeMediaChunk(1, marker) });
        }
      }
      this.pending = [];
    }
    endTimeline() {}
  }
  globalThis.muxjs = { Transmuxer: EmbeddedAudioTransmuxer };
  const opfs = installFakeOpfs();
  try {
    const entryUrl = installTsLiveFixture(3);
    const resp = await recordLiveForTest({ requestId: 'live-ts-embedded-audio', url: entryUrl, stopAtSegments: 3 });
    assert.equal(resp.ok, true, resp.error);
    const out = await blobBytes(resp.blobUrl);
    assert.equal(countTracksInInit(out), 1);
    assert.equal(hasAudioTrackInInit(out), true);
    assert.equal(out.byteLength, soundInit.byteLength + 3 * makeMediaChunk(1, 0x40).byteLength);
  } finally {
    globalThis.muxjs = prevMux;
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('without OPFS a failed dual TS attempt surfaces its own error, not the consumed-reader error', async () => {
  const prevMux = globalThis.muxjs;
  class SilentTransmuxer {
    on() {}
    push() {}
    flush() {}
    endTimeline() {}
  }
  globalThis.muxjs = { Transmuxer: SilentTransmuxer };
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis.navigator, 'storage');
  Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: undefined });
  try {
    const entryUrl = installTsLiveFixture(3);
    const resp = await recordLiveForTest({ requestId: 'live-mem-consumed', url: entryUrl, stopAtSegments: 3 });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'HLS_EMPTY');
  } finally {
    if (prevStorage) {
      Object.defineProperty(globalThis.navigator, 'storage', prevStorage);
    } else {
      delete globalThis.navigator.storage;
    }
    globalThis.muxjs = prevMux;
    globalThis.fetch = prevFetch;
  }
});

function installSimpleHlsFetch() {
  const fullData = new Uint8Array(40);
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MAP:URI="combined.mp4",BYTERANGE="20@0"',
          '#EXTINF:2.0,',
          '#EXT-X-BYTERANGE:20@20',
          'combined.mp4',
          '#EXT-X-ENDLIST'
        ].join('\n')
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => String(fullData.byteLength) },
      arrayBuffer: async () => fullData.slice().buffer
    };
  };
}

function buildSimpleHlsViaModule(requestId) {
  return new Promise((resolve) => {
    offscreenModule.dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId,
      playlistUrl: 'https://cdn.example.com/hls/sink.m3u8',
      originalUrl: 'https://cdn.example.com/hls/sink.m3u8',
      concurrency: 1
    }, {}, resolve);
  });
}

test('initOffscreenRuntime returns the same cached promise', async () => {
  const first = offscreenModule.initOffscreenRuntime();
  const second = offscreenModule.initOffscreenRuntime();
  assert.equal(first, second);
  await first;
});

test('dispatchOffscreenMessage answers GET_ACTIVE_BUILDS synchronously', () => {
  let response = null;
  const handled = offscreenModule.dispatchOffscreenMessage(
    { target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS },
    {},
    (resp) => { response = resp; }
  );
  assert.equal(handled, false);
  assert.equal(response.ok, true);
  assert.equal(response.activeCount, 0);
});

test('dispatchOffscreenMessage ignores messages not targeted at offscreen', () => {
  let called = false;
  const handled = offscreenModule.dispatchOffscreenMessage(
    { type: MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS },
    {},
    () => { called = true; }
  );
  assert.equal(handled, false);
  assert.equal(called, false);
});

test('dispatchOffscreenMessage handles async message types by returning true', async () => {
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  const result = await new Promise((resolve) => {
    const handled = offscreenModule.dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB,
      requestId: 'sub-async-test',
      subtitleUrl: 'https://cdn.example.com/sub.vtt',
      subtitleFormat: 'vtt'
    }, {}, (resp) => resolve({ handled, resp }));
  });
  assert.equal(result.handled, true);
  assert.equal(result.resp.ok, false);
});

test('local message sink receives progress while runtime.sendMessage still does', async () => {
  installSimpleHlsFetch();
  const runtimeMessages = [];
  const sinkMessages = [];
  const prevSend = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    runtimeMessages.push(msg);
    return { ok: true };
  };
  offscreenModule.setLocalMessageSink((msg) => sinkMessages.push(msg));
  try {
    const resp = await buildSimpleHlsViaModule('sink-test');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resp.ok, true);
    const progressRuntime = runtimeMessages.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS);
    assert.ok(progressRuntime.length > 0);
    assert.deepEqual(sinkMessages, progressRuntime);
  } finally {
    offscreenModule.setLocalMessageSink(null);
    globalThis.chrome.runtime.sendMessage = prevSend;
  }
});

test('clearing the local message sink stops delivery', async () => {
  installSimpleHlsFetch();
  const sinkMessages = [];
  offscreenModule.setLocalMessageSink((msg) => sinkMessages.push(msg));
  offscreenModule.setLocalMessageSink(null);
  const resp = await buildSimpleHlsViaModule('sink-cleared-test');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resp.ok, true);
  assert.equal(sinkMessages.length, 0);
});

test('a throwing local message sink does not break the build', async () => {
  installSimpleHlsFetch();
  let calls = 0;
  offscreenModule.setLocalMessageSink(() => {
    calls += 1;
    throw new Error('sink failure');
  });
  try {
    const resp = await buildSimpleHlsViaModule('sink-throws-test');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resp.ok, true);
    assert.ok(calls > 0);
  } finally {
    offscreenModule.setLocalMessageSink(null);
  }
});

/* ------------------------------------------------------------ MSE capture to animated export */

const MSE_ANIM_TAB_ID = 41;
const MSE_ANIM_OTHER_TAB_ID = 42;
const MSE_ANIM_KEY_FLAGS = 0x02000000;
const MSE_ANIM_BASE_TFDT = 120000;
const MSE_ANIM_WEBM_BASE_MS = 5000;
const MSE_ANIM_FRAGMENT_COUNT = 6;
const MSE_ANIM_VIDEO_MIME = 'video/mp4; codecs="avc1.64001f,mp4a.40.2"';
const MSE_ANIM_PROBED_MIME = 'video/mp4; codecs="avc1.64001f"';
const MSE_ANIM_WEBM_MIME = 'video/webm; codecs="vp8"';
const MSE_ANIM_URL = 'mse://capture/1';
const ID_CLUSTER = 0x1f43b675;
const ID_SEGMENT = 0x18538067;

function mseU32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function mseU64(value) {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(value / 0x100000000), false);
  view.setUint32(4, value % 0x100000000, false);
  return out;
}

function mseAscii(text) {
  return new Uint8Array([...text].map((ch) => ch.charCodeAt(0)));
}

function mseConcat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

function mseFullBox(type, version, flags, fields) {
  const header = new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return buildIsoBox(type, [header, ...fields]);
}

/** Minimal fMP4 init: ftyp + moov with one video trak (timescale 1000) and its trex. */
function makeMseAnimFmp4Init({ sampleEntryType = 'avc1' } = {}) {
  const ftyp = buildIsoBox('ftyp', [mseAscii('isom'), mseU32(0), mseAscii('isomiso6')]);
  const mvhd = mseFullBox('mvhd', 0, 0, [mseU32(1), mseU32(2), mseU32(1000), mseU32(600000), new Uint8Array(80)]);
  const tkhd = mseFullBox('tkhd', 0, 3, [mseU32(1), mseU32(2), mseU32(1), mseU32(0), mseU32(600000), new Uint8Array(60)]);
  const mdhd = mseFullBox('mdhd', 0, 0, [mseU32(1), mseU32(2), mseU32(1000), mseU32(600000), mseU32(0)]);
  const hdlr = mseFullBox('hdlr', 0, 0, [mseU32(0), mseAscii('vide'), new Uint8Array(12), new Uint8Array([0])]);
  const stsd = mseFullBox('stsd', 0, 0, [mseU32(1), buildIsoBox(sampleEntryType, [new Uint8Array(78)])]);
  const trak = buildIsoBox('trak', [
    tkhd,
    buildIsoBox('mdia', [mdhd, hdlr, buildIsoBox('minf', [buildIsoBox('stbl', [stsd])])])
  ]);
  const mvex = buildIsoBox('mvex', [mseFullBox('trex', 0, 0, [mseU32(1), mseU32(1), mseU32(0), mseU32(0), mseU32(0)])]);
  return mseConcat([ftyp, buildIsoBox('moov', [mvhd, trak, mvex])]);
}

/** One 1 s fMP4 fragment (two 500 ms key samples) whose mdat is filled with `marker`. */
function makeMseAnimFmp4Fragment(index) {
  const tfhd = mseFullBox('tfhd', 0, 0x020000, [mseU32(1)]);
  const tfdt = mseFullBox('tfdt', 1, 0, [mseU64(MSE_ANIM_BASE_TFDT + (index * 1000))]);
  const trunFlags = 0x000001 | 0x000004 | 0x000100 | 0x000200;
  const trun = mseFullBox('trun', 0, trunFlags, [
    mseU32(2), mseU32(0), mseU32(MSE_ANIM_KEY_FLAGS), mseU32(500), mseU32(8), mseU32(500), mseU32(8)
  ]);
  const moof = buildIsoBox('moof', [mseFullBox('mfhd', 0, 0, [mseU32(index + 1)]), buildIsoBox('traf', [tfhd, tfdt, trun])]);
  return mseConcat([moof, buildIsoBox('mdat', [new Uint8Array(16).fill(index)])]);
}

function makeMseAnimFmp4Chunks(options) {
  return [
    makeMseAnimFmp4Init(options),
    ...Array.from({ length: MSE_ANIM_FRAGMENT_COUNT }, (_, index) => makeMseAnimFmp4Fragment(index))
  ];
}

/** Minimal WebM capture: one VP8 track and 1 s clusters with four blocks 250 ms apart. */
function makeMseAnimWebmChunks() {
  const ebmlHeader = buildEbmlElement(0x1a45dfa3, [
    buildEbmlElement(0x4286, [new Uint8Array([1])]),
    buildEbmlElement(0x4282, [mseAscii('webm')])
  ]);
  const duration = new Uint8Array(8);
  new DataView(duration.buffer).setFloat64(0, 600000, false);
  const info = buildEbmlElement(0x1549a966, [
    buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])]),
    buildEbmlElement(0x4489, [duration])
  ]);
  const tracks = buildEbmlElement(0x1654ae6b, [buildEbmlElement(0xae, [
    buildEbmlElement(0xd7, [new Uint8Array([1])]),
    buildEbmlElement(0x83, [new Uint8Array([1])]),
    buildEbmlElement(0x86, [mseAscii('V_VP8')])
  ])]);
  const clusters = Array.from({ length: MSE_ANIM_FRAGMENT_COUNT }, (_, index) => {
    const timestamp = MSE_ANIM_WEBM_BASE_MS + (index * 1000);
    const blocks = [0, 250, 500, 750].map((relative, blockIndex) => {
      const header = new Uint8Array(4);
      header[0] = 0x81;
      new DataView(header.buffer).setInt16(1, relative, false);
      header[3] = blockIndex === 0 ? 0x80 : 0x00;
      return buildEbmlElement(0xa3, [header, new Uint8Array([index, index])]);
    });
    return buildEbmlElement(ID_CLUSTER, [
      buildEbmlElement(0xe7, [new Uint8Array([(timestamp >> 8) & 0xff, timestamp & 0xff])]),
      ...blocks
    ]);
  });
  const segment = buildEbmlElement(ID_SEGMENT, [info, tracks, ...clusters]);
  // Split the Segment like successive MSE appends: header + init first, then each cluster.
  const segmentBytes = mseConcat([ebmlHeader, segment]);
  const clusterBytes = clusters.reduce((sum, cluster) => sum + cluster.byteLength, 0);
  const initEnd = segmentBytes.byteLength - clusterBytes;
  const chunks = [segmentBytes.slice(0, initEnd)];
  let cursor = initEnd;
  for (const cluster of clusters) {
    chunks.push(segmentBytes.slice(cursor, cursor + cluster.byteLength));
    cursor += cluster.byteLength;
  }
  return chunks;
}

function senderForTab(tabId) {
  return typeof tabId === 'number' ? { tab: { id: tabId }, url: 'https://video.example.com/watch' } : {};
}

function sendToOffscreen(msg, sender = {}) {
  return new Promise((resolve) => {
    offscreenModule.dispatchOffscreenMessage({ target: 'offscreen', ...msg }, sender, resolve);
  });
}

function getActiveBuildCount() {
  let count = -1;
  offscreenModule.dispatchOffscreenMessage(
    { target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_GET_ACTIVE_BUILDS },
    {},
    (resp) => { count = resp.activeCount; }
  );
  return count;
}

async function appendMseChunks(requestId, chunks, { tabId = MSE_ANIM_TAB_ID, track = 'video' } = {}) {
  for (const chunk of chunks) {
    const resp = await sendToOffscreen({
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
      action: 'append',
      requestId,
      track,
      chunkBase64: Buffer.from(chunk).toString('base64')
    }, senderForTab(tabId));
    assert.equal(resp.ok, true, resp.error);
  }
}

function finalizeVideoOnly(requestId, { tabId = MSE_ANIM_TAB_ID, videoMime = MSE_ANIM_VIDEO_MIME } = {}) {
  return sendToOffscreen({
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'finalize',
    requestId,
    videoOnly: true,
    audioOnly: false,
    videoMime,
    audioMime: ''
  }, senderForTab(tabId));
}

async function stageMseCapture(requestId, chunks = makeMseAnimFmp4Chunks(), options = {}) {
  await appendMseChunks(requestId, chunks, options);
  const resp = await finalizeVideoOnly(requestId, options);
  assert.equal(resp.ok, true, resp.error);
  assert.equal(resp.staged, true);
  return resp;
}

function convertStagedCapture(requestId, extra = {}) {
  return sendToOffscreen({
    type: MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED,
    requestId,
    targetUrl: MSE_ANIM_URL,
    mseSourceRequestId: requestId,
    mseSourceTabId: MSE_ANIM_TAB_ID,
    codecMime: MSE_ANIM_VIDEO_MIME,
    presetId: 'gif',
    fitMode: 'contain',
    ...extra
  });
}

/**
 * Installs a fake DOM whose <video> elements answer canPlayType with `canPlay`, decode any source
 * at `durationSec` and record the Blob they were given plus their seek targets. When `loadGate`
 * is given, a source only finishes loading once that promise resolves.
 */
function installMseAnimDom({ canPlay = 'maybe', durationSec = 3, loadGate = null } = {}) {
  const previous = globalThis.document;
  const state = { canPlayQueries: [], sourceBlobs: [], seekTargets: [] };
  globalThis.document = {
    createElement: (tag) => {
      if (tag !== 'video') {
        const canvas = { width: 0, height: 0 };
        canvas.getContext = () => ({
          clearRect: () => {},
          drawImage: () => {},
          getImageData: () => ({ data: new Uint8ClampedArray(canvas.width * canvas.height * 4) })
        });
        return canvas;
      }
      const listeners = {};
      let currentTime = 0;
      return {
        duration: durationSec,
        videoWidth: 64,
        videoHeight: 48,
        canPlayType: (mime) => {
          state.canPlayQueries.push(mime);
          return canPlay;
        },
        addEventListener: (name, fn) => { listeners[name] = fn; },
        removeEventListener: (name) => { delete listeners[name]; },
        removeAttribute: () => {},
        pause: () => {},
        load: () => {},
        get currentTime() { return currentTime; },
        set currentTime(value) {
          currentTime = value;
          state.seekTargets.push(value);
          queueMicrotask(() => { if (listeners.seeked) { listeners.seeked(); } });
        },
        set src(value) {
          state.sourceBlobs.push(createdBlobs.get(value));
          const fireLoaded = () => { if (listeners.loadeddata) { listeners.loadeddata(); } };
          if (loadGate) {
            loadGate.then(fireLoaded);
          } else {
            queueMicrotask(fireLoaded);
          }
        }
      };
    }
  };
  state.restore = () => {
    globalThis.document = previous;
  };
  return state;
}

async function assertGifResponse(resp) {
  assert.equal(resp.ok, true, resp.error);
  assert.equal(resp.outputExtension, 'gif');
  assert.equal(resp.presetId, 'gif');
  assert.equal(resp.underLimit, true);
  const output = createdBlobs.get(resp.blobUrl);
  assert.equal(output.type, 'image/gif');
  const head = new Uint8Array(await output.arrayBuffer()).slice(0, 4);
  assert.equal(String.fromCharCode(...head), 'GIF8');
  assert.equal(resp.byteLength, output.size);
}

test('finalize with videoOnly stages the video chunks without creating a Blob URL and counts as active', async () => {
  const baseline = getActiveBuildCount();
  const chunks = makeMseAnimFmp4Chunks();
  await appendMseChunks('mse-anim-stage', chunks);
  const blobsBefore = createdBlobs.size;
  const resp = await finalizeVideoOnly('mse-anim-stage');
  assert.deepEqual(resp, {
    ok: true,
    staged: true,
    byteLength: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  });
  assert.equal(createdBlobs.size, blobsBefore, 'no Blob URL for a staged capture');
  assert.equal(getActiveBuildCount(), baseline + 1);

  await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId: 'mse-anim-stage' });
  assert.equal(getActiveBuildCount(), baseline);
});

test('finalize with videoOnly and no video chunks answers ANIMATED_SOURCE_UNAVAILABLE', async () => {
  const empty = await finalizeVideoOnly('mse-anim-empty');
  assert.deepEqual(empty, { ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' });

  await appendMseChunks('mse-anim-audio-only', [new Uint8Array([1, 2, 3])], { track: 'audio' });
  const audioOnly = await finalizeVideoOnly('mse-anim-audio-only');
  assert.deepEqual(audioOnly, { ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' });
});

test('finalize with videoOnly from another tab is refused', async () => {
  const baseline = getActiveBuildCount();
  await appendMseChunks('mse-anim-owner', makeMseAnimFmp4Chunks());
  const resp = await finalizeVideoOnly('mse-anim-owner', { tabId: MSE_ANIM_OTHER_TAB_ID });
  assert.deepEqual(resp, { ok: false, error: 'FORBIDDEN_SENDER' });

  const abort = await sendToOffscreen({
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'abort',
    requestId: 'mse-anim-owner'
  }, senderForTab(MSE_ANIM_TAB_ID));
  assert.equal(abort.ok, true);
  assert.equal(getActiveBuildCount(), baseline);
});

function abortMseCapture(requestId, tabId) {
  return sendToOffscreen({
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
    action: 'abort',
    requestId
  }, senderForTab(tabId));
}

test('a bridge abort after finalize drops the staged capture of the same tab', async () => {
  const dom = installMseAnimDom();
  try {
    const baseline = getActiveBuildCount();
    await stageMseCapture('mse-anim-abort-staged');
    assert.equal(getActiveBuildCount(), baseline + 1);

    const abort = await abortMseCapture('mse-anim-abort-staged', MSE_ANIM_TAB_ID);
    assert.deepEqual(abort, { ok: true });
    assert.equal(getActiveBuildCount(), baseline, 'staged entry dropped by the abort');
    const resp = await convertStagedCapture('mse-anim-abort-staged');
    assert.deepEqual(resp, { ok: false, error: 'MSE_NOT_FOUND' });
    assert.equal(dom.sourceBlobs.length, 0);
  } finally {
    dom.restore();
  }
});

test('a bridge abort from another tab keeps the staged capture', async () => {
  const dom = installMseAnimDom({ durationSec: 1 });
  try {
    const baseline = getActiveBuildCount();
    await stageMseCapture('mse-anim-abort-foreign');

    const foreign = await abortMseCapture('mse-anim-abort-foreign', MSE_ANIM_OTHER_TAB_ID);
    assert.deepEqual(foreign, { ok: false, error: 'FORBIDDEN_SENDER' });
    assert.equal(getActiveBuildCount(), baseline + 1, 'staged entry kept');

    const resp = await convertStagedCapture('mse-anim-abort-foreign');
    await assertGifResponse(resp);
    assert.equal(getActiveBuildCount(), baseline);
  } finally {
    dom.restore();
  }
});

test('a staged fMP4 capture converts to a GIF from the trimmed, rebased window and is consumed', async () => {
  const dom = installMseAnimDom({ durationSec: 3 });
  const progress = [];
  const prevSend = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && msg.requestId === 'mse-anim-mp4') {
      progress.push(msg);
    }
    return { ok: true };
  };
  try {
    const baseline = getActiveBuildCount();
    await stageMseCapture('mse-anim-mp4');
    const resp = await convertStagedCapture('mse-anim-mp4', { startSec: 2.5, durationSec: 2 });
    await assertGifResponse(resp);
    assert.equal(getActiveBuildCount(), baseline, 'staged entry consumed and controller released');

    assert.deepEqual(dom.canPlayQueries, [MSE_ANIM_PROBED_MIME]);
    assert.equal(dom.sourceBlobs.length, 1);
    const source = dom.sourceBlobs[0];
    assert.equal(source.type, 'video/mp4');
    const bytes = new Uint8Array(await source.arrayBuffer());
    const top = parseIsoBoxes(bytes);
    assert.deepEqual(top.map((box) => box.type), ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat']);
    // Window [2.5, 4.5] keeps the fragments starting at 2, 3 and 4 s, rebased to 0.
    const tfdts = top.filter((box) => box.type === 'moof').map((moof) => {
      const traf = parseIsoBoxes(moof.data, 8).find((box) => box.type === 'traf');
      const tfdt = parseIsoBoxes(traf.data, 8).find((box) => box.type === 'tfdt');
      const view = new DataView(tfdt.data.buffer, tfdt.data.byteOffset, tfdt.data.byteLength);
      return (view.getUint32(12) * 0x100000000) + view.getUint32(16);
    });
    assert.deepEqual(tfdts, [0, 1000, 2000]);
    assert.deepEqual(top.filter((box) => box.type === 'mdat').map((box) => box.data[8]), [2, 3, 4]);
    // startSec 2.5 falls 0.5 s into the first kept fragment.
    assert.equal(dom.seekTargets[0], 0.5);

    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(progress.length > 2, 'decode and encode progress emitted');
    assert.ok(progress.every((msg) => msg.url === MSE_ANIM_URL));
    const total = progress[0].total;
    assert.ok(progress.every((msg) => msg.total === total), 'stable total');
    progress.forEach((msg, index) => {
      assert.equal(msg.done, index + 1, 'progress is monotonic, one step at a time');
    });
    assert.ok(progress.at(-1).done <= total);

    const again = await convertStagedCapture('mse-anim-mp4', { startSec: 2.5, durationSec: 2 });
    assert.deepEqual(again, { ok: false, error: 'MSE_NOT_FOUND' });
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSend;
    dom.restore();
  }
});

test('a staged WebM capture converts to a GIF from the trimmed, rebased clusters', async () => {
  const dom = installMseAnimDom({ durationSec: 2 });
  try {
    await stageMseCapture('mse-anim-webm', makeMseAnimWebmChunks(), { videoMime: MSE_ANIM_WEBM_MIME });
    const resp = await convertStagedCapture('mse-anim-webm', {
      codecMime: MSE_ANIM_WEBM_MIME,
      startSec: 1,
      durationSec: 2
    });
    await assertGifResponse(resp);
    assert.deepEqual(dom.canPlayQueries, [MSE_ANIM_WEBM_MIME]);

    const source = dom.sourceBlobs[0];
    assert.equal(source.type, 'video/webm');
    const bytes = new Uint8Array(await source.arrayBuffer());
    const top = parseEbmlElements(bytes);
    const segment = top.find((el) => el.id === ID_SEGMENT);
    assert.equal(segment.end, bytes.byteLength);
    const clusters = parseEbmlElements(bytes, segment.dataStart, segment.end).filter((el) => el.id === ID_CLUSTER);
    // Window [1, 3] keeps the clusters starting at 1 and 2 s, rebased to 0 ms and 1000 ms.
    const summary = clusters.map((cluster) => {
      const children = parseEbmlElements(bytes, cluster.dataStart, cluster.end);
      const timestamp = children.find((el) => el.id === 0xe7);
      const block = children.find((el) => el.id === 0xa3);
      return { timestamp: readUintPayload(timestamp.data, 0, timestamp.data.byteLength), marker: block.data.at(-1) };
    });
    assert.deepEqual(summary, [{ timestamp: 0, marker: 1 }, { timestamp: 1000, marker: 2 }]);
    // startSec falls on the first kept cluster, so the first frame (t = 0) needs no seek and the
    // next seek lands one frame step later: 2 s window sampled at 12 fps.
    assert.ok(Math.abs(dom.seekTargets[0] - (1 / 12)) < 1e-9, `first seek ${dom.seekTargets[0]}`);
  } finally {
    dom.restore();
  }
});

test('converting a staged capture for another tab is refused and the entry is dropped', async () => {
  const dom = installMseAnimDom();
  try {
    const baseline = getActiveBuildCount();
    await stageMseCapture('mse-anim-tab');
    const wrongTab = await convertStagedCapture('mse-anim-tab', { mseSourceTabId: MSE_ANIM_OTHER_TAB_ID });
    assert.deepEqual(wrongTab, { ok: false, error: 'FORBIDDEN_SENDER' });
    assert.equal(getActiveBuildCount(), baseline);
    const rightTab = await convertStagedCapture('mse-anim-tab');
    assert.deepEqual(rightTab, { ok: false, error: 'MSE_NOT_FOUND' });
    assert.equal(dom.sourceBlobs.length, 0);
  } finally {
    dom.restore();
  }
});

test('a codec the runtime cannot play answers ANIMATED_SOURCE_UNAVAILABLE before decoding', async () => {
  const dom = installMseAnimDom({ canPlay: '' });
  try {
    const baseline = getActiveBuildCount();
    await stageMseCapture('mse-anim-codec');
    const resp = await convertStagedCapture('mse-anim-codec');
    assert.deepEqual(resp, { ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' });
    assert.deepEqual(dom.canPlayQueries, [MSE_ANIM_PROBED_MIME]);
    assert.equal(dom.sourceBlobs.length, 0, 'no decode attempted');
    assert.equal(getActiveBuildCount(), baseline);
  } finally {
    dom.restore();
  }
});

test('the codec probe falls back to the staged videoMime and is skipped without canPlayType', async () => {
  const dom = installMseAnimDom({ canPlay: '' });
  try {
    await stageMseCapture('mse-anim-codec-fallback');
    const resp = await convertStagedCapture('mse-anim-codec-fallback', { codecMime: '' });
    assert.deepEqual(resp, { ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' });
    assert.deepEqual(dom.canPlayQueries, [MSE_ANIM_PROBED_MIME], 'staged videoMime probed');
  } finally {
    dom.restore();
  }

  const noProbe = installMseAnimDom({ durationSec: 1 });
  const createVideo = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    const element = createVideo(tag);
    if (tag === 'video') {
      delete element.canPlayType;
    }
    return element;
  };
  try {
    await stageMseCapture('mse-anim-no-probe');
    const resp = await convertStagedCapture('mse-anim-no-probe');
    await assertGifResponse(resp);
  } finally {
    noProbe.restore();
  }
});

test('an encrypted staged capture answers DRM_PROTECTED', async () => {
  const dom = installMseAnimDom();
  try {
    await stageMseCapture('mse-anim-drm', makeMseAnimFmp4Chunks({ sampleEntryType: 'encv' }));
    const resp = await convertStagedCapture('mse-anim-drm');
    assert.deepEqual(resp, { ok: false, error: 'DRM_PROTECTED' });
    assert.equal(dom.sourceBlobs.length, 0);
  } finally {
    dom.restore();
  }
});

test('a cancel before the conversion step drops the staged entry and refuses the conversion once', async () => {
  const dom = installMseAnimDom();
  try {
    const baseline = getActiveBuildCount();
    await stageMseCapture('mse-anim-cancel');
    assert.equal(getActiveBuildCount(), baseline + 1);
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId: 'mse-anim-cancel' });
    assert.equal(getActiveBuildCount(), baseline, 'staged entry deleted by the cancel');

    const resp = await convertStagedCapture('mse-anim-cancel');
    assert.deepEqual(resp, { ok: false, error: 'DOWNLOAD_CANCELLED' });
    const later = await convertStagedCapture('mse-anim-cancel');
    assert.deepEqual(later, { ok: false, error: 'MSE_NOT_FOUND' }, 'tombstone consumed');
    assert.equal(dom.sourceBlobs.length, 0);
  } finally {
    dom.restore();
  }
});

test('a cancel during the capture refuses to stage it and still refuses the conversion step', async () => {
  const baseline = getActiveBuildCount();
  await appendMseChunks('mse-anim-cancel-capture', makeMseAnimFmp4Chunks().slice(0, 2));
  await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId: 'mse-anim-cancel-capture' });
  // The bridge may still be forwarding chunks when the cancel lands.
  await appendMseChunks('mse-anim-cancel-capture', makeMseAnimFmp4Chunks().slice(2));
  const finalize = await finalizeVideoOnly('mse-anim-cancel-capture');
  assert.deepEqual(finalize, { ok: false, error: 'DOWNLOAD_CANCELLED' });
  assert.equal(getActiveBuildCount(), baseline);
  const resp = await convertStagedCapture('mse-anim-cancel-capture');
  assert.deepEqual(resp, { ok: false, error: 'DOWNLOAD_CANCELLED' });
});

test('cancel tombstones and staged captures expire after their TTL', async () => {
  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  try {
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId: 'mse-anim-ttl' });
    offsetMs += LIMITS.CANCELLED_BUILD_TOMBSTONE_TTL_MS + 1;
    const baseline = getActiveBuildCount();
    await stageMseCapture('mse-anim-ttl');
    assert.equal(getActiveBuildCount(), baseline + 1, 'expired tombstone no longer blocks staging');

    offsetMs += LIMITS.MSE_ANIMATED_STAGE_TTL_MS + 1;
    assert.equal(getActiveBuildCount(), baseline, 'stale staged entry pruned');
    const resp = await convertStagedCapture('mse-anim-ttl');
    assert.deepEqual(resp, { ok: false, error: 'MSE_NOT_FOUND' });
  } finally {
    Date.now = realNow;
  }
});

test('OFFSCREEN_CANCEL_BUILD without a request id clears every staged capture', async () => {
  const baseline = getActiveBuildCount();
  await stageMseCapture('mse-anim-all-1');
  await stageMseCapture('mse-anim-all-2', makeMseAnimWebmChunks(), { videoMime: MSE_ANIM_WEBM_MIME });
  assert.equal(getActiveBuildCount(), baseline + 2);
  await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  assert.equal(getActiveBuildCount(), baseline);
  assert.deepEqual(await convertStagedCapture('mse-anim-all-1'), { ok: false, error: 'MSE_NOT_FOUND' });
  assert.deepEqual(await convertStagedCapture('mse-anim-all-2'), { ok: false, error: 'MSE_NOT_FOUND' });
});

test('staged captures count toward the concurrent MSE capture limit', async () => {
  const MAX_CONCURRENT_MSE_CAPTURES = 8;
  // Start from a clean slate: earlier tests may leave unfinished assemblies behind.
  await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  try {
    for (let i = 0; i < MAX_CONCURRENT_MSE_CAPTURES; i += 1) {
      await stageMseCapture(`mse-anim-limit-${i}`, [makeMseAnimFmp4Init()]);
    }
    const resp = await sendToOffscreen({
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
      action: 'append',
      requestId: 'mse-anim-limit-next',
      track: 'video',
      chunkBase64: Buffer.from(new Uint8Array([1])).toString('base64')
    }, senderForTab(MSE_ANIM_TAB_ID));
    assert.deepEqual(resp, { ok: false, error: 'STREAM_TOO_LARGE' });
  } finally {
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  }
  assert.equal(getActiveBuildCount(), 0);
});

/**
 * Makes MSE appends carrying `marker` decode into `byteCount()` zero bytes without building a
 * base64 string that large: the fake binary string reports its size once, for the allocation in
 * decodeBase64ToBytes, then reads as empty so the copy loop does not walk hundreds of megabytes.
 * @param {string} marker
 * @param {() => number} byteCount
 * @returns {{ append: (requestId: string) => Promise<object>, restore: () => void }}
 */
function installBigMseChunk(marker, byteCount) {
  const realAtob = globalThis.atob;
  globalThis.atob = (value) => {
    if (value !== marker) {
      return realAtob(value);
    }
    let lengthReads = 0;
    return {
      get length() {
        lengthReads += 1;
        return lengthReads === 1 ? byteCount() : 0;
      },
      charCodeAt: () => 0
    };
  };
  return {
    append: (requestId) => sendToOffscreen({
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_MSE_BLOB,
      action: 'append',
      requestId,
      track: 'video',
      chunkBase64: marker
    }, senderForTab(MSE_ANIM_TAB_ID)),
    restore: () => {
      globalThis.atob = realAtob;
    }
  };
}

test('a running conversion keeps its capture bytes reserved against the MSE memory cap until it settles', async () => {
  let bigChunkBytes = 0;
  const bigChunk = installBigMseChunk('mse-anim-big-chunk', () => bigChunkBytes);
  let releaseLoad;
  const loadGate = new Promise((resolve) => { releaseLoad = resolve; });
  const dom = installMseAnimDom({ durationSec: 1, loadGate });
  // Start from a clean slate: earlier tests may leave unfinished assemblies behind.
  await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  try {
    const staged = await stageMseCapture('mse-anim-reserve');
    // Fits the cap on its own, exceeds it by one byte with the reserved capture.
    bigChunkBytes = LIMITS.MAX_HLS_BUFFER_BYTES - staged.byteLength + 1;

    const pending = convertStagedCapture('mse-anim-reserve');
    const during = await bigChunk.append('mse-anim-reserve-during');
    assert.deepEqual(during, { ok: false, error: 'STREAM_TOO_LARGE' }, 'reserved bytes count toward the cap');

    releaseLoad();
    await assertGifResponse(await pending);

    const after = await bigChunk.append('mse-anim-reserve-after');
    assert.deepEqual(after, { ok: true }, 'reservation released once the conversion settled');
  } finally {
    bigChunk.restore();
    releaseLoad();
    dom.restore();
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  }
  assert.equal(getActiveBuildCount(), 0);
});

test('a refused conversion of a staged capture releases its reservation', async () => {
  let bigChunkBytes = 0;
  const bigChunk = installBigMseChunk('mse-anim-big-chunk-refused', () => bigChunkBytes);
  const dom = installMseAnimDom({ canPlay: '' });
  await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  try {
    const staged = await stageMseCapture('mse-anim-reserve-refused');
    bigChunkBytes = LIMITS.MAX_HLS_BUFFER_BYTES - staged.byteLength + 1;
    const resp = await convertStagedCapture('mse-anim-reserve-refused');
    assert.deepEqual(resp, { ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' });

    const after = await bigChunk.append('mse-anim-reserve-refused-after');
    assert.deepEqual(after, { ok: true }, 'reservation released after the refusal');
  } finally {
    bigChunk.restore();
    dom.restore();
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  }
});

const PACK_MSE_URL = 'mse://capture/pack';
const PACK_HTTP_IMAGE_URL = 'https://cdn.example.com/pack-still.png';
const PACK_IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PACK_DATA_IMAGE_URL = `data:image/png;base64,${Buffer.from(PACK_IMAGE_BYTES).toString('base64')}`;
const PACK_FAKE_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]);
const PACK_FAKE_WEBP_PAYLOAD_BYTES = 4;

/** Builds the smallest WebP still (one VP8L chunk) that the animated WebP assembler accepts. */
function makeFakeWebpStill() {
  const out = new Uint8Array(20 + PACK_FAKE_WEBP_PAYLOAD_BYTES);
  const view = new DataView(out.buffer);
  out.set(Buffer.from('RIFF'), 0);
  view.setUint32(4, out.byteLength - 8, true);
  out.set(Buffer.from('WEBPVP8L'), 8);
  view.setUint32(16, PACK_FAKE_WEBP_PAYLOAD_BYTES, true);
  return out;
}

/**
 * Extends installMseAnimDom with canvas.toBlob (fake PNG and WebP stills), an Image that loads
 * any source as an 8x8 picture, and a fetch that serves a small PNG for HTTP pack items.
 */
function installPackTestEnv(options = {}) {
  const dom = installMseAnimDom({ durationSec: 1, ...options });
  const createBase = globalThis.document.createElement;
  globalThis.document.createElement = (tag) => {
    const element = createBase(tag);
    if (tag !== 'video') {
      element.toBlob = (cb, mime) => {
        const bytes = mime === 'image/webp' ? makeFakeWebpStill() : PACK_FAKE_PNG_BYTES;
        cb(new Blob([bytes], { type: mime || 'image/png' }));
      };
    }
    return element;
  };
  const prevImage = globalThis.Image;
  globalThis.Image = class FakePackImage {
    constructor() {
      this.naturalWidth = 8;
      this.naturalHeight = 8;
      this.width = 8;
      this.height = 8;
      this.onload = null;
      this.onerror = null;
    }
    set src(_value) {
      queueMicrotask(() => { if (this.onload) { this.onload(); } });
    }
  };
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key.startsWith('blob:')) {
      return { blob: async () => createdBlobs.get(key) };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => PACK_IMAGE_BYTES.slice().buffer
    };
  };
  const restoreDom = dom.restore;
  dom.restore = () => {
    globalThis.Image = prevImage;
    globalThis.fetch = prevFetch;
    restoreDom();
  };
  return dom;
}

function makePackMseItem() {
  return { url: PACK_MSE_URL, isMse: true, mseId: 'pack', tabId: MSE_ANIM_TAB_ID, filename: 'clip.mp4' };
}

/** Stages a capture under the pack item sub id, then converts it in packPrepare mode. */
async function preparePackMseItem(packRequestId, index, extra = {}) {
  const subId = buildStickerPackMseSubId(packRequestId, index);
  await stageMseCapture(subId);
  return convertStagedCapture(subId, { targetUrl: PACK_MSE_URL, packPrepare: { packRequestId, index }, ...extra });
}

function buildPack(requestId, items, extra = {}) {
  return sendToOffscreen({
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK,
    requestId,
    presetId: 'gif',
    items,
    ...extra
  });
}

async function readPackManifest(resp) {
  const zip = new Uint8Array(await createdBlobs.get(resp.blobUrl).arrayBuffer());
  const entries = readZipEntries(zip);
  const info = entries.find((entry) => entry.name === 'pack_info.json');
  return { entries, manifest: JSON.parse(Buffer.from(info.data).toString('utf8')) };
}

test('packPrepare keeps the converted MSE item in offscreen without progress, Blob URL or active build', async () => {
  const env = installPackTestEnv();
  const progress = [];
  const prevSend = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS) {
      progress.push(msg);
    }
    return { ok: true };
  };
  try {
    const baseline = getActiveBuildCount();
    const blobsBefore = new Set(createdBlobs.keys());
    const resp = await preparePackMseItem('pack-prep-1', 0);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.prepared, true);
    assert.ok(resp.byteLength > 0);
    assert.deepEqual(Object.keys(resp).sort(), ['byteLength', 'ok', 'prepared']);
    const created = [...createdBlobs.entries()].filter(([url]) => !blobsBefore.has(url));
    assert.ok(created.every(([, blob]) => blob.type !== 'image/gif'), 'no output Blob URL');
    assert.equal(env.sourceBlobs.length, 1, 'the capture was decoded');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(progress, [], 'no DOWNLOAD_PROGRESS in prepare mode');
    assert.equal(getActiveBuildCount(), baseline, 'prepared groups are not active builds');
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSend;
    env.restore();
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  }
});

test('the pack build takes prepared MSE results by index, in item order, between HTTP and data items', async () => {
  const env = installPackTestEnv();
  try {
    const packId = 'pack-mixed';
    assert.equal((await preparePackMseItem(packId, 1)).prepared, true);
    assert.equal((await preparePackMseItem(packId, 3)).prepared, true);
    const items = [
      { url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' },
      makePackMseItem(),
      { url: PACK_DATA_IMAGE_URL, mimeType: 'image/png' },
      makePackMseItem()
    ];
    const resp = await buildPack(packId, items);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.entryCount, 4);
    assert.equal(resp.failedCount, 0);
    const { manifest } = await readPackManifest(resp);
    const frames = manifest.stickers.map((sticker) => sticker.frames);
    assert.equal(frames[0], 1);
    assert.ok(frames[1] > 1, 'MSE item at index 1 is animated');
    assert.equal(frames[2], 1);
    assert.ok(frames[3] > 1, 'MSE item at index 3 is animated');
    assert.ok(manifest.stickers.every((sticker) => sticker.file.endsWith('.gif')));

    // The results were consumed and the group dropped: a rebuild finds no prepared item.
    const again = await buildPack(packId, items);
    assert.equal(again.ok, true, again.error);
    assert.equal(again.entryCount, 2);
    assert.equal(again.failedCount, 2);
  } finally {
    env.restore();
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
  }
});

test('an MSE pack item without a prepared result counts as failed and the other items are kept', async () => {
  const env = installPackTestEnv();
  try {
    const packId = 'pack-missing';
    assert.equal((await preparePackMseItem(packId, 2)).prepared, true);
    const resp = await buildPack(packId, [
      makePackMseItem(),
      { url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' },
      makePackMseItem()
    ]);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.entryCount, 2);
    assert.equal(resp.failedCount, 1);
    const { manifest } = await readPackManifest(resp);
    assert.equal(manifest.stickers[0].frames, 1);
    assert.ok(manifest.stickers[1].frames > 1);
  } finally {
    env.restore();
  }
});

test('a pack whose items all fail, MSE items included, still answers ANIMATED_CONVERT_FAILED', async () => {
  const env = installPackTestEnv();
  try {
    const resp = await buildPack('pack-all-failed', [makePackMseItem(), { url: 'ftp://example.com/a.png' }, makePackMseItem()]);
    assert.deepEqual(resp, { ok: false, error: 'ANIMATED_CONVERT_FAILED' });
  } finally {
    env.restore();
  }
});

test('a WhatsApp pack uses the tray icon prepared with an MSE item when none is set yet', async () => {
  const env = installPackTestEnv();
  try {
    const packId = 'pack-tray';
    const prepared = await preparePackMseItem(packId, 0, { presetId: 'whatsapp_sticker' });
    assert.equal(prepared.ok, true, prepared.error);
    const resp = await buildPack(packId, [makePackMseItem()], { presetId: 'whatsapp_sticker' });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.entryCount, 1);
    const { entries, manifest } = await readPackManifest(resp);
    assert.equal(manifest.hasTrayIcon, true);
    assert.ok(manifest.stickers[0].file.endsWith('.webp'));
    const tray = entries.find((entry) => entry.name === 'tray_icon.png');
    assert.deepEqual([...tray.data], [...PACK_FAKE_PNG_BYTES]);
  } finally {
    env.restore();
  }
});

test('a pack cancel drops its prepared group, refuses the pack build once and refuses a late prepare', async () => {
  const env = installPackTestEnv();
  try {
    const packId = 'pack-cancel';
    assert.equal((await preparePackMseItem(packId, 0)).prepared, true);
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId: packId });

    // An item still converting when the pack is cancelled does not bring the group back.
    const late = await preparePackMseItem(packId, 1);
    assert.deepEqual(late, { ok: false, error: CANCEL_REASON });

    const items = [makePackMseItem(), makePackMseItem(), { url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' }];
    const cancelled = await buildPack(packId, items);
    assert.deepEqual(cancelled, { ok: false, error: CANCEL_REASON });

    const rebuilt = await buildPack(packId, items);
    assert.equal(rebuilt.ok, true, rebuilt.error);
    assert.equal(rebuilt.entryCount, 1, 'tombstone consumed, prepared group gone');
    assert.equal(rebuilt.failedCount, 2);
  } finally {
    env.restore();
  }
});

test('a pack cancel frees its prepared group at once, not only when the pack build runs', async () => {
  const env = installPackTestEnv();
  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  try {
    const packId = 'pack-cancel-free';
    assert.equal((await preparePackMseItem(packId, 0)).prepared, true);
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD, requestId: packId });
    // The tombstone expires long before the idle prune would drop the group.
    offsetMs += LIMITS.CANCELLED_BUILD_TOMBSTONE_TTL_MS + 1;
    assert.ok(offsetMs < LIMITS.STICKER_PACK_PREPARED_IDLE_TTL_MS);
    const resp = await buildPack(packId, [makePackMseItem(), { url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' }]);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.failedCount, 1, 'group dropped by the cancel itself');
  } finally {
    Date.now = realNow;
    env.restore();
  }
});

test('OFFSCREEN_CANCEL_BUILD without a request id clears every prepared group', async () => {
  const env = installPackTestEnv();
  try {
    assert.equal((await preparePackMseItem('pack-clear-a', 0)).prepared, true);
    assert.equal((await preparePackMseItem('pack-clear-b', 0)).prepared, true);
    await sendToOffscreen({ type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD });
    const items = [makePackMseItem(), { url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' }];
    for (const packId of ['pack-clear-a', 'pack-clear-b']) {
      const resp = await buildPack(packId, items);
      assert.equal(resp.ok, true, resp.error);
      assert.equal(resp.failedCount, 1, `${packId} group cleared`);
    }
  } finally {
    env.restore();
  }
});

test('prepared groups are pruned after STICKER_PACK_PREPARED_IDLE_TTL_MS without a new entry', async () => {
  const env = installPackTestEnv();
  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  const step = Math.ceil(LIMITS.STICKER_PACK_PREPARED_IDLE_TTL_MS * 0.6);
  const items = [makePackMseItem(), makePackMseItem(), { url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' }];
  try {
    assert.equal((await preparePackMseItem('pack-idle-kept', 0)).prepared, true);
    offsetMs += step;
    assert.equal((await preparePackMseItem('pack-idle-kept', 1)).prepared, true);
    offsetMs += step;
    getActiveBuildCount();
    const kept = await buildPack('pack-idle-kept', items);
    assert.equal(kept.ok, true, kept.error);
    assert.equal(kept.failedCount, 0, 'a new entry refreshes the whole group');

    assert.equal((await preparePackMseItem('pack-idle-pruned', 0)).prepared, true);
    offsetMs += LIMITS.STICKER_PACK_PREPARED_IDLE_TTL_MS + 1;
    getActiveBuildCount();
    const pruned = await buildPack('pack-idle-pruned', items);
    assert.equal(pruned.ok, true, pruned.error);
    assert.equal(pruned.failedCount, 2, 'idle group pruned');
  } finally {
    Date.now = realNow;
    env.restore();
  }
});

test('a pack build keeps its prepared results when an idle prune runs while it is building', async () => {
  const env = installPackTestEnv();
  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  const packFetch = globalThis.fetch;
  let releaseFetch;
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
  let fetchStarted;
  const fetchStartedPromise = new Promise((resolve) => { fetchStarted = resolve; });
  globalThis.fetch = async (url) => {
    if (String(url) === PACK_HTTP_IMAGE_URL) {
      fetchStarted();
      await fetchGate;
    }
    return packFetch(url);
  };
  try {
    const packId = 'pack-prune-mid-build';
    assert.equal((await preparePackMseItem(packId, 1)).prepared, true);
    const pending = buildPack(packId, [{ url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' }, makePackMseItem()]);
    await fetchStartedPromise;
    // The group is now idle past its TTL and a prune runs before the build reaches the MSE item.
    offsetMs += LIMITS.STICKER_PACK_PREPARED_IDLE_TTL_MS + 1;
    getActiveBuildCount();
    releaseFetch();
    const resp = await pending;
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.entryCount, 2);
    assert.equal(resp.failedCount, 0, 'prepared result owned by the running build');
  } finally {
    releaseFetch();
    Date.now = realNow;
    env.restore();
  }
});

test('only the first prepared WhatsApp item of a pack renders the tray icon', async () => {
  const env = installPackTestEnv();
  try {
    const packId = 'pack-tray-once';
    const loadsBefore = env.sourceBlobs.length;
    const first = await preparePackMseItem(packId, 0, { presetId: 'whatsapp_sticker' });
    assert.equal(first.prepared, true, first.error);
    const firstLoads = env.sourceBlobs.length - loadsBefore;
    const second = await preparePackMseItem(packId, 1, { presetId: 'whatsapp_sticker' });
    assert.equal(second.prepared, true, second.error);
    const secondLoads = env.sourceBlobs.length - loadsBefore - firstLoads;
    assert.equal(firstLoads, secondLoads + 1, 'the tray icon video load happens for the first item only');

    const resp = await buildPack(packId, [makePackMseItem(), makePackMseItem()], { presetId: 'whatsapp_sticker' });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.entryCount, 2);
    const { entries, manifest } = await readPackManifest(resp);
    assert.equal(manifest.hasTrayIcon, true);
    assert.deepEqual([...entries.find((entry) => entry.name === 'tray_icon.png').data], [...PACK_FAKE_PNG_BYTES]);
  } finally {
    env.restore();
  }
});

test('an invalid packPrepare is ignored and the conversion answers a GIF Blob URL as before', async () => {
  const env = installPackTestEnv();
  try {
    const invalid = [
      { packRequestId: '', index: 0 },
      { packRequestId: 'pack-invalid', index: -1 },
      { packRequestId: 'pack-invalid', index: 1.5 },
      'pack-invalid'
    ];
    for (const [position, packPrepare] of invalid.entries()) {
      const requestId = `mse-anim-invalid-prepare-${position}`;
      await stageMseCapture(requestId);
      const resp = await convertStagedCapture(requestId, { packPrepare });
      await assertGifResponse(resp);
      assert.equal(resp.prepared, undefined);
    }
    const pack = await buildPack('pack-invalid', [makePackMseItem(), { url: PACK_HTTP_IMAGE_URL, mimeType: 'image/png' }]);
    assert.equal(pack.failedCount, 1, 'nothing was prepared');
  } finally {
    env.restore();
  }
});

// --- Live HLS discontinuity sequence: breaks whose tag slid out of the playlist window ---

const DSN_TEST_VIDEO_MARKER_BASE = 0x40;
const DSN_TEST_AUDIO_MARKER_BASE = 0x80;
const DSN_TEST_AUDIO_FILE_MARKER = 'a';

/**
 * Builds a TS live media playlist. `entries` are segment numbers, or `{ n, tag: true }` to put an
 * EXT-X-DISCONTINUITY before the segment. `dsn` null leaves EXT-X-DISCONTINUITY-SEQUENCE out.
 */
function buildDsnTsPlaylist({ dsn, prefix, entries }) {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
  if (dsn !== null) {
    lines.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${dsn}`);
  }
  for (const entry of entries) {
    const spec = typeof entry === 'number' ? { n: entry, tag: false } : entry;
    if (spec.tag) {
      lines.push('#EXT-X-DISCONTINUITY');
    }
    lines.push('#EXTINF:2.0,', `${prefix}${spec.n}.ts`);
  }
  return lines.join('\n');
}

/** First byte of a TS test segment: identifies the track and the segment number in the fake mux. */
function dsnSegmentMarker(prefix, n) {
  return (prefix === DSN_TEST_AUDIO_FILE_MARKER ? DSN_TEST_AUDIO_MARKER_BASE : DSN_TEST_VIDEO_MARKER_BASE) + n;
}

/**
 * Serves scripted live TS playlists: the k-th fetch of video.m3u8 serves `polls[k]` (the last one
 * once the script is exhausted); audio.m3u8 follows the video poll counter. Segment names are
 * `v<n>.ts` and `a<n>.ts`.
 */
function installScriptedDsnFetch(polls, { onSegment } = {}) {
  const fetches = new Map();
  let pollCount = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    const suffix = target.slice(target.lastIndexOf('/') + 1);
    const attempt = (fetches.get(suffix) || 0) + 1;
    fetches.set(suffix, attempt);
    if (suffix === 'master.m3u8') {
      return textResponse(LIVE_TEST_MASTER_TEXT);
    }
    if (suffix === 'video.m3u8') {
      pollCount += 1;
    }
    if (suffix === 'video.m3u8' || suffix === 'audio.m3u8') {
      const poll = polls[Math.min(Math.max(pollCount, 1), polls.length) - 1];
      return textResponse(suffix === 'video.m3u8' ? poll.video : poll.audio);
    }
    const match = /^([va])(\d+)\.ts$/.exec(suffix);
    if (!match) {
      throw new Error(`Unexpected fetch ${target}`);
    }
    if (onSegment) {
      const early = onSegment({ suffix, attempt });
      if (early) {
        return early;
      }
    }
    return binaryResponse(new Uint8Array([dsnSegmentMarker(match[1], Number(match[2])), 0x47, 0x00, 0x01]));
  };
  return { fetches };
}

/**
 * Installs a fake muxjs.Transmuxer that records every instance and the first byte of each pushed
 * segment. A flagged push closes the timeline, so the next push builds a new instance: the
 * instances are the timelines, each identified by the markers it received.
 * @returns {{ timelines: (side: 'video' | 'audio') => Array<Array<number>>, restore: () => void }}
 */
function installTimelineRecordingTransmuxer() {
  const prevMux = globalThis.muxjs;
  const fakeInit = makeFmp4Init(1);
  const instances = [];
  class TimelineRecordingTransmuxer {
    constructor() {
      this.handlers = [];
      this.pending = [];
      this.markers = [];
      instances.push(this);
    }
    on(event, fn) {
      if (event === 'data') {
        this.handlers.push(fn);
      }
    }
    push(chunk) {
      this.markers.push(chunk[0]);
      this.pending.push(chunk[0]);
    }
    flush() {
      for (const marker of this.pending) {
        for (const fn of this.handlers) {
          fn({ initSegment: fakeInit, data: makeMediaChunk(1, marker) });
        }
      }
      this.pending = [];
    }
    endTimeline() {}
  }
  globalThis.muxjs = { Transmuxer: TimelineRecordingTransmuxer };
  return {
    timelines: (side) => instances
      .filter((instance) => instance.markers.length > 0
        && (side === 'audio') === (instance.markers[0] >= DSN_TEST_AUDIO_MARKER_BASE))
      .map((instance) => instance.markers),
    restore: () => {
      if (prevMux === undefined) {
        delete globalThis.muxjs;
      } else {
        globalThis.muxjs = prevMux;
      }
    }
  };
}

const DSN_TEST_VIDEO_URL = 'https://cdn.example.com/live/video.m3u8';

/** Records `segmentCount` TS video segments through the scripted polls and returns the timelines. */
async function recordDsnScenario({ requestId, polls, segmentCount, onSegment }) {
  const mux = installTimelineRecordingTransmuxer();
  const opfs = installFakeOpfs();
  try {
    const served = installScriptedDsnFetch(polls, { onSegment });
    const resp = await recordLiveForTest({
      requestId,
      url: DSN_TEST_VIDEO_URL,
      stopAtSegments: segmentCount,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    return { timelines: mux.timelines('video'), served };
  } finally {
    globalThis.fetch = prevFetch;
    mux.restore();
    opfs.restore();
  }
}

function videoPoll(dsn, entries) {
  return { video: buildDsnTsPlaylist({ dsn, prefix: 'v', entries }) };
}

function videoMarkers(...numbers) {
  return numbers.map((n) => dsnSegmentMarker('v', n));
}

test('live recording flags a break whose tag slid out of the playlist window, using the discontinuity sequence', async () => {
  const { timelines } = await recordDsnScenario({
    requestId: 'live-dsn-slid-1',
    polls: [videoPoll(0, [0, 1, 2]), videoPoll(1, [5, 6, 7])],
    segmentCount: 6
  });
  assert.deepEqual(timelines, [videoMarkers(0, 1, 2), videoMarkers(5, 6, 7)]);
});

test('live recording does not flag a forward gap of segments that share the same discontinuity sequence', async () => {
  const { timelines } = await recordDsnScenario({
    requestId: 'live-dsn-gap-1',
    polls: [videoPoll(0, [0, 1, 2]), videoPoll(0, [5, 6, 7])],
    segmentCount: 6
  });
  assert.deepEqual(timelines, [videoMarkers(0, 1, 2, 5, 6, 7)]);
});

test('live recording flags a tag that comes with a discontinuity sequence rise once, not twice', async () => {
  const { timelines } = await recordDsnScenario({
    requestId: 'live-dsn-once-1',
    polls: [videoPoll(0, [0, 1, 2]), videoPoll(0, [1, 2, { n: 3, tag: true }, 4])],
    segmentCount: 5
  });
  assert.deepEqual(timelines, [videoMarkers(0, 1, 2), videoMarkers(3, 4)]);
});

test('live recording flags a tagged break once while the sequence stays the same across polls', async () => {
  const { timelines } = await recordDsnScenario({
    requestId: 'live-dsn-same-1',
    polls: [videoPoll(1, [0, 1, { n: 2, tag: true }, 3]), videoPoll(2, [2, 3, 4, 5])],
    segmentCount: 6
  });
  assert.deepEqual(timelines, [videoMarkers(0, 1), videoMarkers(2, 3, 4, 5)]);
});

test('live recording invents no break when the playlist has no discontinuity sequence and the tag slid out', async () => {
  const { timelines } = await recordDsnScenario({
    requestId: 'live-dsn-none-1',
    polls: [videoPoll(null, [0, 1, 2]), videoPoll(null, [3, 4, 5])],
    segmentCount: 6
  });
  assert.deepEqual(timelines, [videoMarkers(0, 1, 2, 3, 4, 5)]);
});

test('live recording still flags an explicit tag when the playlist has no discontinuity sequence', async () => {
  const { timelines } = await recordDsnScenario({
    requestId: 'live-dsn-none-2',
    polls: [videoPoll(null, [0, 1, 2]), videoPoll(null, [2, { n: 3, tag: true }, 4])],
    segmentCount: 5
  });
  assert.deepEqual(timelines, [videoMarkers(0, 1, 2), videoMarkers(3, 4)]);
});

test('live recording takes a lower discontinuity sequence as a baseline reset, not a break', async () => {
  const { timelines } = await recordDsnScenario({
    requestId: 'live-dsn-lower-1',
    polls: [videoPoll(5, [0, 1]), videoPoll(3, [2, 3])],
    segmentCount: 4
  });
  assert.deepEqual(timelines, [videoMarkers(0, 1, 2, 3)]);
});

test('live recording keeps the discontinuity state of a failed batch so its retry still flags the break', async () => {
  // Fewer consecutive failed polls than LIVE_RECORD_MAX_FAILED_POLLS, so the recording goes on
  const failedAttempts = LIMITS.LIVE_RECORD_MAX_FAILED_POLLS - 1;
  const { timelines, served } = await recordDsnScenario({
    requestId: 'live-dsn-retry-1',
    polls: [videoPoll(0, [0, 1, 2]), videoPoll(1, [5, 6, 7])],
    segmentCount: 6,
    onSegment: ({ suffix, attempt }) => (suffix === 'v5.ts' && attempt <= failedAttempts ? notFoundResponse() : undefined)
  });
  assert.ok(served.fetches.get('v5.ts') > failedAttempts, 'the failed batch was retried');
  assert.deepEqual(timelines, [videoMarkers(0, 1, 2), videoMarkers(5, 6, 7)]);
});

test('live recording flags the slid-out break once on each of the video and the audio tracks', async () => {
  const mux = installTimelineRecordingTransmuxer();
  const opfs = installFakeOpfs();
  try {
    const firstPoll = {
      video: buildDsnTsPlaylist({ dsn: 0, prefix: 'v', entries: [0, 1, 2] }),
      audio: buildDsnTsPlaylist({ dsn: 0, prefix: 'a', entries: [0, 1, 2] })
    };
    const secondPoll = {
      video: buildDsnTsPlaylist({ dsn: 1, prefix: 'v', entries: [5, 6, 7] }),
      audio: buildDsnTsPlaylist({ dsn: 1, prefix: 'a', entries: [5, 6, 7] })
    };
    installScriptedDsnFetch([firstPoll, secondPoll]);
    const resp = await recordLiveForTest({
      requestId: 'live-dsn-dual-1',
      url: 'https://cdn.example.com/live/master.m3u8',
      stopAtSegments: 6,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.deepEqual(mux.timelines('video'), [videoMarkers(0, 1, 2), videoMarkers(5, 6, 7)]);
    const audioMarkers = (...numbers) => numbers.map((n) => dsnSegmentMarker('a', n));
    assert.deepEqual(mux.timelines('audio'), [audioMarkers(0, 1, 2), audioMarkers(5, 6, 7)]);
  } finally {
    globalThis.fetch = prevFetch;
    mux.restore();
    opfs.restore();
  }
});

/**
 * Builds a live (or ended) fMP4 media playlist listing the given segment URIs from `mediaSequence`.
 * An empty `uris` list yields a playlist with no segment at all.
 */
function buildSequencedPlaylistText({ initUri, uris, mediaSequence = 0, endList = false }) {
  const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2'];
  if (mediaSequence !== null) {
    lines.push(`#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`);
  }
  if (initUri) {
    lines.push(`#EXT-X-MAP:URI="${initUri}"`);
  }
  for (const uri of uris) {
    lines.push('#EXTINF:2.0,', uri);
  }
  if (endList) {
    lines.push('#EXT-X-ENDLIST');
  }
  return lines.join('\n');
}

/**
 * Serves scripted fMP4 playlists: the k-th fetch of video.m3u8 serves `polls[k]` (the last one once
 * the script is exhausted); audio.m3u8 follows the video poll counter. A poll is `{ video, audio }`
 * with each side a `buildSequencedPlaylistText` argument object (without the init URI).
 * @returns {{ fetches: Map<string, number> }}
 */
function installScriptedPlaylistFetch(fixture, polls) {
  const fetches = new Map();
  let pollCount = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    const suffix = target.slice(target.lastIndexOf('/') + 1);
    fetches.set(suffix, (fetches.get(suffix) || 0) + 1);
    if (suffix === 'master.m3u8') {
      return textResponse(fixture.texts['master.m3u8']);
    }
    if (suffix === 'video.m3u8') {
      pollCount += 1;
    }
    if (suffix === 'video.m3u8' || suffix === 'audio.m3u8') {
      const isVideo = suffix === 'video.m3u8';
      const poll = polls[Math.min(Math.max(pollCount, 1), polls.length) - 1];
      const side = isVideo ? poll.video : poll.audio;
      return textResponse(buildSequencedPlaylistText({ initUri: isVideo ? 'v_init.mp4' : 'a_init.mp4', ...side }));
    }
    const bytes = fixture.binaries[suffix];
    if (!bytes) {
      throw new Error(`Unexpected fetch ${target}`);
    }
    return binaryResponse(bytes);
  };
  return { fetches };
}

const videoUris = (...numbers) => numbers.map((n) => `v${n}.m4s`);

test('live recording skips an empty playlist poll and keeps the segments published after it', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(4, 'live-empty-vod-1');
    const served = installScriptedPlaylistFetch(fixture, [
      { video: { uris: videoUris(1, 2) } },
      { video: { uris: [] } },
      { video: { uris: videoUris(1, 2, 3) } },
      { video: { uris: videoUris(1, 2, 3, 4) } }
    ]);
    const resp = await recordLiveForTest({
      requestId: 'live-empty-1',
      url: fixture.entryUrl,
      stopAtSegments: 4,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.outputExtension, 'mp4');
    assert.equal(served.fetches.get('v1.m4s'), 1);
    assert.equal(served.fetches.get('v4.m4s'), 1);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
    assert.equal(resp.liveEndReason, undefined);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording stops and saves after three empty polls and keeps the fMP4 container of the first plan', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(2, 'live-empty-vod-2');
    installScriptedPlaylistFetch(fixture, [
      { video: { uris: videoUris(1, 2) } },
      { video: { uris: [] } }
    ]);
    const resp = await recordLiveForTest({
      requestId: 'live-empty-2',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.outputExtension, 'mp4');
    assert.equal(countTracksInInit(await blobBytes(resp.blobUrl)), 1);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.FAILED_POLLS);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording ends normally on a real ENDLIST and records its last segments', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(4, 'live-endlist-vod-1');
    installScriptedPlaylistFetch(fixture, [
      { video: { uris: videoUris(1, 2) } },
      { video: { uris: videoUris(1, 2, 3) } },
      { video: { uris: videoUris(1, 2, 3, 4), endList: true } }
    ]);
    const resp = await recordLiveForTest({
      requestId: 'live-endlist-1',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
    assert.equal(resp.liveEndReason, undefined);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording ends on an empty playlist that carries ENDLIST without a failed poll', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(3, 'live-endlist-vod-2');
    const served = installScriptedPlaylistFetch(fixture, [
      { video: { uris: videoUris(1, 2, 3) } },
      { video: { uris: [], endList: true } }
    ]);
    const resp = await recordLiveForTest({
      requestId: 'live-endlist-2',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('video.m3u8'), 2);
    assert.deepEqual(await blobBytes(resp.blobUrl), expected);
    assert.equal(resp.liveEndReason, undefined);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording flags the size cap on its result and leaves the flag out when the user stops', async () => {
  const opfs = installFakeOpfs();
  try {
    const fixture = buildFmp4Fixture({ segmentCount: 10, live: true, withAudio: false });
    const initSize = fixture.binaries['v_init.mp4'].byteLength;
    const segmentSize = fixture.binaries['v1.m4s'].byteLength;
    installRoutedFetch(fixture);
    const capped = await recordLiveForTest({
      requestId: 'live-endreason-cap-1',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY, maxBufferBytes: initSize + 3 * segmentSize + 1 }
    });
    assert.equal(capped.ok, true, capped.error);
    assert.equal(capped.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);

    const stopFixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
    installGrowingLiveFetch(stopFixture);
    const stopped = await recordLiveForTest({
      requestId: 'live-endreason-stop-1',
      url: stopFixture.entryUrl,
      stopAtSegments: 3,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(stopped.ok, true, stopped.error);
    assert.equal(stopped.liveEndReason, undefined);
    assert.equal('liveEndReason' in stopped, false);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording flags failed polls on its result after three consecutive failed polls', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  try {
    installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix }) => (suffix === 'v3.m4s' ? notFoundResponse() : undefined)
    });
    const resp = await recordLiveForTest({
      requestId: 'live-endreason-polls-1',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.FAILED_POLLS);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

const TEST_GIB = 1024 * 1024 * 1024;

/** Gives the fake OPFS a storage estimate so the live disk cap can be derived from a fake headroom. */
function setFakeStorageHeadroom(headroomBytes) {
  globalThis.navigator.storage.estimate = async () => ({ quota: headroomBytes + TEST_GIB, usage: TEST_GIB });
}

/** Makes the response of one fetched URL declare a Content-Length without allocating that many bytes. */
function declareContentLengthFor(suffix, declaredBytes) {
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, ...rest) => {
    const response = await inner(url, ...rest);
    if (!String(url).endsWith(suffix)) {
      return response;
    }
    return {
      ...response,
      headers: {
        get: (name) => (String(name).toLowerCase() === 'content-length' ? String(declaredBytes) : response.headers.get(name))
      }
    };
  };
}

async function recordFiniteLiveForTest(requestId, fixture, { declare, extra = {} } = {}) {
  installRoutedFetch(fixture);
  if (declare) {
    declareContentLengthFor(declare.suffix, declare.bytes);
  }
  return recordLiveForTest({
    requestId,
    url: fixture.entryUrl,
    extra: { concurrency: LIVE_TEST_CONCURRENCY, ...extra }
  });
}

test('live recording on disk with unknown storage headroom keeps the memory cap and reports it on a size cap', async () => {
  const opfs = installFakeOpfs();
  try {
    const fixture = buildFmp4Fixture({ segmentCount: 6, live: false, withAudio: false });
    const resp = await recordFiniteLiveForTest('live-disk-cap-unknown-1', fixture, {
      declare: { suffix: 'v5.m4s', bytes: 600 * 1024 * 1024 }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(resp.liveCapBytes, LIMITS.MAX_HLS_BUFFER_BYTES);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording on disk keeps the 512 MB cap whatever the storage headroom is', async () => {
  const opfs = installFakeOpfs();
  try {
    setFakeStorageHeadroom(100 * TEST_GIB);
    const fixture = buildFmp4Fixture({ segmentCount: 6, live: false, withAudio: false });
    const within = await recordFiniteLiveForTest('live-disk-cap-raised-1', fixture, {
      declare: { suffix: 'v5.m4s', bytes: 600 * 1024 * 1024 }
    });
    assert.equal(within.ok, true, within.error);
    assert.equal(within.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(within.liveCapBytes, LIMITS.MAX_HLS_BUFFER_BYTES);

    const beyond = await recordFiniteLiveForTest('live-disk-cap-raised-2', fixture, {
      declare: { suffix: 'v5.m4s', bytes: 4 * TEST_GIB }
    });
    assert.equal(beyond.ok, true, beyond.error);
    assert.equal(beyond.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(beyond.liveCapBytes, LIMITS.MAX_HLS_BUFFER_BYTES);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording with an explicit maxBufferBytes keeps today clamp whatever the headroom is', async () => {
  const opfs = installFakeOpfs();
  try {
    setFakeStorageHeadroom(100 * TEST_GIB);
    const fixture = buildFmp4Fixture({ segmentCount: 6, live: false, withAudio: false });
    const raised = await recordFiniteLiveForTest('live-disk-cap-explicit-1', fixture, {
      declare: { suffix: 'v5.m4s', bytes: 600 * 1024 * 1024 },
      extra: { maxBufferBytes: 100 * TEST_GIB }
    });
    assert.equal(raised.ok, true, raised.error);
    assert.equal(raised.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(raised.liveCapBytes, LIMITS.MAX_HLS_BUFFER_BYTES);

    const initSize = fixture.binaries['v_init.mp4'].byteLength;
    const segmentSize = fixture.binaries['v1.m4s'].byteLength;
    const lowered = await recordFiniteLiveForTest('live-disk-cap-explicit-2', fixture, {
      extra: { maxBufferBytes: initSize + 3 * segmentSize + 1 }
    });
    assert.equal(lowered.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(lowered.liveCapBytes, initSize + 3 * segmentSize + 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording drops back to the memory cap when its audio spool ends up in memory', async () => {
  const opfs = installFakeOpfs();
  const realStorage = globalThis.navigator.storage;
  const realGetDirectory = realStorage.getDirectory;
  try {
    setFakeStorageHeadroom(100 * TEST_GIB);
    // Audio spool files cannot be created on disk: only the video track stays disk-backed.
    realStorage.getDirectory = async () => {
      const root = await realGetDirectory();
      return {
        getDirectoryHandle: async (...args) => {
          const dir = await root.getDirectoryHandle(...args);
          return {
            ...dir,
            getFileHandle: async (name, options) => {
              if (/_a_/.test(name)) {
                throw new Error('FAKE_NO_DISK_FOR_AUDIO');
              }
              return dir.getFileHandle(name, options);
            },
            removeEntry: (name) => dir.removeEntry(name)
          };
        }
      };
    };
    const fixture = buildFmp4Fixture({ segmentCount: 6, live: false, withAudio: true });
    const resp = await recordFiniteLiveForTest('live-disk-cap-audio-mem-1', fixture, {
      declare: { suffix: 'v5.m4s', bytes: 600 * 1024 * 1024 }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
    assert.equal(resp.liveCapBytes, LIMITS.MAX_HLS_BUFFER_BYTES);
  } finally {
    realStorage.getDirectory = realGetDirectory;
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recordings running together keep the 512 MB cap on a disk spool', async () => {
  const opfs = installFakeOpfs();
  try {
    setFakeStorageHeadroom(5 * TEST_GIB);
    const fixture = buildFmp4Fixture({ segmentCount: 6, live: false, withAudio: false });
    installRoutedFetch(fixture);
    declareContentLengthFor('v5.m4s', 1.5 * TEST_GIB);
    const prevSendMessage = globalThis.chrome.runtime.sendMessage;
    globalThis.chrome.runtime.sendMessage = async () => ({ ok: true });
    let first;
    let second;
    try {
      [first, second] = await Promise.all(['live-disk-cap-share-1', 'live-disk-cap-share-2'].map((requestId) => (
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE,
          requestId,
          playlistUrl: fixture.entryUrl,
          originalUrl: fixture.entryUrl,
          pollIntervalMs: 10,
          concurrency: LIVE_TEST_CONCURRENCY
        })
      )));
    } finally {
      globalThis.chrome.runtime.sendMessage = prevSendMessage;
    }
    for (const resp of [first, second]) {
      assert.equal(resp.ok, true, resp.error);
      assert.equal(resp.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
      assert.equal(resp.liveCapBytes, LIMITS.MAX_HLS_BUFFER_BYTES);
    }
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording starts video and audio at the same media sequence when the video window starts earlier', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 5, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const served = installScriptedPlaylistFetch(fixture, [{
      video: { uris: videoUris(1, 2, 3), mediaSequence: 100 },
      audio: { uris: ['a2.m4s', 'a3.m4s', 'a4.m4s'], mediaSequence: 101 }
    }]);
    const resp = await recordLiveForTest({
      requestId: 'live-align-1',
      url: fixture.entryUrl,
      stopAtSegments: 2,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v1.m4s'), undefined, 'the leading video segment is never recorded');
    assert.equal(served.fetches.get('v2.m4s'), 1);
    assert.equal(served.fetches.get('v3.m4s'), 1);
    assert.equal(served.fetches.get('a2.m4s'), 1);
    assert.equal(served.fetches.get('a4.m4s'), 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording starts video and audio at the same media sequence when the audio window starts earlier', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 5, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const served = installScriptedPlaylistFetch(fixture, [{
      video: { uris: videoUris(2, 3, 4), mediaSequence: 101 },
      audio: { uris: ['a1.m4s', 'a2.m4s', 'a3.m4s'], mediaSequence: 100 }
    }]);
    const resp = await recordLiveForTest({
      requestId: 'live-align-2',
      url: fixture.entryUrl,
      stopAtSegments: 3,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('a1.m4s'), undefined, 'the leading audio segment is never recorded');
    assert.equal(served.fetches.get('a2.m4s'), 1);
    assert.equal(served.fetches.get('v2.m4s'), 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording leaves equal video and audio windows unchanged', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 5, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const served = installScriptedPlaylistFetch(fixture, [{
      video: { uris: videoUris(1, 2, 3), mediaSequence: 100 },
      audio: { uris: ['a1.m4s', 'a2.m4s', 'a3.m4s'], mediaSequence: 100 }
    }]);
    const resp = await recordLiveForTest({
      requestId: 'live-align-3',
      url: fixture.entryUrl,
      stopAtSegments: 3,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v1.m4s'), 1);
    assert.equal(served.fetches.get('a1.m4s'), 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording keeps both tracks whole when the two windows do not overlap or carry no sequence', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 5, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const disjoint = installScriptedPlaylistFetch(fixture, [{
      video: { uris: videoUris(1, 2, 3), mediaSequence: 100 },
      audio: { uris: ['a1.m4s', 'a2.m4s', 'a3.m4s'], mediaSequence: 500 }
    }]);
    const first = await recordLiveForTest({
      requestId: 'live-align-4',
      url: fixture.entryUrl,
      stopAtSegments: 3,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(first.ok, true, first.error);
    assert.equal(disjoint.fetches.get('v1.m4s'), 1);
    assert.equal(disjoint.fetches.get('a1.m4s'), 1);

    // No EXT-X-MEDIA-SEQUENCE tag on either side: both windows start at the parser default
    const untagged = installScriptedPlaylistFetch(fixture, [{
      video: { uris: videoUris(1, 2, 3), mediaSequence: null },
      audio: { uris: ['a1.m4s', 'a2.m4s'], mediaSequence: null }
    }]);
    const second = await recordLiveForTest({
      requestId: 'live-align-5',
      url: fixture.entryUrl,
      stopAtSegments: 3,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(second.ok, true, second.error);
    assert.ok(untagged.fetches.get('v1.m4s') >= 1);
    assert.ok(untagged.fetches.get('a1.m4s') >= 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

const ADTS_BREAK_VIDEO_TIMELINE_ONE_SEGMENTS = 3;
const ADTS_BREAK_VIDEO_TIMELINE_TWO_SEGMENTS = 2;
const ADTS_BREAK_VIDEO_FRAMES_PER_SEGMENT = 6;
/** Fewer audio frames than the video spans, so a per-timeline rebase and a plain concatenation differ clearly. */
const ADTS_BREAK_AUDIO_FRAMES_PER_SEGMENT = 7;
const ADTS_BREAK_AUDIO_SAMPLE_RATE = 48000;
const ADTS_BREAK_VIDEO_TIMELINE_ONE_START_TICKS = 10 * TS_CLOCK_HZ;
const ADTS_BREAK_VIDEO_TIMELINE_TWO_START_TICKS = TS_CLOCK_HZ;
const ADTS_BREAK_HANDLER_VIDEO = 'vide';
const ADTS_BREAK_HANDLER_AUDIO = 'soun';

test('whole-file download of TS video with a separate ADTS audio rendition keeps audio time increasing across a discontinuity', async () => {
  const prevMux = globalThis.muxjs;
  const opfs = installFakeOpfs();
  try {
    globalThis.muxjs = loadMuxjs();
    const videoSegments = [
      ...buildTsSegments({
        segmentCount: ADTS_BREAK_VIDEO_TIMELINE_ONE_SEGMENTS,
        framesPerSegment: ADTS_BREAK_VIDEO_FRAMES_PER_SEGMENT,
        startTicks: ADTS_BREAK_VIDEO_TIMELINE_ONE_START_TICKS
      }),
      ...buildTsSegments({
        segmentCount: ADTS_BREAK_VIDEO_TIMELINE_TWO_SEGMENTS,
        framesPerSegment: ADTS_BREAK_VIDEO_FRAMES_PER_SEGMENT,
        startTicks: ADTS_BREAK_VIDEO_TIMELINE_TWO_START_TICKS,
        firstFrameIndex: ADTS_BREAK_VIDEO_TIMELINE_ONE_SEGMENTS * ADTS_BREAK_VIDEO_FRAMES_PER_SEGMENT
      })
    ];
    const segmentCount = videoSegments.length;
    const audioSegments = buildAdtsSegments({
      segmentCount,
      framesPerSegment: ADTS_BREAK_AUDIO_FRAMES_PER_SEGMENT,
      sampleRate: ADTS_BREAK_AUDIO_SAMPLE_RATE
    });
    const playlistText = (prefix, extension) => {
      const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
      for (let i = 0; i < segmentCount; i += 1) {
        if (i === ADTS_BREAK_VIDEO_TIMELINE_ONE_SEGMENTS) {
          lines.push('#EXT-X-DISCONTINUITY');
        }
        lines.push('#EXTINF:2.0,', `${prefix}${i + 1}.${extension}`);
      }
      lines.push('#EXT-X-ENDLIST');
      return lines.join('\n');
    };
    const binaries = {};
    videoSegments.forEach((bytes, i) => {
      binaries[`v${i + 1}.ts`] = bytes;
    });
    audioSegments.forEach((bytes, i) => {
      binaries[`a${i + 1}.aac`] = bytes;
    });
    installRoutedFetch({
      texts: {
        'master.m3u8': LIVE_TEST_MASTER_TEXT,
        'video.m3u8': playlistText('v', 'ts'),
        'audio.m3u8': playlistText('a', 'aac')
      },
      binaries
    });
    const entryUrl = 'https://cdn.example.com/live/master.m3u8';
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'whole-file-adts-break-1',
      playlistUrl: entryUrl,
      originalUrl: entryUrl,
      concurrency: LIVE_TEST_CONCURRENCY
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.outputExtension, 'mp4');
    const bytes = await blobBytes(resp.blobUrl);
    const description = describeFmp4(bytes);
    const audioTrack = description.tracks.find((track) => track.handler === ADTS_BREAK_HANDLER_AUDIO);
    const videoTrack = description.tracks.find((track) => track.handler === ADTS_BREAK_HANDLER_VIDEO);
    assert.ok(audioTrack && videoTrack, 'the output carries a video track and an audio track');
    const startsOf = (trackId) => description.fragments
      .filter((fragment) => fragment.trackId === trackId)
      .map((fragment) => fragment.baseDecodeTime);
    const audioStarts = startsOf(audioTrack.trackId);
    assert.ok(audioStarts.length >= 2, 'the audio track has one fragment per timeline at least');
    audioStarts.forEach((start, i) => {
      assert.ok(i === 0 || start > audioStarts[i - 1], `audio fragment ${i} starts after the previous one`);
    });
    // transmuxAdtsTimelines rebases the audio timeline after the break onto the shared clock: it starts where
    // the video timeline starts. A plain concatenation of the ADTS segments would start it earlier, at the
    // end of the audio frames alone (fewer frames than the video spans).
    const audioFramesBeforeBreak = ADTS_BREAK_VIDEO_TIMELINE_ONE_SEGMENTS * ADTS_BREAK_AUDIO_FRAMES_PER_SEGMENT;
    const videoSecondsBeforeBreak = (
      ADTS_BREAK_VIDEO_TIMELINE_ONE_SEGMENTS * ADTS_BREAK_VIDEO_FRAMES_PER_SEGMENT
    ) / VIDEO_FPS;
    const plainAudioStartSeconds = (audioFramesBeforeBreak * AAC_SAMPLES_PER_FRAME) / ADTS_BREAK_AUDIO_SAMPLE_RATE;
    assert.ok(videoSecondsBeforeBreak - plainAudioStartSeconds > AAC_SAMPLES_PER_FRAME / ADTS_BREAK_AUDIO_SAMPLE_RATE);
    const frameSeconds = AAC_SAMPLES_PER_FRAME / ADTS_BREAK_AUDIO_SAMPLE_RATE;
    const startsAtVideoClock = audioStarts.some((start) => (
      Math.abs((start / ADTS_BREAK_AUDIO_SAMPLE_RATE) - videoSecondsBeforeBreak) < frameSeconds
    ));
    assert.ok(
      startsAtVideoClock,
      `an audio fragment starts at the video clock of the break (${videoSecondsBeforeBreak}s), got ${audioStarts.map((start) => start / ADTS_BREAK_AUDIO_SAMPLE_RATE)}`
    );
    await dispatchOffscreenMessage({ target: 'offscreen', type: MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB, blobUrl: resp.blobUrl });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMux === undefined) {
      delete globalThis.muxjs;
    } else {
      globalThis.muxjs = prevMux;
    }
    opfs.restore();
  }
});

test('live recording leaves tracks alone when the audio counter is simply offset from the video counter', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const served = installScriptedPlaylistFetch(fixture, [{
      video: { uris: videoUris(1, 2, 3, 4, 5, 6), mediaSequence: 1000 },
      audio: { uris: ['a1.m4s', 'a2.m4s', 'a3.m4s', 'a4.m4s', 'a5.m4s', 'a6.m4s'], mediaSequence: 997 }
    }]);
    const resp = await recordLiveForTest({
      requestId: 'live-align-offset-1',
      url: fixture.entryUrl,
      stopAtSegments: 6,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v1.m4s'), 1);
    assert.equal(served.fetches.get('a1.m4s'), 1, 'no audio segment is skipped');
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording leaves tracks alone when a one segment skew comes with windows of different lengths', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 5, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const served = installScriptedPlaylistFetch(fixture, [{
      video: { uris: videoUris(1, 2, 3), mediaSequence: 100 },
      audio: { uris: ['a2.m4s', 'a3.m4s'], mediaSequence: 101 }
    }]);
    const resp = await recordLiveForTest({
      requestId: 'live-align-lengths-1',
      url: fixture.entryUrl,
      stopAtSegments: 3,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v1.m4s'), 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('live recording keeps recording after the media sequence restarts once the tracks were aligned', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const served = installScriptedPlaylistFetch(fixture, [
      {
        video: { uris: videoUris(1, 2, 3), mediaSequence: 100 },
        audio: { uris: ['a2.m4s', 'a3.m4s', 'a4.m4s'], mediaSequence: 101 }
      },
      {
        video: { uris: videoUris(4, 5), mediaSequence: 0, endList: true },
        audio: { uris: ['a5.m4s', 'a6.m4s'], mediaSequence: 0 }
      }
    ]);
    const resp = await recordLiveForTest({
      requestId: 'live-align-restart-1',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(served.fetches.get('v1.m4s'), undefined);
    assert.equal(served.fetches.get('v4.m4s'), 1);
    assert.equal(served.fetches.get('v5.m4s'), 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

// ---------------------------------------------------------------------------
// P-27 / P-31 / P-32 (audit pass 3)
// ---------------------------------------------------------------------------

test('Stop aborts the in-flight video fetches once segments are recorded, without a cancel or a failed poll (P-27)', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const initSize = fixture.binaries['v_init.mp4'].byteLength;
  const segmentSize = fixture.binaries['v1.m4s'].byteLength;
  const opfs = installFakeOpfs();
  try {
    const served = installGrowingLiveFetch(fixture);
    const routedFetch = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      if (!String(url).endsWith('v3.m4s')) {
        return routedFetch(url, init);
      }
      served.fetches.set('v3.m4s', (served.fetches.get('v3.m4s') || 0) + 1);
      // A hanging segment fetch that only an abort can end (the fetch timeout is 20 s)
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
          requestId: 'live-p27-stop'
        });
      });
    };
    const started = Date.now();
    const resp = await recordLiveForTest({
      requestId: 'live-p27-stop',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.ok(Date.now() - started < 5000, 'Stop did not wait for the hanging fetch');
    assert.equal(resp.byteLength, initSize + 2 * segmentSize);
    assert.equal(resp.liveEndReason, undefined);
    assert.equal(served.fetches.get('v3.m4s'), 1);
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('Stop during the spool append of a video batch still spools the matching audio batch', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: true });
  const opfs = installFakeOpfs();
  try {
    const expected = await buildVodBytesForTest(3, 'live-stop-append-vod', true);
    let videoBatchFetched = false;
    let stopSent = false;
    // The video segment fetches have resolved; Stop lands while the batch is being appended to the spool.
    opfs.stats.failWrite = (name) => {
      if (videoBatchFetched && !stopSent && name.includes('_v_')) {
        stopSent = true;
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
          requestId: 'live-stop-append'
        });
      }
      return false;
    };
    const served = installGrowingLiveFetch(fixture, {
      onRequest: ({ suffix }) => {
        if (suffix === 'v3.m4s') {
          videoBatchFetched = true;
        }
        return undefined;
      }
    });
    const resp = await recordLiveForTest({
      requestId: 'live-stop-append',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, true, resp.error);
    assert.equal(stopSent, true, 'Stop was sent during the video append');
    assert.equal(served.fetches.get('a3.m4s'), 1, 'the audio batch of the same index was fetched');
    assert.deepEqual(await blobBytes(resp.blobUrl), expected, 'both tracks hold the same segment count');
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('offscreen handlers answer a family error code, never a raw error message (P-32)', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch https://cdn.example.com/secret?token=abc');
  };
  try {
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'p32-raw-message',
      playlistUrl: 'https://cdn.example.com/video.m3u8',
      originalUrl: 'https://cdn.example.com/video.m3u8'
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'HLS_ERROR');
    const image = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_CONVERT_IMAGE,
      requestId: 'p32-raw-image',
      targetUrl: 'https://cdn.example.com/a.png',
      targetFormat: 'jpg'
    });
    assert.equal(image.ok, false);
    assert.match(image.error, /^[A-Z0-9_ ]+$/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('an audio-only stream export is refused before decodeAudioData when the playlist duration is too long (P-31)', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 1, live: false, withAudio: true });
  fixture.texts['audio.m3u8'] = fixture.texts['audio.m3u8'].replace('#EXTINF:2.0,', '#EXTINF:30000.0,');
  const prevAudioCtx = globalThis.AudioContext;
  let decodeCalls = 0;
  globalThis.AudioContext = class FakeAudioContext {
    async decodeAudioData() {
      decodeCalls += 1;
      return { numberOfChannels: 1, sampleRate: 8000, length: 8, getChannelData: () => new Float32Array(8) };
    }
    async close() {}
  };
  try {
    installRoutedFetch(fixture);
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'p31-long-audio',
      playlistUrl: fixture.entryUrl,
      originalUrl: fixture.entryUrl,
      audioOnly: true,
      audioFormat: 'wav'
    });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'STREAM_TOO_LARGE');
    assert.equal(decodeCalls, 0);
  } finally {
    globalThis.AudioContext = prevAudioCtx;
    globalThis.fetch = prevFetch;
  }
});

// ---------------------------------------------------------------------------------------------
// DASH periods with incompatible init segments (S-03) and Referer scope extension (B-N4)
// ---------------------------------------------------------------------------------------------

const PERIOD_TEST_ORIGIN = 'https://cdn.example.com/dash/';
const PERIOD_TEST_SEGMENT_SEC = 4;
const MDHD_TIMESCALE_OFFSET = 12;
const MDHD_BODY_BYTES = 20;
const HDLR_HANDLER_OFFSET = 8;
const HDLR_PAYLOAD_BYTES = 25;

/** fMP4 init whose trak carries the fields the init signature is built from. */
function makeSignedFmp4Init(trackId, handler, codecTag, timescale = 90000) {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x6d])]);
  const mvhdPayload = makeFullBoxPayload(0, 96);
  new DataView(mvhdPayload.buffer).setUint32(96, trackId + 1, false);
  const tkhdPayload = makeFullBoxPayload(0, 80);
  new DataView(tkhdPayload.buffer).setUint32(12, trackId, false);
  const trexPayload = makeFullBoxPayload(0, 20);
  new DataView(trexPayload.buffer).setUint32(4, trackId, false);
  const mdhdPayload = makeFullBoxPayload(0, MDHD_BODY_BYTES);
  new DataView(mdhdPayload.buffer).setUint32(MDHD_TIMESCALE_OFFSET, timescale, false);
  const hdlrPayload = new Uint8Array(HDLR_PAYLOAD_BYTES);
  hdlrPayload.set(Uint8Array.from(handler, (ch) => ch.charCodeAt(0)), HDLR_HANDLER_OFFSET);
  const stsdPayload = new Uint8Array(8 + codecTag.length);
  new DataView(stsdPayload.buffer).setUint32(4, 1, false);
  stsdPayload.set(Uint8Array.from(codecTag, (ch) => ch.charCodeAt(0)), 8);
  const mdia = buildIsoBox('mdia', [
    buildIsoBox('mdhd', [mdhdPayload]),
    buildIsoBox('hdlr', [hdlrPayload]),
    buildIsoBox('minf', [buildIsoBox('stbl', [buildIsoBox('stsd', [stsdPayload])])])
  ]);
  const moov = buildIsoBox('moov', [
    buildIsoBox('mvhd', [mvhdPayload]),
    buildIsoBox('trak', [buildIsoBox('tkhd', [tkhdPayload]), mdia]),
    buildIsoBox('mvex', [buildIsoBox('trex', [trexPayload])])
  ]);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  return out;
}

/**
 * Builds a static multi-period MPD. Each period entry: { name, videoInit, audioInit? } where the
 * init names are file names under PERIOD_TEST_ORIGIN.
 */
function buildPeriodsMpd(periods) {
  const durationOf = (period) => period.durationSec || PERIOD_TEST_SEGMENT_SEC;
  const segListTiming = (period) => `timescale="${period.segTimescale || 1}" duration="${durationOf(period) * (period.segTimescale || 1)}"`;
  const body = periods.map((period) => `
    <Period duration="PT${durationOf(period)}S">
      ${period.videoInit ? `<AdaptationSet mimeType="video/mp4"><Representation id="v" width="1280" height="720" bandwidth="1500000">
        <SegmentList${period.noSegDuration ? '' : ` ${segListTiming(period)}`}>${period.videoInit === 'none' ? '' : `<Initialization sourceURL="${period.videoInit}"${period.videoInitRange ? ` range="${period.videoInitRange}"` : ''}/>`}<SegmentURL media="v-${period.name}.m4s"/></SegmentList>
      </Representation>${period.extraVideoInit ? `<Representation id="w" width="1280" height="720" bandwidth="900000">
        <SegmentList ${segListTiming(period)}><Initialization sourceURL="${period.extraVideoInit}"/><SegmentURL media="w-${period.name}.m4s"/></SegmentList>
      </Representation>` : ''}</AdaptationSet>` : ''}
      ${period.audioInit ? `<AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="128000">
        <SegmentList ${segListTiming(period)}><Initialization sourceURL="${period.audioInit}"/><SegmentURL media="a-${period.name}.m4s"/></SegmentList>
      </Representation></AdaptationSet>` : ''}
    </Period>`).join('');
  const totalSec = periods.reduce((sum, period) => sum + durationOf(period), 0);
  return `<MPD type="static" mediaPresentationDuration="PT${totalSec}S">${body}</MPD>`;
}

/** Installs a fetch stub serving an MPD and binary fixtures; records every URL (file name only). */
function installPeriodsFetch(mpdXml, fixtures, failing = new Set()) {
  const log = [];
  globalThis.fetch = async (url) => {
    const name = String(url).slice(PERIOD_TEST_ORIGIN.length);
    log.push(name);
    if (name === 'vod.mpd') {
      return { ok: true, status: 200, headers: new Headers(), text: async () => mpdXml };
    }
    if (failing.has(name)) {
      return { ok: false, status: 404, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const bytes = fixtures.get(name);
    assert.ok(bytes, `Unexpected URL fetched: ${name}`);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      arrayBuffer: async () => bytes.slice().buffer
    };
  };
  return log;
}

function dispatchPeriodsBuild(requestId, extra = {}) {
  return dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
    requestId,
    playlistUrl: `${PERIOD_TEST_ORIGIN}vod.mpd#dash-video-v`,
    originalUrl: `${PERIOD_TEST_ORIGIN}vod.mpd`,
    audioUrl: `${PERIOD_TEST_ORIGIN}vod.mpd#dash-audio-a`,
    concurrency: 2,
    ...extra
  });
}

async function periodBlobBytes(resp) {
  return new Uint8Array(await createdBlobs.get(resp.blobUrl).arrayBuffer());
}

function concatParts(parts) {
  const chunks = parts.map((part) => (part instanceof Uint8Array ? part : new Uint8Array(part)));
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function periodFixtures() {
  return new Map([
    ['v-main-init.mp4', makeSignedFmp4Init(1, 'vide', 'avc1-main')],
    ['v-ad-init.mp4', makeSignedFmp4Init(1, 'vide', 'hev1-ad')],
    ['a-main-init.mp4', makeSignedFmp4Init(1, 'soun', 'mp4a-main', 48000)],
    ['a-ad-init.mp4', makeSignedFmp4Init(1, 'soun', 'mp4a-ad', 44100)],
    ['v-m1.m4s', makeMediaChunk(1, 0x11)],
    ['v-ad.m4s', makeMediaChunk(1, 0x22)],
    ['v-m2.m4s', makeMediaChunk(1, 0x33)],
    ['a-m1.m4s', makeMediaChunk(1, 0x44)],
    ['a-ad.m4s', makeMediaChunk(1, 0x55)],
    ['a-m2.m4s', makeMediaChunk(1, 0x66)]
  ]);
}

const MAIN_AD_MAIN_PERIODS = [
  { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
  { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4' },
  { name: 'm2', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
];

test('DASH build drops the periods whose init is incompatible with the first one and reports their duration', async () => {
  const fixtures = periodFixtures();
  const log = installPeriodsFetch(buildPeriodsMpd(MAIN_AD_MAIN_PERIODS), fixtures);
  const resp = await dispatchPeriodsBuild('periods-drop');
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, PERIOD_TEST_SEGMENT_SEC);
  for (const dropped of ['v-ad.m4s', 'a-ad.m4s']) {
    assert.equal(log.includes(dropped), false, `${dropped} must not be fetched`);
  }
  // Each init needed for the decision is fetched exactly once, the kept init included. The audio init
  // of a period already dropped on the primary (video) track is not needed and is not fetched.
  for (const init of ['v-main-init.mp4', 'v-ad-init.mp4', 'a-main-init.mp4']) {
    assert.equal(log.filter((name) => name === init).length, 1, `${init} fetched once`);
  }
  assert.equal(log.includes('a-ad-init.mp4'), false);
  const expected = concatParts(mergeFmp4VideoAndAudioParts(
    fixtures.get('v-main-init.mp4'),
    [fixtures.get('v-m1.m4s'), fixtures.get('v-m2.m4s')],
    fixtures.get('a-main-init.mp4'),
    [fixtures.get('a-m1.m4s'), fixtures.get('a-m2.m4s')]
  ));
  assert.deepEqual(await periodBlobBytes(resp), expected);
});

test('DASH build with a single distinct init does no extra fetch and stays byte-identical', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
    { name: 'm2', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-single-init');
  assert.equal(resp.ok, true);
  assert.equal('excludedDurationSec' in resp, false);
  assert.deepEqual(
    log.filter((name) => name.endsWith('init.mp4')).sort(),
    ['a-main-init.mp4', 'v-main-init.mp4']
  );
  const expected = concatParts(mergeFmp4VideoAndAudioParts(
    fixtures.get('v-main-init.mp4'),
    [fixtures.get('v-m1.m4s'), fixtures.get('v-m2.m4s')],
    fixtures.get('a-main-init.mp4'),
    [fixtures.get('a-m1.m4s'), fixtures.get('a-m2.m4s')]
  ));
  assert.deepEqual(await periodBlobBytes(resp), expected);
});

// Rule changed by the principle "drop periods only when the evidence is complete": an init fetch that
// fails used to mark its period incompatible; it now leaves the plan unfiltered (every period merged).
test('DASH build with an init that cannot be fetched leaves the plan unfiltered and still succeeds', async () => {
  const fixtures = periodFixtures();
  const log = installPeriodsFetch(buildPeriodsMpd(MAIN_AD_MAIN_PERIODS), fixtures, new Set(['v-ad-init.mp4']));
  const resp = await dispatchPeriodsBuild('periods-init-fails');
  assert.equal(resp.ok, true);
  assert.equal('excludedDurationSec' in resp, false);
  for (const name of ['v-m1.m4s', 'v-ad.m4s', 'v-m2.m4s', 'a-m1.m4s', 'a-ad.m4s', 'a-m2.m4s']) {
    assert.equal(log.includes(name), true, `${name} fetched`);
  }
  const expected = concatParts(mergeFmp4VideoAndAudioParts(
    fixtures.get('v-main-init.mp4'),
    [fixtures.get('v-m1.m4s'), fixtures.get('v-ad.m4s'), fixtures.get('v-m2.m4s')],
    fixtures.get('a-main-init.mp4'),
    [fixtures.get('a-m1.m4s'), fixtures.get('a-ad.m4s'), fixtures.get('a-m2.m4s')]
  ));
  assert.deepEqual(await periodBlobBytes(resp), expected);
});

function expectedPeriodOutput(fixtures, videoInit, videoChunks, audioInit, audioChunks) {
  return concatParts(mergeFmp4VideoAndAudioParts(
    fixtures.get(videoInit),
    videoChunks.map((name) => fixtures.get(name)),
    fixtures.get(audioInit),
    audioChunks.map((name) => fixtures.get(name))
  ));
}

test('DASH build keeps the programme when a short ad comes first and starts the output with the programme init', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4', durationSec: 2 },
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
    { name: 'm2', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-ad-first');
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, 2);
  assert.equal(log.includes('v-ad.m4s'), false);
  assert.equal(log.includes('a-ad.m4s'), false);
  assert.deepEqual(
    await periodBlobBytes(resp),
    expectedPeriodOutput(fixtures, 'v-main-init.mp4', ['v-m1.m4s', 'v-m2.m4s'], 'a-main-init.mp4', ['a-m1.m4s', 'a-m2.m4s'])
  );
});

const GAP_VIDEO_SEGMENT_TICKS = 360000;
const GAP_AUDIO_SEGMENT_TICKS = 192000;
const GAP_AUDIO_TIMESCALE = 48000;

/** A media chunk with a tfhd, a version 1 tfdt and a trun carrying one sample duration. */
function makeTimedMediaChunk(trackId, markerByte, baseDecodeTime, duration) {
  const tfhdPayload = makeFullBoxPayload(0, 4);
  new DataView(tfhdPayload.buffer).setUint32(4, trackId, false);
  const tfdtPayload = new Uint8Array(12);
  new DataView(tfdtPayload.buffer).setUint32(0, 0x01000000, false);
  new DataView(tfdtPayload.buffer).setBigUint64(4, BigInt(baseDecodeTime), false);
  const trunPayload = new Uint8Array(12);
  const trunView = new DataView(trunPayload.buffer);
  trunView.setUint32(0, 0x000100, false);
  trunView.setUint32(4, 1, false);
  trunView.setUint32(8, duration, false);
  const moof = buildIsoBox('moof', [buildIsoBox('traf', [
    buildIsoBox('tfhd', [tfhdPayload]),
    buildIsoBox('tfdt', [tfdtPayload]),
    buildIsoBox('trun', [trunPayload])
  ])]);
  return concatParts([moof, buildIsoBox('mdat', [new Uint8Array([markerByte, markerByte])])]);
}

/**
 * Period fixtures whose chunks carry decode times. `timeline` keeps the MPD timeline (every period
 * starts where it sits on the presentation), `restart` makes every period start again at zero.
 */
function timedPeriodFixtures(variant) {
  const fixtures = periodFixtures();
  const start = (index) => (variant === 'timeline' ? index : 0);
  const entries = [['m1', 0, 0x11, 0x44], ['ad', 1, 0x22, 0x55], ['m2', 2, 0x33, 0x66]];
  for (const [name, index, videoMarker, audioMarker] of entries) {
    fixtures.set(`v-${name}.m4s`, makeTimedMediaChunk(1, videoMarker, start(index) * GAP_VIDEO_SEGMENT_TICKS, GAP_VIDEO_SEGMENT_TICKS));
    fixtures.set(`a-${name}.m4s`, makeTimedMediaChunk(1, audioMarker, start(index) * GAP_AUDIO_SEGMENT_TICKS, GAP_AUDIO_SEGMENT_TICKS));
  }
  fixtures.set('a-main-init.mp4', makeSignedFmp4Init(1, 'soun', 'mp4a-main', GAP_AUDIO_TIMESCALE));
  return fixtures;
}

function decodeTimesByTrack(bytes) {
  const byTrack = new Map();
  for (const fragment of describeFmp4(bytes).fragments) {
    if (!byTrack.has(fragment.trackId)) {
      byTrack.set(fragment.trackId, []);
    }
    byTrack.get(fragment.trackId).push(fragment.baseDecodeTime);
  }
  return byTrack;
}

for (const variant of ['timeline', 'restart']) {
  test(`DASH build closes the decode-time gap left by a dropped middle period (${variant} timestamps)`, async () => {
    const fixtures = timedPeriodFixtures(variant);
    installPeriodsFetch(buildPeriodsMpd(MAIN_AD_MAIN_PERIODS), fixtures);
    const resp = await dispatchPeriodsBuild(`periods-gap-${variant}`);
    assert.equal(resp.ok, true, resp.error);
    assert.equal(resp.excludedDurationSec, PERIOD_TEST_SEGMENT_SEC);
    const byTrack = decodeTimesByTrack(await periodBlobBytes(resp));
    assert.equal(byTrack.size, 2);
    const [videoTimes, audioTimes] = [...byTrack.values()];
    assert.deepEqual(videoTimes, [0, GAP_VIDEO_SEGMENT_TICKS]);
    assert.deepEqual(audioTimes, [0, GAP_AUDIO_SEGMENT_TICKS]);
  });
}

test('DASH build leaves every byte alone when one kept segment has no decode time', async () => {
  const fixtures = timedPeriodFixtures('timeline');
  fixtures.set('v-m2.m4s', makeMediaChunk(1, 0x33));
  installPeriodsFetch(buildPeriodsMpd(MAIN_AD_MAIN_PERIODS), fixtures);
  const resp = await dispatchPeriodsBuild('periods-gap-garbage');
  assert.equal(resp.ok, true, resp.error);
  assert.deepEqual(
    await periodBlobBytes(resp),
    expectedPeriodOutput(
      fixtures,
      'v-main-init.mp4',
      ['v-m1.m4s', 'v-m2.m4s'],
      'a-main-init.mp4',
      ['a-m1.m4s', 'a-m2.m4s']
    )
  );
});

test('DASH build leaves decode times untouched when the audio shift would go negative', async () => {
  const fixtures = timedPeriodFixtures('timeline');
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
    { name: 'm2', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
  ];
  fixtures.set('v-m2.m4s', makeTimedMediaChunk(1, 0x33, 5 * GAP_VIDEO_SEGMENT_TICKS, GAP_VIDEO_SEGMENT_TICKS));
  installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-gap-nodrop');
  assert.equal(resp.ok, true, resp.error);
  assert.equal('excludedDurationSec' in resp, false);
  const [videoTimes] = [...decodeTimesByTrack(await periodBlobBytes(resp)).values()];
  assert.deepEqual(videoTimes, [0, 5 * GAP_VIDEO_SEGMENT_TICKS]);
});

const TWO_COMPATIBLE_PERIODS = [
  { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
  { name: 'm2', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
];
const AAC_FRAME_TICKS = 1024;

test('spansMultiplePeriods is true only for more than one distinct integer periodIndex', () => {
  const { spansMultiplePeriods } = offscreenModule;
  assert.equal(spansMultiplePeriods({ segments: [{ periodIndex: 0 }, { periodIndex: 2 }] }), true);
  assert.equal(spansMultiplePeriods({ segments: [{ periodIndex: 1 }, { periodIndex: 1 }] }), false);
  assert.equal(spansMultiplePeriods({ segments: [{ url: 'a.ts' }, { url: 'b.ts' }] }), false, 'HLS segments carry no periodIndex');
  assert.equal(spansMultiplePeriods({ segments: [{ periodIndex: 0 }, { periodIndex: 0.5 }, {}] }), false);
  assert.equal(spansMultiplePeriods({ segments: [] }), false);
  assert.equal(spansMultiplePeriods(null), false);
  assert.equal(spansMultiplePeriods({}), false);
});

test('DASH build with compatible inits and no dropped period closes a timeline that restarts at zero', async () => {
  const fixtures = timedPeriodFixtures('restart');
  installPeriodsFetch(buildPeriodsMpd(TWO_COMPATIBLE_PERIODS), fixtures);
  const resp = await dispatchPeriodsBuild('periods-restart-nodrop');
  assert.equal(resp.ok, true, resp.error);
  assert.equal('excludedDurationSec' in resp, false);
  const [videoTimes, audioTimes] = [...decodeTimesByTrack(await periodBlobBytes(resp)).values()];
  assert.deepEqual(videoTimes, [0, GAP_VIDEO_SEGMENT_TICKS]);
  assert.deepEqual(audioTimes, [0, GAP_AUDIO_SEGMENT_TICKS]);
});

test('DASH build with compatible inits and an already continuous timeline keeps every byte', async () => {
  const fixtures = timedPeriodFixtures('restart');
  fixtures.set('v-m2.m4s', makeTimedMediaChunk(1, 0x33, GAP_VIDEO_SEGMENT_TICKS, GAP_VIDEO_SEGMENT_TICKS));
  fixtures.set('a-m2.m4s', makeTimedMediaChunk(1, 0x66, GAP_AUDIO_SEGMENT_TICKS, GAP_AUDIO_SEGMENT_TICKS));
  installPeriodsFetch(buildPeriodsMpd(TWO_COMPATIBLE_PERIODS), fixtures);
  const resp = await dispatchPeriodsBuild('periods-continuous-nodrop');
  assert.equal(resp.ok, true, resp.error);
  assert.deepEqual(
    await periodBlobBytes(resp),
    expectedPeriodOutput(fixtures, 'v-main-init.mp4', ['v-m1.m4s', 'v-m2.m4s'], 'a-main-init.mp4', ['a-m1.m4s', 'a-m2.m4s'])
  );
});

test('DASH build shifts audio by the same seconds as video when the audio period end is off by one AAC frame', async () => {
  const fixtures = timedPeriodFixtures('restart');
  // The first audio period ends one AAC frame after the first video period.
  fixtures.set('a-m1.m4s', makeTimedMediaChunk(1, 0x44, 0, GAP_AUDIO_SEGMENT_TICKS + AAC_FRAME_TICKS));
  installPeriodsFetch(buildPeriodsMpd(TWO_COMPATIBLE_PERIODS), fixtures);
  const resp = await dispatchPeriodsBuild('periods-audio-off-by-frame');
  assert.equal(resp.ok, true, resp.error);
  const [videoTimes, audioTimes] = [...decodeTimesByTrack(await periodBlobBytes(resp)).values()];
  assert.deepEqual(videoTimes, [0, GAP_VIDEO_SEGMENT_TICKS], 'video is continuous');
  // Observed: the audio offset is the video offset converted to seconds (4 s), so the second audio
  // period starts at 4 s and overlaps the end of the first one by one frame; it is not snapped to it.
  assert.deepEqual(audioTimes, [0, GAP_AUDIO_SEGMENT_TICKS]);
});

test('a single-period DASH build is left untouched by the gap closing', async () => {
  const fixtures = timedPeriodFixtures('restart');
  installPeriodsFetch(buildPeriodsMpd([TWO_COMPATIBLE_PERIODS[0]]), fixtures);
  const resp = await dispatchPeriodsBuild('periods-single-period');
  assert.equal(resp.ok, true, resp.error);
  assert.deepEqual(
    await periodBlobBytes(resp),
    expectedPeriodOutput(fixtures, 'v-main-init.mp4', ['v-m1.m4s'], 'a-main-init.mp4', ['a-m1.m4s'])
  );
});

test('DASH audio-only build reports the truncation of the audio playlist', async () => {
  const origin = PERIOD_TEST_ORIGIN;
  const segmentCount = LIMITS.MAX_DASH_TIMELINE_SEGMENTS + 1;
  const mpd = `<MPD type="static" mediaPresentationDuration="PT${segmentCount}S"><Period>
    <AdaptationSet mimeType="video/mp4"><SegmentTemplate timescale="1" duration="1000" initialization="v-init.mp4" media="v-$Number$.m4s" startNumber="1"/>
      <Representation id="v" width="1280" height="720" bandwidth="1500000"/></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en"><SegmentTemplate timescale="1" duration="1" initialization="a-init.mp4" media="a-$Number$.m4s" startNumber="1"/>
      <Representation id="a" bandwidth="128000"/></AdaptationSet></Period></MPD>`;
  const chunk = makeMediaChunk(1, 0x77);
  const init = makeFmp4Init(1);
  globalThis.fetch = async (url) => {
    const name = String(url).slice(origin.length);
    if (name === 'vod.mpd') {
      return { ok: true, status: 200, headers: new Headers(), text: async () => mpd };
    }
    const bytes = name.endsWith('init.mp4') ? init : chunk;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      arrayBuffer: async () => bytes.slice().buffer
    };
  };
  const resp = await dispatchPeriodsBuild('periods-audio-truncated', { audioOnly: true });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(resp.segmentsTruncated, true);
});

test('DASH audio-only build ignores the truncation of a video playlist it never fetched', async () => {
  const origin = PERIOD_TEST_ORIGIN;
  const segmentCount = LIMITS.MAX_DASH_TIMELINE_SEGMENTS + 1;
  const mpd = `<MPD type="static" mediaPresentationDuration="PT${segmentCount}S"><Period>
    <AdaptationSet mimeType="video/mp4"><SegmentTemplate timescale="1" duration="1" initialization="v-init.mp4" media="v-$Number$.m4s" startNumber="1"/>
      <Representation id="v" width="1280" height="720" bandwidth="1500000"/></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en"><SegmentTemplate timescale="1" duration="1000" initialization="a-init.mp4" media="a-$Number$.m4s" startNumber="1"/>
      <Representation id="a" bandwidth="128000"/></AdaptationSet></Period></MPD>`;
  const chunk = makeMediaChunk(1, 0x77);
  const init = makeFmp4Init(1);
  globalThis.fetch = async (url) => {
    const name = String(url).slice(origin.length);
    if (name === 'vod.mpd') {
      return { ok: true, status: 200, headers: new Headers(), text: async () => mpd };
    }
    const bytes = name.endsWith('init.mp4') ? init : chunk;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      arrayBuffer: async () => bytes.slice().buffer
    };
  };
  const resp = await dispatchPeriodsBuild('periods-audio-only-video-truncated', { audioOnly: true });
  assert.equal(resp.ok, true, resp.error);
  assert.equal('segmentsTruncated' in resp, false);
});

test('DASH build keeps the programme when the ad comes last', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
    { name: 'm2', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
    { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4', durationSec: 3 }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-ad-last');
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, 3);
  assert.equal(log.includes('v-ad.m4s'), false);
  assert.deepEqual(
    await periodBlobBytes(resp),
    expectedPeriodOutput(fixtures, 'v-main-init.mp4', ['v-m1.m4s', 'v-m2.m4s'], 'a-main-init.mp4', ['a-m1.m4s', 'a-m2.m4s'])
  );
});

test('DASH build with two incompatible groups of equal duration keeps the group that appears first', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4' },
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-tie');
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, PERIOD_TEST_SEGMENT_SEC);
  assert.equal(log.includes('v-m1.m4s'), false);
  assert.deepEqual(
    await periodBlobBytes(resp),
    expectedPeriodOutput(fixtures, 'v-ad-init.mp4', ['v-ad.m4s'], 'a-ad-init.mp4', ['a-ad.m4s'])
  );
});

test('DASH build does not report an excluded duration under one second', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4', durationSec: 0.5, segTimescale: 2 },
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-sub-second');
  assert.equal(resp.ok, true);
  assert.equal(log.includes('v-ad.m4s'), false, 'the period is still dropped');
  assert.equal('excludedDurationSec' in resp, false);
});

test('DASH build neither fetches an init nor filters for a second same-resolution rendition in a period', async () => {
  const fixtures = periodFixtures();
  fixtures.set('w-m1.m4s', makeMediaChunk(1, 0x77));
  fixtures.set('v-extra-init.mp4', makeSignedFmp4Init(1, 'vide', 'hev1-extra'));
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4', extraVideoInit: 'v-extra-init.mp4' },
    { name: 'm2', videoInit: 'v-main-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-two-inits', { audioUrl: '' });
  assert.equal(resp.ok, true);
  assert.equal('excludedDurationSec' in resp, false);
  assert.equal(log.includes('v-extra-init.mp4'), false, 'no init is fetched to compare');
  assert.equal(log.includes('v-m1.m4s') && log.includes('v-m2.m4s'), true);
});

test('dropIncompatibleDashPeriods skips the filter for a hand-built track with two inits in one period', async () => {
  const { dropIncompatibleDashPeriods } = offscreenModule;
  const initsByUrl = new Map([
    ['v-main-init.mp4', makeSignedFmp4Init(1, 'vide', 'avc1-main')],
    ['v-extra-init.mp4', makeSignedFmp4Init(1, 'vide', 'hev1-extra')],
    ['v-ad-init.mp4', makeSignedFmp4Init(1, 'vide', 'hev1-ad')]
  ]);
  const makeTrack = (periodInits) => ({
    initSegmentUrl: 'v-main-init.mp4',
    segments: [
      { url: 'v-m1.m4s', duration: PERIOD_TEST_SEGMENT_SEC, periodIndex: 0 },
      { url: 'v-m2.m4s', duration: PERIOD_TEST_SEGMENT_SEC, periodIndex: 1 }
    ],
    periodInits
  });
  const run = async (mediaPlaylist) => {
    const fetched = [];
    const result = await dropIncompatibleDashPeriods({
      mediaPlaylist,
      audioPlaylist: null,
      audioOnly: false,
      signal: new AbortController().signal,
      fetchInit: async (init) => {
        fetched.push(init.url);
        return initsByUrl.get(init.url).slice().buffer;
      }
    });
    return { result, fetched };
  };

  // Period 0 declares two different inits for the same track: the plan is left as it is.
  const duplicate = makeTrack([
    { periodIndex: 0, initSegmentUrl: 'v-main-init.mp4' },
    { periodIndex: 0, initSegmentUrl: 'v-extra-init.mp4' },
    { periodIndex: 1, initSegmentUrl: 'v-main-init.mp4' }
  ]);
  const guarded = await run(duplicate);
  assert.equal(guarded.result.mediaPlaylist, duplicate);
  assert.equal(guarded.result.droppedPeriodCount, 0);
  assert.equal(guarded.result.excludedDurationSec, 0);
  assert.deepEqual(guarded.fetched, [], 'no init is fetched to compare');

  // Control: one init per period, the second one incompatible, is filtered, so the guard is what held back.
  const clean = makeTrack([
    { periodIndex: 0, initSegmentUrl: 'v-main-init.mp4' },
    { periodIndex: 1, initSegmentUrl: 'v-ad-init.mp4' }
  ]);
  const filtered = await run(clean);
  assert.equal(filtered.result.droppedPeriodCount, 1);
  assert.equal(filtered.fetched.length > 0, true);
});

test('DASH build skips the filter when a period declares no init', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4' },
    { name: 'ad', videoInit: 'v-ad-init.mp4' },
    { name: 'm2', videoInit: 'none' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-null-init', { audioUrl: '' });
  assert.equal(resp.ok, true);
  assert.equal('excludedDurationSec' in resp, false);
  assert.equal(log.includes('v-ad-init.mp4'), false, 'no init is fetched to compare');
  for (const name of ['v-m1.m4s', 'v-ad.m4s', 'v-m2.m4s']) {
    assert.equal(log.includes(name), true, `${name} fetched`);
  }
});

test('DASH build leaves the plan unfiltered when the audio track declares fewer periods than the video track', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4' },
    { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-audio-fewer');
  assert.equal(resp.ok, true);
  assert.equal('excludedDurationSec' in resp, false);
  assert.equal(log.includes('v-m1.m4s') && log.includes('v-ad.m4s') && log.includes('a-ad.m4s'), true);
  assert.equal(log.includes('v-ad-init.mp4'), false, 'no init is fetched to compare');
});

test('DASH build leaves the plan unfiltered when the audio track declares a period the video track does not have', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', audioInit: 'a-main-init.mp4' },
    { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-audio-more');
  assert.equal(resp.ok, true);
  assert.equal('excludedDurationSec' in resp, false);
  assert.equal(log.includes('a-m1.m4s') && log.includes('a-ad.m4s') && log.includes('v-ad.m4s'), true);
  assert.equal(log.includes('a-ad-init.mp4') && log.includes('a-main-init.mp4'), false);
});

test('DASH build whose primary init cannot be fetched fails with the fetch error, never MIXED_PERIOD_INITS', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
    { name: 'ad', videoInit: 'v-ad-init.mp4', audioInit: 'a-ad-init.mp4' }
  ];
  installPeriodsFetch(buildPeriodsMpd(periods), fixtures, new Set(['v-main-init.mp4']));
  const resp = await dispatchPeriodsBuild('periods-primary-init-fails');
  assert.equal(resp.ok, false);
  assert.notEqual(resp.error, 'MIXED_PERIOD_INITS');
});

test('DASH build keeps every period when a segment of the primary track has an unknown duration', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4', noSegDuration: true },
    { name: 'm2', videoInit: 'v-main-init.mp4', noSegDuration: true },
    { name: 'ad', videoInit: 'v-ad-init.mp4', durationSec: 4 }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-unknown-duration', { audioUrl: '' });
  assert.equal(resp.ok, true);
  assert.equal('excludedDurationSec' in resp, false);
  for (const name of ['v-m1.m4s', 'v-m2.m4s', 'v-ad.m4s']) {
    assert.equal(log.includes(name), true, `${name} fetched`);
  }
  assert.equal(log.includes('v-ad-init.mp4'), false, 'no init is fetched to compare');
});

test('DASH build keeps the programme and drops two ad periods that share one init', async () => {
  const fixtures = periodFixtures();
  fixtures.set('v-ad2.m4s', makeMediaChunk(1, 0x23));
  const periods = [
    { name: 'ad', videoInit: 'v-ad-init.mp4', durationSec: 2 },
    { name: 'm1', videoInit: 'v-main-init.mp4', durationSec: 6 },
    { name: 'ad2', videoInit: 'v-ad-init.mp4', durationSec: 2 }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-two-ads', { audioUrl: '' });
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, 4);
  assert.equal(log.includes('v-ad.m4s') || log.includes('v-ad2.m4s'), false);
  assert.equal(log.includes('v-m1.m4s'), true);
  assert.equal(log.filter((name) => name === 'v-ad-init.mp4').length, 1, 'the shared ad init is fetched once');
  const out = await periodBlobBytes(resp);
  assert.deepEqual(out.slice(0, fixtures.get('v-main-init.mp4').byteLength), fixtures.get('v-main-init.mp4'));
});

/**
 * Installs a fetch stub for byte-range tests. rangeAware true answers a Range request with 206 and the
 * slice; false ignores Range and answers 200 with the whole file. declaredLengths maps a file name to a
 * Content-Length to announce instead of the real size. Records "name" or "name@Range" per request.
 */
function installRangeFetch(mpdXml, files, { rangeAware, declaredLengths = {}, failing = new Set() }) {
  const log = [];
  globalThis.fetch = async (url, init = {}) => {
    const name = String(url).slice(PERIOD_TEST_ORIGIN.length);
    const range = init.headers && init.headers.Range ? init.headers.Range : '';
    log.push(range ? `${name}@${range}` : name);
    if (name === 'vod.mpd') {
      return { ok: true, status: 200, headers: new Headers(), text: async () => mpdXml };
    }
    if (failing.has(name)) {
      return { ok: false, status: 404, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const bytes = files.get(name);
    assert.ok(bytes, `Unexpected URL fetched: ${name}`);
    let body = bytes;
    let status = 200;
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (rangeAware && match) {
      body = bytes.slice(Number(match[1]), Number(match[2]) + 1);
      status = 206;
    }
    const declared = !(rangeAware && match) && declaredLengths[name] ? declaredLengths[name] : body.byteLength;
    return {
      ok: true,
      status,
      headers: new Headers({ 'content-length': String(declared) }),
      arrayBuffer: async () => body.slice().buffer
    };
  };
  return log;
}

test('DASH build reuses a prefetched byte-range init by URL and range and fetches it once', async () => {
  const fixtures = periodFixtures();
  const mainInit = fixtures.get('v-main-init.mp4');
  const adInit = fixtures.get('v-ad-init.mp4');
  const all = new Uint8Array(mainInit.byteLength + adInit.byteLength);
  all.set(mainInit, 0);
  all.set(adInit, mainInit.byteLength);
  fixtures.set('v-all.mp4', all);
  const mainRange = `0-${mainInit.byteLength - 1}`;
  const adRange = `${mainInit.byteLength}-${all.byteLength - 1}`;
  const periods = [
    { name: 'm1', videoInit: 'v-all.mp4', videoInitRange: mainRange, durationSec: 6 },
    { name: 'ad', videoInit: 'v-all.mp4', videoInitRange: adRange, durationSec: 2 },
    { name: 'm2', videoInit: 'v-all.mp4', videoInitRange: mainRange, durationSec: 6 }
  ];
  const log = installRangeFetch(buildPeriodsMpd(periods), fixtures, { rangeAware: true });
  const resp = await dispatchPeriodsBuild('periods-range-init', { audioUrl: '' });
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, 2);
  assert.equal(log.filter((name) => name === `v-all.mp4@bytes=${mainRange}`).length, 1, 'main init fetched once');
  assert.equal(log.filter((name) => name === `v-all.mp4@bytes=${adRange}`).length, 1, 'ad init fetched once');
  assert.equal(log.includes('v-ad.m4s'), false);
  const out = await periodBlobBytes(resp);
  assert.deepEqual(out.slice(0, mainInit.byteLength), mainInit);
});

const RANGE_CAP_FILE_BYTES = 100 * 1024 * 1024;
const RANGE_CAP_DECLARED_BYTES = 450 * 1024 * 1024;

function buildRangeCapFixtures(fixtures) {
  const init = fixtures.get('v-main-init.mp4');
  const file = new Uint8Array(RANGE_CAP_FILE_BYTES);
  file.set(init, 0);
  fixtures.set('v-all.mp4', file);
  return `0-${init.byteLength - 1}`;
}

test('size cap: a byte-range init on a server that ignores Range stays charged on a doubt path', async () => {
  const fixtures = periodFixtures();
  const range = buildRangeCapFixtures(fixtures);
  const periods = [
    { name: 'm1', videoInit: 'v-all.mp4', videoInitRange: range },
    { name: 'ad', videoInit: 'v-ad-init.mp4' }
  ];
  // The second init cannot be fetched: doubt, so every period is merged and v-ad.m4s is fetched.
  installRangeFetch(buildPeriodsMpd(periods), fixtures, {
    rangeAware: false,
    declaredLengths: { 'v-ad.m4s': RANGE_CAP_DECLARED_BYTES },
    failing: new Set(['v-ad-init.mp4'])
  });
  const resp = await dispatchPeriodsBuild('periods-cap-doubt', { audioUrl: '', concurrency: 1 });
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'STREAM_TOO_LARGE');
});

test('size cap: a single-init byte-range manifest is charged the whole body once (no filter involved)', async () => {
  const fixtures = periodFixtures();
  const range = buildRangeCapFixtures(fixtures);
  const periods = [
    { name: 'm1', videoInit: 'v-all.mp4', videoInitRange: range },
    { name: 'm2', videoInit: 'v-all.mp4', videoInitRange: range }
  ];
  installRangeFetch(buildPeriodsMpd(periods), fixtures, {
    rangeAware: false,
    declaredLengths: { 'v-m2.m4s': RANGE_CAP_DECLARED_BYTES }
  });
  const resp = await dispatchPeriodsBuild('periods-cap-single', { audioUrl: '', concurrency: 1 });
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'STREAM_TOO_LARGE');
});

test('DASH build keeps video and audio on the same period set when only the audio init differs', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' },
    { name: 'ad', videoInit: 'v-main-init.mp4', audioInit: 'a-ad-init.mp4' },
    { name: 'm2', videoInit: 'v-main-init.mp4', audioInit: 'a-main-init.mp4' }
  ];
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-audio-differs');
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, PERIOD_TEST_SEGMENT_SEC);
  assert.equal(log.includes('v-ad.m4s'), false, 'the video of a period dropped for its audio is dropped too');
  assert.equal(log.includes('a-ad.m4s'), false);
  assert.ok(log.includes('v-m1.m4s') && log.includes('v-m2.m4s'));
});

test('DASH audio-only build filters on the audio track and reports the audio duration', async () => {
  const fixtures = periodFixtures();
  const log = installPeriodsFetch(buildPeriodsMpd(MAIN_AD_MAIN_PERIODS), fixtures);
  const resp = await dispatchPeriodsBuild('periods-audio-only', { audioOnly: true });
  assert.equal(resp.ok, true);
  assert.equal(resp.excludedDurationSec, PERIOD_TEST_SEGMENT_SEC);
  assert.equal(log.includes('a-ad.m4s'), false);
  assert.equal(log.includes('v-m1.m4s'), false);
});

// Rule changed: more distinct inits than MAX_DASH_PERIOD_INIT_FETCHES used to drop the periods beyond
// the cap; it now means no filtering at all (every period merged, no init fetched to compare).
test('DASH build with more distinct inits than MAX_DASH_PERIOD_INIT_FETCHES leaves the plan unfiltered', async () => {
  const total = LIMITS.MAX_DASH_PERIOD_INIT_FETCHES + 2;
  const fixtures = new Map();
  const periods = [];
  for (let i = 0; i < total; i += 1) {
    fixtures.set(`v-init-${i}.mp4`, makeSignedFmp4Init(1, 'vide', 'avc1-main'));
    fixtures.set(`v-p${i}.m4s`, makeMediaChunk(1, 0x10 + i));
    periods.push({ name: `p${i}`, videoInit: `v-init-${i}.mp4` });
  }
  const log = installPeriodsFetch(buildPeriodsMpd(periods), fixtures);
  const resp = await dispatchPeriodsBuild('periods-cap', { audioUrl: '' });
  assert.equal(resp.ok, true);
  assert.equal(log.filter((name) => /^v-init-/.test(name)).length, 1, 'only the init of the build is fetched');
  assert.equal('excludedDurationSec' in resp, false);
  assert.equal(log.filter((name) => /^v-p\d+\.m4s$/.test(name)).length, total);
});

function installRefererRequester(handler) {
  const calls = [];
  offscreenModule.setRefererScopeRequester(async (requestId, urls) => {
    calls.push({ requestId, urls: [...urls], fetchesBefore: null });
    return handler ? handler(requestId, urls, calls.length) : { ok: true, added: urls.length };
  });
  return calls;
}

function hostsOf(urls) {
  return urls.map((url) => new URL(url).host).sort();
}

test('offscreen asks for Referer scope once per distinct host before the first segment or init fetch', async () => {
  const hlsText = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MAP:URI="https://init.example.net/init.mp4"',
    '#EXTINF:2.0,',
    'https://edge-a.example.org/s1.m4s',
    '#EXTINF:2.0,',
    'https://edge-a.example.org/s2.m4s',
    '#EXTINF:2.0,',
    'https://edge-b.example.org/s3.m4s',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const init = makeFmp4Init(1);
  const seg = makeMediaChunk(1, 0x01);
  const log = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    log.push(target);
    if (target.endsWith('media.m3u8')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => hlsText };
    }
    const bytes = target.endsWith('init.mp4') ? init : seg;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      arrayBuffer: async () => bytes.slice().buffer
    };
  };
  const calls = [];
  offscreenModule.setRefererScopeRequester(async (requestId, urls) => {
    calls.push({ requestId, urls: [...urls], fetchLogLength: log.length });
    return { ok: true, added: urls.length };
  });
  try {
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'referer-hls',
      playlistUrl: 'https://cdn.example.com/hls/media.m3u8',
      originalUrl: 'https://cdn.example.com/hls/media.m3u8'
    });
    assert.equal(resp.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].requestId, 'referer-hls');
    assert.deepEqual(hostsOf(calls[0].urls), ['edge-a.example.org', 'edge-b.example.org', 'init.example.net']);
    assert.equal(calls[0].fetchLogLength, 1, 'only the playlist was fetched before the request');
  } finally {
    offscreenModule.setRefererScopeRequester(null);
    globalThis.fetch = prevFetch;
  }
});

test('offscreen includes the key host and the period init hosts, and caps the list', async () => {
  const keyPlaylist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.net/k.bin"',
    '#EXTINF:2.0,',
    'seg1.ts',
    '#EXT-X-ENDLIST'
  ].join('\n');
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('keyed.m3u8')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => keyPlaylist };
    }
    return { ok: false, status: 404, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const calls = installRefererRequester();
  try {
    await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'referer-key',
      playlistUrl: 'https://cdn.example.com/hls/keyed.m3u8',
      originalUrl: 'https://cdn.example.com/hls/keyed.m3u8'
    });
    assert.deepEqual(hostsOf(calls[0].urls), ['cdn.example.com', 'keys.example.net']);

    const total = LIMITS.MAX_REFERER_SCOPE_EXTEND_URLS + 10;
    const manyHosts = ['#EXTM3U', '#EXT-X-TARGETDURATION:2'];
    for (let i = 0; i < total; i += 1) {
      manyHosts.push('#EXTINF:2.0,', `https://host-${i}.example.org/s.ts`);
    }
    manyHosts.push('#EXT-X-ENDLIST');
    globalThis.fetch = async (url) => (
      String(url).endsWith('many.m3u8')
        ? { ok: true, status: 200, headers: new Headers(), text: async () => manyHosts.join('\n') }
        : { ok: false, status: 404, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) }
    );
    await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB,
      requestId: 'referer-many',
      playlistUrl: 'https://cdn.example.com/hls/many.m3u8',
      originalUrl: 'https://cdn.example.com/hls/many.m3u8'
    });
    assert.equal(calls[1].urls.length, LIMITS.MAX_REFERER_SCOPE_EXTEND_URLS);
  } finally {
    offscreenModule.setRefererScopeRequester(null);
    globalThis.fetch = prevFetch;
  }
});

test('offscreen requests the Referer scope for the period init hosts of a DASH build before fetching them', async () => {
  const fixtures = periodFixtures();
  const periods = [
    { name: 'm1', videoInit: 'v-main-init.mp4' },
    { name: 'ad', videoInit: 'https://ads.example.net/v-ad-init.mp4' }
  ];
  const log = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    log.push(target);
    if (target.endsWith('vod.mpd')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => buildPeriodsMpd(periods) };
    }
    const name = target.slice(target.lastIndexOf('/') + 1);
    const bytes = fixtures.get(name) || makeMediaChunk(1, 0x01);
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(bytes.byteLength) }),
      arrayBuffer: async () => bytes.slice().buffer
    };
  };
  const calls = [];
  offscreenModule.setRefererScopeRequester(async (requestId, urls) => {
    calls.push({ urls: [...urls], fetchLogLength: log.length });
    return { ok: true, added: urls.length };
  });
  try {
    const resp = await dispatchPeriodsBuild('referer-dash', { audioUrl: '' });
    assert.equal(resp.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(hostsOf(calls[0].urls), ['ads.example.net', 'cdn.example.com']);
    assert.equal(calls[0].fetchLogLength, 1);
  } finally {
    offscreenModule.setRefererScopeRequester(null);
    globalThis.fetch = prevFetch;
  }
});

test('offscreen ignores a failed Referer scope request and proceeds', async () => {
  const fixtures = periodFixtures();
  installPeriodsFetch(buildPeriodsMpd([{ name: 'm1', videoInit: 'v-main-init.mp4' }]), fixtures);
  installRefererRequester(() => ({ ok: false }));
  try {
    const resp = await dispatchPeriodsBuild('referer-fail', { audioUrl: '' });
    assert.equal(resp.ok, true);
  } finally {
    offscreenModule.setRefererScopeRequester(null);
    globalThis.fetch = prevFetch;
  }
});

test('a build cancelled while the Referer scope request is pending never starts fetching segments', async () => {
  const fixtures = periodFixtures();
  const log = installPeriodsFetch(buildPeriodsMpd([{ name: 'm1', videoInit: 'v-main-init.mp4' }]), fixtures);
  let releaseRequest;
  const requestHeld = new Promise((resolve) => {
    releaseRequest = resolve;
  });
  let requested = false;
  offscreenModule.setRefererScopeRequester(async () => {
    requested = true;
    await requestHeld;
    return { ok: true, added: 1 };
  });
  try {
    const pendingBuild = dispatchPeriodsBuild('referer-cancel', { audioUrl: '' });
    for (let i = 0; i < 50 && !requested; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requested, true);
    await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD,
      requestId: 'referer-cancel'
    });
    const result = await pendingBuild;
    assert.equal(result.ok, false);
    assert.equal(result.error, 'DOWNLOAD_CANCELLED');
    releaseRequest();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(log, ['vod.mpd'], 'nothing but the manifest was fetched');
  } finally {
    releaseRequest();
    offscreenModule.setRefererScopeRequester(null);
    globalThis.fetch = prevFetch;
  }
});

test('live recording asks for Referer scope again only when a poll reveals a new host', async () => {
  const vInit = makeFmp4Init(1);
  const seg = makeMediaChunk(1, 0x11);
  let playlistPolls = 0;
  const prevSendMessage = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && msg.isLiveRecord && msg.done >= 3 && msg.total === 0) {
      queueMicrotask(() => {
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
          requestId: 'live-referer'
        });
      });
    }
    return { ok: true };
  };
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('live.m3u8')) {
      playlistPolls += 1;
      const lines = playlistPolls === 1
        ? ['#EXT-X-MEDIA-SEQUENCE:10', '#EXT-X-MAP:URI="live_init.mp4"', '#EXTINF:2.0,', 'live_seg1.m4s', '#EXTINF:2.0,', 'live_seg2.m4s']
        : ['#EXT-X-MEDIA-SEQUENCE:11', '#EXT-X-MAP:URI="live_init.mp4"', '#EXTINF:2.0,', 'live_seg2.m4s', '#EXTINF:2.0,', 'https://edge2.example.net/live/live_seg3.m4s'];
      const body = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', ...lines].join('\n');
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => body };
    }
    const bytes = target.endsWith('live_init.mp4') ? vInit : seg;
    return { ok: true, status: 200, headers: { get: () => String(bytes.byteLength) }, arrayBuffer: async () => bytes.slice().buffer };
  };
  const calls = installRefererRequester();
  try {
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE,
      requestId: 'live-referer',
      playlistUrl: 'https://cdn.example.com/live/live.m3u8',
      originalUrl: 'https://cdn.example.com/live/live.m3u8',
      pollIntervalMs: 10
    });
    assert.equal(resp.ok, true);
    assert.equal(playlistPolls, 2);
    assert.equal(calls.length, 2);
    assert.deepEqual(hostsOf(calls[0].urls), ['cdn.example.com']);
    assert.deepEqual(hostsOf(calls[1].urls), ['edge2.example.net']);
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSendMessage;
    offscreenModule.setRefererScopeRequester(null);
    globalThis.fetch = prevFetch;
  }
});

test('audio decode pre-check estimates float32 PCM for Opus (stereo) and WAV (one channel) (OF-1)', async () => {
  const { decodeMediaPartsToAudioBlob } = await import('../src/offscreen/audio_transcoder.js');
  const prevAudioCtx = globalThis.AudioContext;
  let decodeCalls = 0;
  globalThis.AudioContext = class FakeAudioContext {
    async decodeAudioData() {
      decodeCalls += 1;
      return { numberOfChannels: 1, sampleRate: 8000, length: 8000, getChannelData: () => new Float32Array(8000) };
    }
    async close() {}
  };
  try {
    const int16BytesPerSec = LIMITS.WAV_ESTIMATE_SAMPLE_RATE * LIMITS.WAV_ESTIMATE_CHANNELS * 2;
    // Fits the PCM cap as 16-bit samples but exceeds it as the decoded float32 samples
    const betweenSec = Math.floor((LIMITS.MAX_DECODED_PCM_BYTES / int16BytesPerSec) * 0.75);
    assert.ok(betweenSec * int16BytesPerSec < LIMITS.MAX_DECODED_PCM_BYTES);
    assert.ok(betweenSec * int16BytesPerSec * 2 > LIMITS.MAX_DECODED_PCM_BYTES);
    await assert.rejects(
      decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'opus', { durationHintSec: betweenSec }),
      /STREAM_TOO_LARGE/
    );
    assert.equal(decodeCalls, 0);
    // WAV decodes the same float32 PCM, bounded by the same cap. Its pre-decode estimate assumes one
    // channel, so a duration that only a stereo file would exceed still reaches the exact check (a
    // mono file of that length fits, and the decoded size decides after decoding).
    const wavOk = await decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: betweenSec });
    assert.equal(wavOk.extension, 'wav');
    assert.equal(decodeCalls, 1);
    const monoFloat32BytesPerSec = LIMITS.WAV_ESTIMATE_SAMPLE_RATE * LIMITS.WAV_PRECHECK_CHANNELS * 4;
    const justUnderSec = Math.floor(LIMITS.MAX_DECODED_PCM_BYTES / monoFloat32BytesPerSec);
    const justUnder = await decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: justUnderSec });
    assert.equal(justUnder.extension, 'wav');
    assert.equal(decodeCalls, 2);
    await assert.rejects(
      decodeMediaPartsToAudioBlob([new Uint8Array(8)], 'wav', { durationHintSec: justUnderSec + 1 }),
      /STREAM_TOO_LARGE/
    );
    assert.equal(decodeCalls, 2);
  } finally {
    globalThis.AudioContext = prevAudioCtx;
  }
});

test('tab capture reports the size cap on its result and leaves the flag out without a cap (OF-4)', async () => {
  // 150 bytes of headroom, share of one capture: two chunks of 50 fit, the third does not
  const capped = await runCappedTabCapture({ headroomBytes: 150, requestId: 'tab-cap-flag-1' });
  const expectedCap = Math.floor(150 * LIMITS.TAB_CAPTURE_DISK_QUOTA_SHARE);
  assert.equal(capped.result.liveEndReason, LIVE_RECORD_END_REASONS.SIZE_CAP);
  assert.equal(capped.result.liveCapBytes, expectedCap);

  const free = await runCappedTabCapture({ headroomBytes: undefined, requestId: 'tab-cap-flag-2' });
  assert.equal('liveEndReason' in free.result, false);
  assert.equal('liveCapBytes' in free.result, false);
});

test('live DASH refresh keeps the recorded variant when two quality groups share a representation id (S4)', async () => {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x35])]);
  const moov = buildIsoBox('moov', [new Uint8Array(12)]);
  const init = new Uint8Array(ftyp.byteLength + moov.byteLength);
  init.set(ftyp, 0);
  init.set(moov, ftyp.byteLength);
  const media = buildIsoBox('mdat', [new Uint8Array([1, 2, 3])]);

  const group = (width, height, bandwidth, prefix, count) => `
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v" bandwidth="${bandwidth}" width="${width}" height="${height}">
        <SegmentList><Initialization sourceURL="${prefix}-init.mp4"/>
          ${Array.from({ length: count }, (_, i) => `<SegmentURL media="${prefix}${i + 1}.m4s"/>`).join('')}
        </SegmentList>
      </Representation>
    </AdaptationSet>`;
  const makeMpd = (count) => `<MPD type="dynamic"><Period>
    ${group(1920, 1080, 3000000, 'hi', count)}${group(1280, 720, 1500000, 'lo', count)}
  </Period></MPD>`;

  let mpdFetches = 0;
  const requested = [];
  const prevSendMessage = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS && msg.done >= 2) {
      queueMicrotask(() => {
        dispatchOffscreenMessage({
          target: 'offscreen',
          type: MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD,
          requestId: 'live-dash-shared-id'
        });
      });
    }
  };
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.endsWith('live.mpd')) {
      mpdFetches += 1;
      const body = makeMpd(mpdFetches === 1 ? 1 : 2);
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => body };
    }
    requested.push(target.slice(target.lastIndexOf('/') + 1));
    const data = target.endsWith('init.mp4') ? init : media;
    return { ok: true, status: 200, headers: { get: () => String(data.byteLength) }, arrayBuffer: async () => data.slice().buffer };
  };

  try {
    const resp = await dispatchOffscreenMessage({
      target: 'offscreen',
      type: MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE,
      requestId: 'live-dash-shared-id',
      playlistUrl: 'https://cdn.example.com/dash/live.mpd',
      originalUrl: 'https://cdn.example.com/dash/live.mpd',
      qualityPreference: QUALITY_PREFERENCES.LOWEST,
      pollIntervalMs: 10
    });
    assert.equal(resp.ok, true, resp.error);
    assert.ok(mpdFetches >= 2);
    assert.deepEqual(requested.filter((name) => name.startsWith('hi')), []);
    assert.ok(requested.includes('lo2.m4s'));
  } finally {
    globalThis.chrome.runtime.sendMessage = prevSendMessage;
  }
});

test('live recording aborts the sibling fetches of a failed video batch (OF-6)', async () => {
  const fixture = buildFmp4Fixture({ segmentCount: 6, live: true, withAudio: false });
  const opfs = installFakeOpfs();
  const siblingSignals = [];
  try {
    installRoutedFetch(fixture);
    const routed = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      const target = String(url);
      if (target.endsWith('v1.m4s')) {
        return Promise.resolve(notFoundResponse());
      }
      if (target.endsWith('v2.m4s')) {
        // A sibling that never completes on its own: it only ends when its signal is aborted
        const signal = init && init.signal;
        siblingSignals.push(signal);
        return new Promise((resolve, reject) => {
          if (signal) {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }
        });
      }
      return routed(url, init);
    };
    const resp = await recordLiveForTest({
      requestId: 'live-abort-siblings-1',
      url: fixture.entryUrl,
      extra: { concurrency: LIVE_TEST_CONCURRENCY }
    });
    assert.equal(resp.ok, false);
    assert.ok(siblingSignals.length > 0, 'the sibling segment was requested');
    assert.ok(siblingSignals.every((signal) => signal && signal.aborted), 'the sibling fetch was aborted');
  } finally {
    globalThis.fetch = prevFetch;
    opfs.restore();
  }
});

test('direct subtitle downloads keep only a known subtitle extension from the URL (OF-8)', async () => {
  const serveSubtitle = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => 'subtitle body'
  });
  globalThis.fetch = serveSubtitle;
  const run = (name) => dispatchOffscreenMessage({
    target: 'offscreen',
    type: MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB,
    requestId: `sub-ext-${name}`,
    subtitleUrl: `https://cdn.example.com/subs/${name}`
  });
  const bad = await run('en.bat');
  assert.equal(bad.ok, true, bad.error);
  assert.equal(bad.outputExtension, DEFAULT_FILENAMES.SUBTITLE_EXT);
  const ttml = await run('en.ttml');
  assert.equal(ttml.ok, true, ttml.error);
  assert.equal(ttml.outputExtension, 'ttml');
});
