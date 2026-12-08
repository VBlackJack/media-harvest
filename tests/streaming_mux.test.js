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
import { buildIsoBox, countTracksInInit } from '../src/shared/fmp4_muxer.js';
import { buildEbmlElement, parseEbmlElements } from '../src/shared/webm_muxer.js';
import {
  createDualFmp4StreamMuxer,
  createDualWebmStreamMuxer,
  createIncrementalTsTransmuxer
} from '../src/shared/streaming_mux.js';
import {
  buildAdtsSegments,
  buildTsVideoSegments,
  concatBytes,
  describeFmp4,
  loadMuxjs,
  totalSamples
} from './live_media_fixtures.js';

const REAL_SEGMENT_COUNT = 4;
const REAL_VIDEO_FRAMES_PER_SEGMENT = 5;
const REAL_AUDIO_FRAMES_PER_SEGMENT = 7;
const EXPECTED_TRACK_COUNT = 2;
const BOX_HEADER_BYTES = 8;
const BOX_TYPE_OFFSET = 4;
const NOT_PUSHED_MESSAGE = "Cannot read properties of undefined (reading 'flush')";

/**
 * Fake mux.js Transmuxer: every flush emits one init + one fragment per pending push. Like the real
 * one, it throws when flushed or ended before its first push.
 */
function createFakeTransmuxerCtor(log = []) {
  const FAKE_INIT = makeFmp4Init(1);
  return class FakeTransmuxer {
    constructor() {
      this._handlers = [];
      this._pending = [];
      this._pushed = false;
    }
    on(event, fn) {
      if (event === 'data') {
        this._handlers.push(fn);
      }
    }
    push(chunk) {
      log.push('push');
      this._pushed = true;
      this._pending.push(chunk[0]);
    }
    flush() {
      if (!this._pushed) {
        throw new TypeError(NOT_PUSHED_MESSAGE);
      }
      log.push('flush');
      for (const byte of this._pending) {
        for (const fn of this._handlers) {
          fn({ initSegment: FAKE_INIT, data: makeFmp4Frag(1, byte) });
        }
      }
      this._pending = [];
    }
    endTimeline() {
      if (!this._pushed) {
        throw new TypeError(NOT_PUSHED_MESSAGE);
      }
      log.push('endTimeline');
    }
  };
}

function makeFmp4Init(trackId) {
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

function makeFmp4Frag(trackId, fillByte) {
  const tfhd = new Uint8Array(12);
  new DataView(tfhd.buffer).setUint32(4, trackId, false);
  const moof = buildIsoBox('moof', [buildIsoBox('traf', [buildIsoBox('tfhd', [tfhd])])]);
  const mdat = buildIsoBox('mdat', [new Uint8Array([fillByte, fillByte])]);
  const out = new Uint8Array(moof.byteLength + mdat.byteLength);
  out.set(moof, 0);
  out.set(mdat, moof.byteLength);
  return out;
}

function makeAdtsFrame(fill = 0x55, claimedLength = 19) {
  const frame = new Uint8Array(19);
  frame[0] = 0xff;
  frame[1] = 0xf1;
  frame[2] = (1 << 6) | (3 << 2);
  frame[3] = (2 << 6) | ((claimedLength >> 11) & 0x03);
  frame[4] = (claimedLength >> 3) & 0xff;
  frame[5] = ((claimedLength & 0x07) << 5) | 0x1f;
  frame[6] = 0xfc;
  frame.fill(fill, 7);
  return frame;
}

test('createIncrementalTsTransmuxer only flushes when asked and returns init once with fragments', () => {
  const log = [];
  const tx = createIncrementalTsTransmuxer(createFakeTransmuxerCtor(log));
  tx.push(new Uint8Array([0xaa]));
  tx.push(new Uint8Array([0xbb]));
  assert.deepEqual(log, ['push', 'push']);
  const out = tx.flush();
  assert.deepEqual(Array.from(out.initSegment), Array.from(makeFmp4Init(1)));
  assert.equal(out.fragments.length, 2);
  assert.deepEqual(Array.from(out.fragments[1]), Array.from(makeFmp4Frag(1, 0xbb)));
  assert.equal(tx.flush().fragments.length, 0);
});

test('createIncrementalTsTransmuxer closes the timeline on discontinuity and on endTimeline flush', () => {
  const log = [];
  const tx = createIncrementalTsTransmuxer(createFakeTransmuxerCtor(log));
  tx.push(new Uint8Array([1]));
  tx.push(new Uint8Array([2]), { discontinuity: true });
  tx.flush({ endTimeline: true });
  assert.deepEqual(log, ['push', 'endTimeline', 'flush', 'push', 'flush', 'endTimeline']);
});

test('dual fMP4 muxer defers pairs until both inits are known and then writes the merged header first', () => {
  const muxer = createDualFmp4StreamMuxer({
    TransmuxerCtor: createFakeTransmuxerCtor(),
    videoInit: makeFmp4Init(1),
    audioInit: null,
    videoSegmentCount: 3,
    audioSegmentCount: 3
  });
  assert.equal(muxer.start().length, 0);
  // Audio is TS here: the first pair carries both, the audio init comes from the transmuxer.
  const first = muxer.pushPair(0, makeFmp4Frag(1, 0xaa), new Uint8Array([0x47]));
  assert.ok(first.length >= 3);
  assert.equal(countTracksInInit(concatInitParts(first)), 2);
});

function concatInitParts(parts) {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

test('dual fMP4 muxer with both inits emits the header from start() and fragments per pair', () => {
  const muxer = createDualFmp4StreamMuxer({
    videoInit: makeFmp4Init(1),
    audioInit: makeFmp4Init(1)
  });
  const header = muxer.start();
  assert.ok(header.length > 0);
  assert.equal(countTracksInInit(concatInitParts(header)), 2);
  const parts = muxer.pushPair(0, makeFmp4Frag(1, 0xaa), makeFmp4Frag(1, 0xbb));
  assert.equal(parts.length, 2);
  assert.deepEqual(muxer.finish(), []);
});

test('dual fMP4 muxer holds pairs back until the header exists and enforces the pending limit', () => {
  const muxer = createDualFmp4StreamMuxer({
    videoInit: makeFmp4Init(1),
    audioInit: null,
    maxPendingPairs: 2
  });
  // No transmuxer and no audio init: the header can never be built.
  assert.deepEqual(muxer.pushPair(0, makeFmp4Frag(1, 1), null), []);
  assert.deepEqual(muxer.pushPair(1, makeFmp4Frag(1, 2), null), []);
  assert.throws(() => muxer.pushPair(2, makeFmp4Frag(1, 3), null), /HLS_EMPTY/);
});

test('dual fMP4 muxer finish() throws HLS_EMPTY when nothing was produced', () => {
  const muxer = createDualFmp4StreamMuxer({ videoInit: makeFmp4Init(1), audioInit: null });
  assert.throws(() => muxer.finish(), /HLS_EMPTY/);
});

test('dual fMP4 muxer flushes TS tracks per window and closes the timeline in finish()', () => {
  const videoLog = [];
  let created = 0;
  const logs = [videoLog, []];
  const Ctor = class extends createFakeTransmuxerCtor() {
    constructor() {
      super();
      this._log = logs[created];
      created += 1;
    }
    push(chunk) {
      this._log.push('push');
      super.push(chunk);
    }
    flush() {
      this._log.push('flush');
      super.flush();
    }
    endTimeline() {
      this._log.push('endTimeline');
    }
  };
  const muxer = createDualFmp4StreamMuxer({
    TransmuxerCtor: Ctor,
    videoInit: null,
    audioInit: makeFmp4Init(1),
    flushWindowSegments: 2
  });
  assert.deepEqual(muxer.pushPair(0, new Uint8Array([1]), makeFmp4Frag(1, 9)), []);
  assert.deepEqual(videoLog, ['push']);
  const afterWindow = muxer.pushPair(1, new Uint8Array([2]), makeFmp4Frag(1, 9));
  assert.deepEqual(videoLog, ['push', 'push', 'flush']);
  assert.ok(afterWindow.length > 0);
  muxer.pushPair(2, new Uint8Array([3]), null);
  const tail = muxer.finish();
  assert.deepEqual(videoLog, ['push', 'push', 'flush', 'push', 'flush', 'endTimeline']);
  assert.ok(tail.length > 0);
});

test('dual fMP4 muxer skips an ADTS segment without decodable frames', () => {
  const muxer = createDualFmp4StreamMuxer({
    TransmuxerCtor: createFakeTransmuxerCtor(),
    videoInit: makeFmp4Init(1),
    audioInit: null
  });
  // Header claims a frame longer than the segment, so no frame can be extracted.
  const truncated = makeAdtsFrame(0x11, 200);
  assert.deepEqual(muxer.pushPair(0, makeFmp4Frag(1, 1), truncated), []);
  const parts = muxer.pushPair(1, makeFmp4Frag(1, 2), makeAdtsFrame(0x22));
  // Merged header (init parts) + video fragment + audio fragment.
  assert.ok(parts.length >= 4);
  assert.equal(countTracksInInit(concatInitParts(parts.slice(0, parts.length - 2))), 2);
});

test('dual WebM muxer emits the merged prefix once then video and rewritten audio clusters', () => {
  const buildWebm = (trackNumber, payload) => {
    const ebml = buildEbmlElement(0x1a45dfa3, [buildEbmlElement(0x4282, [new TextEncoder().encode('webm')])]);
    const info = buildEbmlElement(0x1549a966, [buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])])]);
    const tracks = buildEbmlElement(0x1654ae6b, [
      buildEbmlElement(0xae, [
        buildEbmlElement(0xd7, [new Uint8Array([trackNumber])]),
        buildEbmlElement(0x83, [new Uint8Array([trackNumber])])
      ])
    ]);
    const cluster = buildEbmlElement(0x1f43b675, [
      buildEbmlElement(0xe7, [new Uint8Array([0])]),
      buildEbmlElement(0xa3, [new Uint8Array([0x80 | trackNumber, 0x00, 0x00, 0x80, payload])])
    ]);
    return { init: new Uint8Array(Buffer.concat([ebml, buildEbmlElement(0x18538067, [info, tracks])])), cluster };
  };
  const video = buildWebm(1, 0xaa);
  const audio = buildWebm(1, 0xbb);
  const muxer = createDualWebmStreamMuxer({ videoInit: video.init, audioInit: audio.init });
  const first = muxer.pushPair(0, video.cluster, audio.cluster);
  assert.equal(first.length, 4 + 2);
  assert.deepEqual(muxer.pushPair(1, video.cluster, null).length, 1);
  assert.deepEqual(muxer.finish(), []);
});

function makeSounInit(trackId) {
  const ftyp = buildIsoBox('ftyp', [new Uint8Array([0x69, 0x73, 0x6f, 0x6d])]);
  const mvhd = new Uint8Array(100);
  new DataView(mvhd.buffer).setUint32(96, trackId + 1, false);
  const tkhd = new Uint8Array(84);
  new DataView(tkhd.buffer).setUint32(12, trackId, false);
  const hdlr = new Uint8Array(24);
  for (let i = 0; i < 4; i += 1) {
    hdlr[8 + i] = 'soun'.charCodeAt(i);
  }
  const trex = new Uint8Array(24);
  new DataView(trex.buffer).setUint32(4, trackId, false);
  const moov = buildIsoBox('moov', [
    buildIsoBox('mvhd', [mvhd]),
    buildIsoBox('trak', [buildIsoBox('tkhd', [tkhd]), buildIsoBox('mdia', [buildIsoBox('hdlr', [hdlr])])]),
    buildIsoBox('mvex', [buildIsoBox('trex', [trex])])
  ]);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  return out;
}

test('dual fMP4 muxer rejects a video init that already has audio only when rejectVideoInitWithAudio is set', () => {
  const withAudioInit = makeSounInit(1);
  const strict = createDualFmp4StreamMuxer({
    videoInit: withAudioInit,
    audioInit: makeFmp4Init(2),
    rejectVideoInitWithAudio: true
  });
  assert.throws(() => strict.start(), /VIDEO_INIT_HAS_AUDIO/);

  const lenient = createDualFmp4StreamMuxer({ videoInit: withAudioInit, audioInit: makeFmp4Init(2) });
  assert.ok(lenient.start().length > 0);

  const plainVideo = createDualFmp4StreamMuxer({
    videoInit: makeFmp4Init(1),
    audioInit: makeFmp4Init(2),
    rejectVideoInitWithAudio: true
  });
  assert.ok(plainVideo.start().length > 0);
});

test('dual WebM muxer keeps every audio block of a multi-cluster audio segment', () => {
  const ebml = buildEbmlElement(0x1a45dfa3, [buildEbmlElement(0x4282, [new TextEncoder().encode('webm')])]);
  const info = buildEbmlElement(0x1549a966, [buildEbmlElement(0x2ad7b1, [new Uint8Array([0x0f, 0x42, 0x40])])]);
  const makeInit = () => new Uint8Array(Buffer.concat([ebml, buildEbmlElement(0x18538067, [info, buildEbmlElement(0x1654ae6b, [
    buildEbmlElement(0xae, [buildEbmlElement(0xd7, [new Uint8Array([1])]), buildEbmlElement(0x83, [new Uint8Array([1])])])
  ])])]));
  const makeCluster = (ts, blocks) => buildEbmlElement(0x1f43b675, [
    buildEbmlElement(0xe7, [new Uint8Array([ts])]),
    ...blocks.map((payload) => buildEbmlElement(0xa3, [new Uint8Array([0x81, 0x00, 0x00, 0x80, payload])]))
  ]);
  const audioSegment = new Uint8Array(Buffer.concat([
    makeCluster(1, [0x01, 0x02]),
    makeCluster(2, [0x03]),
    makeCluster(3, [0x04])
  ]));
  const muxer = createDualWebmStreamMuxer({ videoInit: makeInit(), audioInit: makeInit() });
  assert.ok(muxer.start().length > 0);
  const parts = muxer.pushPair(0, makeCluster(1, [0xaa]), audioSegment);
  const bytes = new Uint8Array(Buffer.concat(parts));
  const perTrack = new Map();
  for (const cluster of parseEbmlElements(bytes)) {
    for (const child of parseEbmlElements(bytes, cluster.dataStart, cluster.end)) {
      if (child.id === 0xa3) {
        perTrack.set(child.data[0] & 0x7f, (perTrack.get(child.data[0] & 0x7f) || 0) + 1);
      }
    }
  }
  assert.equal(perTrack.get(1), 1);
  assert.equal(perTrack.get(2), 4);
});

const { Transmuxer: RealTransmuxer } = loadMuxjs();

/**
 * Drives a dual muxer over pairs of TS video and packed ADTS audio, then finishes it.
 * @param {object} options Extra createDualFmp4StreamMuxer options.
 * @param {Array<Uint8Array>} videoSegments
 * @param {Array<Uint8Array>} audioSegments
 * @returns {Uint8Array} Every written part, concatenated.
 */
function runDualMux(options, videoSegments, audioSegments) {
  const muxer = createDualFmp4StreamMuxer({ TransmuxerCtor: RealTransmuxer, ...options });
  const parts = [...muxer.start()];
  videoSegments.forEach((video, i) => {
    parts.push(...muxer.pushPair(i, video, audioSegments[i]));
  });
  parts.push(...muxer.finish());
  return concatBytes(parts);
}

test('flush and endTimeline before any push return no fragments', () => {
  const tx = createIncrementalTsTransmuxer(RealTransmuxer);
  assert.deepEqual(tx.flush(), { initSegment: null, fragments: [] });
  assert.deepEqual(tx.flush({ endTimeline: true }), { initSegment: null, fragments: [] });
  // A discontinuity on the very first push has no previous timeline to close.
  const [segment] = buildTsVideoSegments({ segmentCount: 1, framesPerSegment: REAL_VIDEO_FRAMES_PER_SEGMENT });
  tx.push(segment, { discontinuity: true });
  const out = tx.flush({ endTimeline: true });
  assert.ok(out.initSegment);
  assert.ok(out.fragments.length > 0);
});

for (const [label, counts] of [
  ['live-style finish', {}],
  ['VOD-style segment counts', { videoSegmentCount: REAL_SEGMENT_COUNT, audioSegmentCount: REAL_SEGMENT_COUNT }]
]) {
  test(`TS video + ADTS without init finishes with two tracks (${label})`, () => {
    const video = buildTsVideoSegments({ segmentCount: REAL_SEGMENT_COUNT, framesPerSegment: REAL_VIDEO_FRAMES_PER_SEGMENT });
    const audio = buildAdtsSegments({ segmentCount: REAL_SEGMENT_COUNT, framesPerSegment: REAL_AUDIO_FRAMES_PER_SEGMENT });
    const description = describeFmp4(runDualMux(counts, video, audio));
    assert.deepEqual(description.tracks.map((track) => track.handler), ['vide', 'soun']);
    const [videoTrack, audioTrack] = description.tracks;
    assert.equal(totalSamples(description, videoTrack.trackId), REAL_SEGMENT_COUNT * REAL_VIDEO_FRAMES_PER_SEGMENT);
    assert.equal(totalSamples(description, audioTrack.trackId), REAL_SEGMENT_COUNT * REAL_AUDIO_FRAMES_PER_SEGMENT);
  });
}

test('fMP4 video with init + ADTS finishes with audio', () => {
  const videoSegments = Array.from({ length: REAL_SEGMENT_COUNT }, (_, i) => makeFmp4Frag(1, i + 1));
  const audio = buildAdtsSegments({ segmentCount: REAL_SEGMENT_COUNT, framesPerSegment: REAL_AUDIO_FRAMES_PER_SEGMENT });
  const bytes = runDualMux({ videoInit: makeFmp4Init(1) }, videoSegments, audio);
  assert.equal(countTracksInInit(bytes), EXPECTED_TRACK_COUNT);
  const audioFragmentCount = describeFmp4Fragments(bytes);
  assert.ok(audioFragmentCount >= REAL_SEGMENT_COUNT * EXPECTED_TRACK_COUNT);
});

/**
 * @param {Uint8Array} bytes
 * @returns {number} Number of moof boxes in the stream.
 */
function describeFmp4Fragments(bytes) {
  return parseTopLevelTypes(bytes).filter((type) => type === 'moof').length;
}

/**
 * @param {Uint8Array} bytes
 * @returns {Array<string>}
 */
function parseTopLevelTypes(bytes) {
  const types = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = 0;
  while (cursor + BOX_HEADER_BYTES <= bytes.byteLength) {
    types.push(String.fromCharCode(...bytes.subarray(cursor + BOX_TYPE_OFFSET, cursor + BOX_HEADER_BYTES)));
    cursor += view.getUint32(cursor);
  }
  return types;
}
