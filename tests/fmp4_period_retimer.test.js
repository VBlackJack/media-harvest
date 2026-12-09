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
 * Streaming decode-time re-timer across DASH periods: restarting and timeline cases, three periods,
 * per-track offsets with two timescales, fragments that cannot be shifted and the single-period case.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIsoBox } from '../src/shared/fmp4_muxer.js';
import {
  closeKeptPeriodGaps,
  createPeriodRetimeGroup,
  createPeriodRetimer,
  readTrafTimings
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
const DEFAULT_SAMPLE_COUNT = 10;
const TREX_SAMPLE_TICKS = 2400;
const UINT32_NEAR_MAX = 0xfffffff0;

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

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

function buildTraf({ trackId, time, duration, version, samples = 1, noDurations = false }) {
  const tfhd = new Uint8Array(FULL_BOX_BYTES + 4);
  new DataView(tfhd.buffer).setUint32(FULL_BOX_BYTES, trackId);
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

/** Runs `inputs` ([chunk, periodIndex] pairs) through one re-timer. */
function runRetimer(retimer, inputs) {
  return inputs.map(([chunk, periodIndex]) => retimer.retime(chunk, periodIndex));
}

function assertContiguous(segments, label) {
  for (let i = 1; i < segments.length; i += 1) {
    assert.equal(startOf(segments[i]), endOf(segments[i - 1]), `${label}: segment ${i} follows segment ${i - 1}`);
  }
}

for (const version of [0, 1]) {
  test(`two periods whose timelines restart at 0 become contiguous (tfdt version ${version})`, () => {
    const inputs = [0, 1, 0, 1].map((n, i) => [seg(VIDEO_TRACK_ID, n * VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS, version), i < 2 ? 0 : 1]);
    const before = inputs.map(([chunk]) => new Uint8Array(chunk));
    const out = runRetimer(createPeriodRetimer(), inputs);
    assertContiguous(out, 'video');
    assert.equal(startOf(out[0]), 0);
    assert.equal(endOf(out[3]), 4 * VIDEO_SEGMENT_TICKS);
    inputs.forEach(([chunk], i) => assert.deepEqual(chunk, before[i], `input ${i} is never modified`));
  });
}

test('a period that is ahead on the MPD timeline is pulled back to the end of the previous one', () => {
  const starts = [0, 1, 4, 5];
  const inputs = starts.map((n, i) => [seg(VIDEO_TRACK_ID, n * VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS), i < 2 ? 0 : 2]);
  const out = runRetimer(createPeriodRetimer(), inputs);
  assertContiguous(out, 'video');
  assert.equal(startOf(out[2]), 2 * VIDEO_SEGMENT_TICKS);
});

test('three periods (indices 0, 2 and 5) each continue from the previous end', () => {
  const periods = [0, 0, 2, 2, 5, 5];
  const inputs = periods.map((period, i) => [seg(VIDEO_TRACK_ID, (i % 2) * VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS), period]);
  const out = runRetimer(createPeriodRetimer(), inputs);
  assertContiguous(out, 'video');
  assert.equal(endOf(out[5]), 6 * VIDEO_SEGMENT_TICKS);
});

test('the result matches closeKeptPeriodGaps on the primary track', () => {
  const periods = [0, 0, 2, 2, 3, 3];
  const make = () => periods.map((period, i) => seg(VIDEO_TRACK_ID, (period * 2 + (i % 2)) * VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS));
  const standard = make();
  closeKeptPeriodGaps([{ init: buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE), segments: standard, periodIndices: periods }]);
  const streamed = runRetimer(createPeriodRetimer(), make().map((chunk, i) => [chunk, periods[i]]));
  streamed.forEach((chunk, i) => assert.deepEqual(chunk, standard[i], `segment ${i}`));
});

const SHORT_AUDIO_SEGMENT_TICKS = 80000;

/** Video period 0 lasts 4 s (2 x 180000 ticks), audio period 0 only 80000 x 2 ticks at 44100 Hz. */
function feedTwoPeriods(retimer, trackId, segmentTicks, periodZeroTicks) {
  return [
    retimer.retime(seg(trackId, 0, periodZeroTicks), 0),
    retimer.retime(seg(trackId, periodZeroTicks, periodZeroTicks), 0),
    retimer.retime(seg(trackId, 0, segmentTicks), 1),
    retimer.retime(seg(trackId, segmentTicks, segmentTicks), 1)
  ];
}

test('tracks of one group share one offset in seconds, converted to each timescale (video first)', () => {
  const group = createPeriodRetimeGroup();
  const video = createPeriodRetimer({ init: buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE), group });
  const audio = createPeriodRetimer({ init: buildInit(AUDIO_TRACK_ID, AUDIO_TIMESCALE, 'soun'), group });
  const videoOut = feedTwoPeriods(video, VIDEO_TRACK_ID, VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS);
  const audioOut = feedTwoPeriods(audio, AUDIO_TRACK_ID, AUDIO_SEGMENT_TICKS, SHORT_AUDIO_SEGMENT_TICKS);
  assert.equal(startOf(videoOut[2]), 2 * VIDEO_SEGMENT_TICKS);
  // The video offset is 4 s: the audio, whose own period 0 ended earlier, still moves by 4 s (176400
  // ticks) and not by its own end, so the original alignment of both tracks is kept.
  assert.equal(startOf(audioOut[2]), 4 * AUDIO_TIMESCALE);
  assert.equal(startOf(audioOut[3]) - startOf(audioOut[2]), AUDIO_SEGMENT_TICKS);
});

test('the shared offset comes from whichever track reaches the period first (audio first)', () => {
  const group = createPeriodRetimeGroup();
  const video = createPeriodRetimer({ init: buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE), group });
  const audio = createPeriodRetimer({ init: buildInit(AUDIO_TRACK_ID, AUDIO_TIMESCALE, 'soun'), group });
  const audioOut = feedTwoPeriods(audio, AUDIO_TRACK_ID, AUDIO_SEGMENT_TICKS, SHORT_AUDIO_SEGMENT_TICKS);
  const videoOut = feedTwoPeriods(video, VIDEO_TRACK_ID, VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS);
  const audioOffset = 2 * SHORT_AUDIO_SEGMENT_TICKS;
  assert.equal(startOf(audioOut[2]), audioOffset);
  assert.equal(startOf(videoOut[2]), Math.round((audioOffset * VIDEO_TIMESCALE) / AUDIO_TIMESCALE));
});

test('a stop on one track of a group stops the other one from that period on', () => {
  const group = createPeriodRetimeGroup();
  const video = createPeriodRetimer({ init: buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE), group });
  const audio = createPeriodRetimer({ init: buildInit(AUDIO_TRACK_ID, AUDIO_TIMESCALE, 'soun'), group });
  video.retime(seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS), 0);
  audio.retime(seg(AUDIO_TRACK_ID, 0, AUDIO_SEGMENT_TICKS), 0);
  const unknown = buildSegment([{ trackId: VIDEO_TRACK_ID, time: 0, samples: 3, noDurations: true, version: 1 }]);
  assert.equal(video.retime(unknown, 1), unknown);
  assert.equal(video.stopped, true);
  const audioPeriodOne = seg(AUDIO_TRACK_ID, 0, AUDIO_SEGMENT_TICKS);
  assert.equal(audio.retime(audioPeriodOne, 1), audioPeriodOne);
  assert.equal(audio.stopped, true);
});

test('sample durations that only the trex default gives are used through the init', () => {
  const init = buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE, 'vide', TREX_SAMPLE_TICKS);
  const segmentTicks = DEFAULT_SAMPLE_COUNT * TREX_SAMPLE_TICKS;
  const make = () => buildSegment([{ trackId: VIDEO_TRACK_ID, time: 0, samples: DEFAULT_SAMPLE_COUNT, noDurations: true, version: 1 }]);
  const retimer = createPeriodRetimer({ init });
  const out = runRetimer(retimer, [[make(), 0], [make(), 1]]);
  assert.equal(retimer.stopped, false);
  assert.equal(startOf(out[1]), segmentTicks);
  const late = createPeriodRetimer();
  late.useInit(init);
  assert.equal(startOf(runRetimer(late, [[make(), 0], [make(), 1]])[1]), segmentTicks);
});

test('a fragment that cannot be shifted stops the re-timer: it and every later fragment stay untouched', () => {
  // The offset of period 1 is about 2^32 - 1 segment: the first fragment of period 1 fits a version 0
  // tfdt, the second one does not.
  const first = seg(VIDEO_TRACK_ID, UINT32_NEAR_MAX - VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS, 0);
  const fits = seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS, 0);
  const tooBig = seg(VIDEO_TRACK_ID, VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS, 0);
  const later = seg(VIDEO_TRACK_ID, 2 * VIDEO_SEGMENT_TICKS, VIDEO_SEGMENT_TICKS, 0);
  const copies = [tooBig, later].map((chunk) => new Uint8Array(chunk));
  const retimer = createPeriodRetimer();
  assert.equal(retimer.retime(first, 0), first);
  assert.equal(startOf(retimer.retime(fits, 1)), UINT32_NEAR_MAX);
  assert.equal(retimer.stopped, false);
  assert.equal(retimer.retime(tooBig, 1), tooBig);
  assert.equal(retimer.stopped, true);
  assert.equal(retimer.retime(later, 1), later);
  assert.deepEqual(tooBig, copies[0]);
  assert.deepEqual(later, copies[1]);
});

test('a fragment with an unknown duration stops the re-timer without touching anything', () => {
  const retimer = createPeriodRetimer();
  const first = seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS);
  const unknown = buildSegment([{ trackId: VIDEO_TRACK_ID, time: 0, samples: 3, noDurations: true, version: 1 }]);
  const after = seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS);
  const afterCopy = new Uint8Array(after);
  retimer.retime(first, 0);
  assert.equal(retimer.retime(unknown, 1), unknown);
  assert.equal(retimer.stopped, true);
  assert.equal(retimer.retime(after, 1), after);
  assert.deepEqual(after, afterCopy);
});

test('a period index that goes backwards stops the re-timer', () => {
  const retimer = createPeriodRetimer();
  const a = seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS);
  const b = seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS);
  const back = seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS);
  retimer.retime(a, 2);
  assert.notEqual(retimer.retime(b, 3), b);
  assert.equal(retimer.retime(back, 1), back);
  assert.equal(retimer.stopped, true);
});

test('a single period returns every chunk as the very same object, bytes included', () => {
  const retimer = createPeriodRetimer();
  const chunks = [0, 1, 2].map((n) => seg(VIDEO_TRACK_ID, 5 * VIDEO_SEGMENT_TICKS + (n * VIDEO_SEGMENT_TICKS), VIDEO_SEGMENT_TICKS));
  const copies = chunks.map((chunk) => new Uint8Array(chunk));
  chunks.forEach((chunk, i) => {
    assert.equal(retimer.retime(chunk, 0), chunk);
    assert.deepEqual(chunk, copies[i]);
  });
  assert.equal(retimer.stopped, false);
});

test('chunks without a measurable fragment, or without a period index, pass through', () => {
  const retimer = createPeriodRetimer();
  const init = buildInit(VIDEO_TRACK_ID, VIDEO_TIMESCALE);
  const fragment = seg(VIDEO_TRACK_ID, 0, VIDEO_SEGMENT_TICKS);
  assert.equal(retimer.retime(init, 0), init);
  assert.equal(retimer.retime(fragment, undefined), fragment);
  assert.equal(retimer.stopped, false);
});
