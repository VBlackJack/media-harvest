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

/**
 * Decode-time gap closing between the kept periods of a multi-period DASH stream: canShift dry run
 * and closeKeptPeriodGaps (timeline and restart cases, two timescales, all-or-nothing writes).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIsoBox } from '../src/shared/fmp4_muxer.js';
import {
  canShiftChunkDecodeTimes,
  closeKeptPeriodGaps,
  readTrafTimings,
  shiftChunkDecodeTimes
} from '../src/shared/fmp4_timeline.js';

const VIDEO_TIMESCALE = 90000;
const AUDIO_TIMESCALE = 44100;
const VIDEO_TRACK_ID = 1;
const AUDIO_TRACK_ID = 2;
const VIDEO_SEGMENT_TICKS = 180000;
const AUDIO_SEGMENT_TICKS = 88200;
const FULL_BOX_BYTES = 4;
const TRUN_DURATION_AND_SIZE_FLAGS = 0x300;
const SAMPLE_BYTES = 8;
const TKHD_BODY_BYTES = 80;
const MDHD_BODY_BYTES = 20;
const TREX_BODY_BYTES = 24;
const TREX_DEFAULT_DURATION_OFFSET = 12;
const TFHD_DEFAULT_DURATION_FLAG = 0x08;
const DEFAULT_SAMPLE_COUNT = 10;
const TREX_SAMPLE_TICKS = 2400;
const TREX_SEGMENT_TICKS = DEFAULT_SAMPLE_COUNT * TREX_SAMPLE_TICKS;

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Builds a minimal init with one track: tkhd (id), mdhd (timescale) and hdlr. */
function buildInit(trackId, timescale, handler = 'vide', trexDuration = undefined) {
  const tkhd = new Uint8Array(TKHD_BODY_BYTES);
  new DataView(tkhd.buffer).setUint32(12, trackId);
  const mdhd = new Uint8Array(MDHD_BODY_BYTES);
  new DataView(mdhd.buffer).setUint32(12, timescale);
  const hdlr = new Uint8Array(24);
  for (let i = 0; i < 4; i += 1) {
    hdlr[8 + i] = handler.charCodeAt(i);
  }
  const trak = buildIsoBox('trak', [
    buildIsoBox('tkhd', [tkhd]),
    buildIsoBox('mdia', [buildIsoBox('mdhd', [mdhd]), buildIsoBox('hdlr', [hdlr])])
  ]);
  if (trexDuration === undefined) {
    return buildIsoBox('moov', [trak]);
  }
  const trex = new Uint8Array(TREX_BODY_BYTES);
  const trexView = new DataView(trex.buffer);
  trexView.setUint32(FULL_BOX_BYTES, trackId);
  trexView.setUint32(TREX_DEFAULT_DURATION_OFFSET, trexDuration);
  return buildIsoBox('moov', [trak, buildIsoBox('mvex', [buildIsoBox('trex', [trex])])]);
}

/**
 * `samples` and `noDurations` build a trun that carries no sample durations; `tfhdDefault` adds a
 * default_sample_duration to the tfhd.
 */
function buildTraf({ trackId, time, duration, version, samples = 1, noDurations = false, tfhdDefault = undefined }) {
  const tfhd = new Uint8Array(FULL_BOX_BYTES + 4 + (tfhdDefault === undefined ? 0 : 4));
  const tfhdView = new DataView(tfhd.buffer);
  tfhdView.setUint32(FULL_BOX_BYTES, trackId);
  if (tfhdDefault !== undefined) {
    tfhdView.setUint32(0, TFHD_DEFAULT_DURATION_FLAG);
    tfhdView.setUint32(FULL_BOX_BYTES + 4, tfhdDefault);
  }
  const tfdt = new Uint8Array(FULL_BOX_BYTES + (version === 1 ? 8 : 4));
  const tfdtView = new DataView(tfdt.buffer);
  tfdtView.setUint32(0, version << 24);
  if (version === 1) {
    tfdtView.setBigUint64(FULL_BOX_BYTES, BigInt(time));
  } else {
    tfdtView.setUint32(FULL_BOX_BYTES, time);
  }
  const trun = new Uint8Array(FULL_BOX_BYTES + 4 + (noDurations ? 0 : SAMPLE_BYTES));
  const trunView = new DataView(trun.buffer);
  if (noDurations) {
    trunView.setUint32(FULL_BOX_BYTES, samples);
  } else {
    trunView.setUint32(0, TRUN_DURATION_AND_SIZE_FLAGS);
    trunView.setUint32(FULL_BOX_BYTES, 1);
    trunView.setUint32(FULL_BOX_BYTES + 4, duration);
  }
  return buildIsoBox('traf', [buildIsoBox('tfhd', [tfhd]), buildIsoBox('tfdt', [tfdt]), buildIsoBox('trun', [trun])]);
}

/** One moof/mdat holding one traf per entry of `trafs`. */
function buildSegment(trafs) {
  return concat([buildIsoBox('moof', trafs.map(buildTraf)), buildIsoBox('mdat', [new Uint8Array(4)])]);
}

function seg(trackId, time, duration, version = 1) {
  return buildSegment([{ trackId, time, duration, version }]);
}

function startOf(segment) {
  return Math.min(...readTrafTimings(segment).map((t) => t.baseDecodeTime));
}

function endOf(segment) {
  return Math.max(...readTrafTimings(segment).map((t) => t.baseDecodeTime + t.duration));
}

/** Asserts that every segment starts exactly where the previous one ended. */
function assertContiguous(segments, label) {
  for (let i = 1; i < segments.length; i += 1) {
    assert.equal(startOf(segments[i]), endOf(segments[i - 1]), `${label}: segment ${i} follows segment ${i - 1}`);
  }
}

function snapshot(tracks) {
  return tracks.map((track) => track.segments.map((s) => new Uint8Array(s)));
}

function assertUntouched(tracks, before) {
  tracks.forEach((track, t) => track.segments.forEach((s, i) => assert.deepEqual(s, before[t][i], `track ${t} segment ${i}`)));
}

/**
 * Two tracks, three kept periods (indices 0, 2, 3), two segments per period. `video(period, n)` and
 * `audio(period, n)` give the base decode time of segment n of a period.
 */
function buildTracks({ video, audio, version = 1, periodIndices = [0, 0, 2, 2, 3, 3] }) {
  const make = (trackId, segmentTicks, base) => periodIndices.map((period, i) => {
    const n = i % 2;
    return seg(trackId, base(period, n), segmentTicks, version);
  });
  return [
    { init: buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE), segments: make(VIDEO_TRACK_ID, VIDEO_SEGMENT_TICKS, video), periodIndices },
    { init: buildInit(AUDIO_TRACK_ID, AUDIO_TIMESCALE, 'soun'), segments: make(AUDIO_TRACK_ID, AUDIO_SEGMENT_TICKS, audio), periodIndices }
  ];
}

/* The tfdt follows the MPD timeline: periods 1 was dropped, so period 2 starts later than needed. */
const timelineVideo = (period, n) => ((period * 2) + n) * VIDEO_SEGMENT_TICKS;
const timelineAudio = (period, n) => ((period * 2) + n) * AUDIO_SEGMENT_TICKS;
/* The tfdt restarts at 0 in every period. */
const restartVideo = (period, n) => n * VIDEO_SEGMENT_TICKS;
const restartAudio = (period, n) => n * AUDIO_SEGMENT_TICKS;

for (const version of [0, 1]) {
  test(`timeline case (tfdt version ${version}): kept periods become contiguous on both tracks`, () => {
    const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio, version });
    assert.deepEqual(closeKeptPeriodGaps(tracks), { applied: true });
    assertContiguous(tracks[0].segments, 'video');
    assertContiguous(tracks[1].segments, 'audio');
    assert.equal(startOf(tracks[0].segments[0]), 0, 'the first run keeps its start');
    assert.equal(startOf(tracks[1].segments[0]), 0);
  });

  test(`restart case (tfdt version ${version}): kept periods become contiguous on both tracks`, () => {
    const tracks = buildTracks({ video: restartVideo, audio: restartAudio, version });
    assert.deepEqual(closeKeptPeriodGaps(tracks), { applied: true });
    assertContiguous(tracks[0].segments, 'video');
    assertContiguous(tracks[1].segments, 'audio');
    assert.equal(endOf(tracks[0].segments[5]), 6 * VIDEO_SEGMENT_TICKS);
  });
}

test('two timescales get the same shift in seconds, rounded for the other track', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio });
  const videoBefore = tracks[0].segments.map(startOf);
  const audioBefore = tracks[1].segments.map(startOf);
  closeKeptPeriodGaps(tracks);
  tracks[0].segments.forEach((segment, i) => {
    const videoShiftSec = (startOf(segment) - videoBefore[i]) / VIDEO_TIMESCALE;
    const audioShiftSec = (startOf(tracks[1].segments[i]) - audioBefore[i]) / AUDIO_TIMESCALE;
    assert.ok(Math.abs(videoShiftSec - audioShiftSec) <= 1 / AUDIO_TIMESCALE, `segment ${i}: ${videoShiftSec} vs ${audioShiftSec}`);
  });
  assert.equal(startOf(tracks[1].segments[2]) - audioBefore[2], Math.round((-2 * VIDEO_SEGMENT_TICKS / VIDEO_TIMESCALE) * AUDIO_TIMESCALE));
});

test('a fragment holding several traf boxes is shifted as a whole', () => {
  const init = buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE);
  const multi = (time, version) => buildSegment([
    { trackId: VIDEO_TRACK_ID, time, duration: 100, version },
    { trackId: VIDEO_TRACK_ID, time: time + 100, duration: 100, version }
  ]);
  const segments = [multi(0, 1), multi(5000, 0)];
  assert.deepEqual(closeKeptPeriodGaps([{ init, segments, periodIndices: [0, 1] }]), { applied: true });
  assert.deepEqual(readTrafTimings(segments[1]).map((t) => t.baseDecodeTime), [200, 300]);
});

test('a single track works alone and the output stays strictly contiguous after a second pass', () => {
  const init = buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE);
  const segments = [seg(1, 0, 10), seg(1, 10, 10), seg(1, 500, 10), seg(1, 510, 10)];
  assert.deepEqual(closeKeptPeriodGaps([{ init, segments, periodIndices: [0, 0, 3, 3] }]), { applied: true });
  assertContiguous(segments, 'video');
  assert.deepEqual(closeKeptPeriodGaps([{ init, segments, periodIndices: [0, 0, 3, 3] }]), { applied: false }, 'already contiguous: nothing to write');
});

test('canShiftChunkDecodeTimes accepts valid shifts and rejects negative, overflow and fractional ones', () => {
  const v0 = seg(1, 1000, 10, 0);
  const v1 = seg(1, 1000, 10, 1);
  assert.equal(canShiftChunkDecodeTimes(v0, new Map([[1, 24]])), true);
  assert.equal(canShiftChunkDecodeTimes(v0, new Map([[1, -1000]])), true);
  assert.equal(canShiftChunkDecodeTimes(v0, new Map([[1, -1001]])), false);
  assert.equal(canShiftChunkDecodeTimes(v0, new Map([[1, 2 ** 32]])), false);
  assert.equal(canShiftChunkDecodeTimes(v1, new Map([[1, 2 ** 40]])), true);
  assert.equal(canShiftChunkDecodeTimes(v1, new Map([[1, -1001]])), false);
  assert.equal(canShiftChunkDecodeTimes(v1, new Map([[1, 1.5]])), false);
  assert.equal(canShiftChunkDecodeTimes(v1, new Map([[2, -5000]])), true, 'a track without an offset is not checked');
  assert.equal(canShiftChunkDecodeTimes(new Uint8Array(0), new Map([[1, 5]])), true);
  const before = new Uint8Array(v0);
  canShiftChunkDecodeTimes(v0, new Map([[1, 24]]));
  assert.deepEqual(v0, before, 'the dry run never writes');
  assert.doesNotThrow(() => shiftChunkDecodeTimes(v0, new Map([[1, 24]])));
});

/* ------------------------------------------------- nothing written unless everything passes */

function assertRefused(tracks) {
  const before = snapshot(tracks);
  assert.deepEqual(closeKeptPeriodGaps(tracks), { applied: false });
  assertUntouched(tracks, before);
}

test('a single run leaves the bytes unchanged', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio, periodIndices: [4, 4, 4, 4, 4, 4] });
  assertRefused(tracks);
});

test('a garbage segment in the second track leaves every track unchanged', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio });
  tracks[1].segments[5] = Uint8Array.of(1, 2, 3, 4, 5);
  assertRefused(tracks);
});

test('a segment without timing in the primary track leaves every track unchanged', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio });
  tracks[0].segments[3] = new Uint8Array(40);
  assertRefused(tracks);
});

test('a track id mismatch between init and segment leaves every track unchanged', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio });
  tracks[1].segments[4] = seg(9, 0, AUDIO_SEGMENT_TICKS);
  assertRefused(tracks);
});

test('a traf of a foreign track inside a segment leaves every track unchanged', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio });
  tracks[0].segments[2] = buildSegment([
    { trackId: VIDEO_TRACK_ID, time: 360000, duration: VIDEO_SEGMENT_TICKS, version: 1 },
    { trackId: 7, time: 360000, duration: VIDEO_SEGMENT_TICKS, version: 1 }
  ]);
  assertRefused(tracks);
});

test('different run sequences between tracks leave every track unchanged', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio });
  tracks[1].periodIndices = [0, 0, 2, 2, 2, 2];
  assertRefused(tracks);
  const shorter = buildTracks({ video: timelineVideo, audio: timelineAudio });
  shorter[1].segments.length = 4;
  shorter[1].periodIndices = [0, 0, 2, 2];
  assertRefused(shorter);
});

test('a negative result leaves every track unchanged, including segments that could be shifted', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio, version: 0 });
  // The last audio segment of period 3 would land below zero; period 2 alone could be shifted.
  tracks[1].segments[5] = seg(AUDIO_TRACK_ID, 0, AUDIO_SEGMENT_TICKS, 0);
  assertRefused(tracks);
});

test('a version 0 overflow leaves every track unchanged, including segments that could be shifted', () => {
  const init = buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE);
  // The second run restarts at 0 and needs +100: its first segment fits, its last one overflows 32 bits.
  const segments = [seg(1, 0, 100, 0), seg(1, 0, 100, 0), seg(1, 0xffffffc0, 100, 0)];
  assertRefused([{ init, segments, periodIndices: [0, 1, 1] }]);
});

test('invalid inputs are refused without touching anything', () => {
  const good = () => buildTracks({ video: timelineVideo, audio: timelineAudio });
  assert.deepEqual(closeKeptPeriodGaps([]), { applied: false });
  assert.deepEqual(closeKeptPeriodGaps(null), { applied: false });
  const mismatch = good();
  mismatch[0].periodIndices = [0, 0, 2, 2, 3];
  assertRefused(mismatch);
  const decreasing = good();
  decreasing[0].periodIndices = [3, 3, 2, 2, 0, 0];
  decreasing[1].periodIndices = [3, 3, 2, 2, 0, 0];
  assertRefused(decreasing);
  const noTimescale = good();
  noTimescale[0].init = buildInit(VIDEO_TRACK_ID, 0);
  assertRefused(noTimescale);
  const emptyInit = good();
  emptyInit[1].init = new Uint8Array(0);
  assertRefused(emptyInit);
  const twoTracks = good();
  twoTracks[0].init = buildIsoBox('moov', [
    ...[buildInit(1, VIDEO_TIMESCALE), buildInit(2, VIDEO_TIMESCALE)].map((moov) => moov.subarray(8))
  ]);
  assertRefused(twoTracks);
  const badIndex = good();
  badIndex[0].periodIndices = [0, 0, 2.5, 2.5, 3, 3];
  badIndex[1].periodIndices = [0, 0, 2.5, 2.5, 3, 3];
  assertRefused(badIndex);
});

/* ------------------------------------------- durations that only the init segment (trex) knows */

/** One track, two periods of two fragments each, none of them carrying sample durations. */
function buildTrexTracks({ trexDuration, tfhdDefault, times }) {
  const segments = times.map((time) => buildSegment([{
    trackId: VIDEO_TRACK_ID, time, version: 1, samples: DEFAULT_SAMPLE_COUNT, noDurations: true, tfhdDefault
  }]));
  return [{ init: buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE, 'vide', trexDuration), segments, periodIndices: [0, 0, 1, 1] }];
}

test('trex durations: periods that are already continuous stay untouched', () => {
  const tracks = buildTrexTracks({
    trexDuration: TREX_SAMPLE_TICKS,
    times: [0, 1, 2, 3].map((n) => n * TREX_SEGMENT_TICKS)
  });
  assertRefused(tracks);
});

test('trex durations: a restarted period starts exactly where the previous one ended', () => {
  const tracks = buildTrexTracks({
    trexDuration: TREX_SAMPLE_TICKS,
    times: [0, TREX_SEGMENT_TICKS, 0, TREX_SEGMENT_TICKS]
  });
  assert.deepEqual(closeKeptPeriodGaps(tracks), { applied: true });
  const starts = tracks[0].segments.map((segment) => readTrafTimings(segment)[0].baseDecodeTime);
  const firstRunEnd = starts[1] + (DEFAULT_SAMPLE_COUNT * TREX_SAMPLE_TICKS);
  assert.equal(starts[2], firstRunEnd);
  assert.equal(starts[3], firstRunEnd + TREX_SEGMENT_TICKS);
});

test('durations unavailable anywhere leave the bytes untouched', () => {
  const times = [0, TREX_SEGMENT_TICKS, 0, TREX_SEGMENT_TICKS];
  assertRefused(buildTrexTracks({ trexDuration: 0, times }));
  assertRefused(buildTrexTracks({ trexDuration: undefined, times }));
});

test('the tfhd default duration takes precedence over a different trex default', () => {
  const tfhdSampleTicks = 1000;
  const tracks = buildTrexTracks({
    trexDuration: TREX_SAMPLE_TICKS,
    tfhdDefault: tfhdSampleTicks,
    times: [0, DEFAULT_SAMPLE_COUNT * tfhdSampleTicks, 0, DEFAULT_SAMPLE_COUNT * tfhdSampleTicks]
  });
  assert.deepEqual(closeKeptPeriodGaps(tracks), { applied: true });
  const starts = tracks[0].segments.map((segment) => readTrafTimings(segment)[0].baseDecodeTime);
  assert.equal(starts[2], 2 * DEFAULT_SAMPLE_COUNT * tfhdSampleTicks);
});

test('the same bytes listed twice are refused so that nothing is shifted twice', () => {
  const tracks = buildTracks({ video: timelineVideo, audio: timelineAudio });
  tracks[0].segments[3] = tracks[0].segments[2];
  assertRefused(tracks);
});
