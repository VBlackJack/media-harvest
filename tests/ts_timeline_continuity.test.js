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

/*
 * Decode times (tfdt) must stay continuous across an EXT-X-DISCONTINUITY when MPEG-TS is transmuxed
 * to fMP4 with the real vendored mux.js, which restarts every track at 0 after a break. Covers the
 * streamed path (createIncrementalTsTransmuxer, createDualFmp4StreamMuxer) and the whole-array path
 * (transmuxTsSegmentsToMp4Parts, rebaseTimelinesTogether).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildIsoBox } from '../src/shared/fmp4_muxer.js';
import {
  createTimelineClock,
  prepareTimelineChunk,
  readTrackInfo,
  readTrafTimings,
  remapChunkTrackIds,
  shiftChunkDecodeTimes,
  ticksFromBase90k
} from '../src/shared/fmp4_timeline.js';
import { createDualFmp4StreamMuxer, createIncrementalTsTransmuxer } from '../src/shared/streaming_mux.js';
import { rebaseTimelinesTogether, transmuxTsSegmentsToMp4Parts } from '../src/shared/ts_transmuxer.js';
import {
  AAC_SAMPLES_PER_FRAME,
  TICKS_PER_FRAME,
  TS_CLOCK_HZ,
  buildAdtsSegments,
  buildTsSegments,
  concatBytes,
  describeFmp4,
  loadMuxjs
} from './live_media_fixtures.js';

const { Transmuxer } = loadMuxjs();

const TIMELINE_ONE_SEGMENTS = 3;
const TIMELINE_TWO_SEGMENTS = 2;
const SEGMENT_COUNT = TIMELINE_ONE_SEGMENTS + TIMELINE_TWO_SEGMENTS;
const BREAK_INDEX = TIMELINE_ONE_SEGMENTS;
const BREAKS = new Set([BREAK_INDEX]);
const FRAMES_PER_SEGMENT = 6;
const AUDIO_FRAMES_PER_SEGMENT = 9;
const FLUSH_WINDOWS = [1, 2, SEGMENT_COUNT];
/** The second timeline restarts earlier on the PES clock than the first one began. */
const TIMELINE_ONE_START_TICKS = 10 * TS_CLOCK_HZ;
const TIMELINE_TWO_START_TICKS = TS_CLOCK_HZ;
const AUDIO_LEAD_TICKS = 3000;
const SAMPLE_RATE_48K = 48000;
const SAMPLE_RATE_44K = 44100;
const CHANGED_VIDEO_PID = 0x0200;
const CHANGED_AUDIO_PID = 0x0201;
const HANDLER_VIDEO = 'vide';
const HANDLER_AUDIO = 'soun';
const VIDEO_TIMESCALE = TS_CLOCK_HZ;

/**
 * SHA-256 of the no-break output of the code before the timeline rework (captured on origin/main
 * before any source edit). They pin the byte-for-byte compatibility of streams without a break.
 */
/**
 * Hashes of the dual TS and ADTS output before the hdlr fix (36-byte hdlr box). Asserted through
 * restoreLegacyAdtsHdlr, they prove the hdlr is the only difference with the current output.
 */
const LEGACY_DUAL_TS_ADTS_HASHES = {
  1: '2567ad27d7382ad31518fbed4e46613b606f18f189ff7a37c839938e64e0a392',
  2: '5270f2eaf74b69ddc4f458d794a199f95319f0af333cffb3d75399a0a13d8fd8',
  5: '6e71e120c6ab5c9416698a3d1c2cce0541c81ea3f830e7fc9b6c3dd00f74e983'
};

const NO_BREAK_HASHES = {
  videoOnly: {
    1: 'e002e22ba70d45b8caf1cfd40d8687dc0135a69e041bf49db16563dd2fa37c7c',
    2: '67b5895645f644e2d624fa7fe372cee9d2bbf5920f0d052aa6c0ac5d0fa574de',
    5: 'd7060e91929e6f1e173d54267a5e51b6c065ace1edbf489ea9403f43e45066e3'
  },
  muxed: {
    1: '8374330d953506d6b35a5afd30c3968109cb7573173345b41dafc82bc9784e6a',
    2: '24c9fdeb942f0b6af647c2242cbbcefa861627fe245979ea4c1f324bfda079d2',
    5: '2efe3a7130e1cf54dc782022d737e59e618afd20e0fd845ccb7494f43ca451d2'
  },
  /** Raw output with the ISO/IEC 14496-12 compliant hdlr of the ADTS audio track (pinned after the hdlr fix). */
  dualTsAdts: {
    1: '8e484526f8ca79c893b71bb543744b33f230e6cc4fae31e892c6a337a93c5f63',
    2: '9bc8542e2fcd09121ccde9d23f10ce0975b7e678901759e4ce60533bfff1e366',
    5: 'b5ac40b3c0b9d462cb8971f5705006fe19212416afaf69f567a155d0c8d7c4b4'
  },
  vodVideoOnly: 'd7060e91929e6f1e173d54267a5e51b6c065ace1edbf489ea9403f43e45066e3',
  vodMuxed: '2efe3a7130e1cf54dc782022d737e59e618afd20e0fd845ccb7494f43ca451d2'
};

/* ---------------------------------------------------------------- fixtures */

/**
 * Builds two TS timelines (before and after the break) and joins them.
 * @param {object} timelineOne Options of the first timeline's buildTsSegments call.
 * @param {object} [timelineTwo] Options merged over `timelineOne` for the second one.
 * @returns {Array<Uint8Array>}
 */
function buildBrokenTs(timelineOne, timelineTwo = {}) {
  return [
    ...buildTsSegments({ segmentCount: TIMELINE_ONE_SEGMENTS, startTicks: TIMELINE_ONE_START_TICKS, ...timelineOne }),
    ...buildTsSegments({
      segmentCount: TIMELINE_TWO_SEGMENTS,
      startTicks: TIMELINE_TWO_START_TICKS,
      firstFrameIndex: TIMELINE_ONE_SEGMENTS * FRAMES_PER_SEGMENT,
      ...timelineOne,
      ...timelineTwo
    })
  ];
}

const videoOptions = { framesPerSegment: FRAMES_PER_SEGMENT };
const muxedOptions = (sampleRate) => ({
  framesPerSegment: FRAMES_PER_SEGMENT,
  audioFramesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
  audio: true,
  sampleRate
});
const audioOnlyOptions = (sampleRate) => ({
  audioFramesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
  video: false,
  audio: true,
  sampleRate
});

/* ---------------------------------------------------------------- runners */

/**
 * Runs segments through the streamed transmuxer, flushing every `window` segments.
 * @param {Array<Uint8Array>} segments
 * @param {number} window
 * @param {Set<number>} [breaks]
 * @returns {Uint8Array} Init segment followed by every fragment.
 */
function runStreamed(segments, window, breaks = BREAKS) {
  const transmuxer = createIncrementalTsTransmuxer(Transmuxer);
  let init = null;
  const fragments = [];
  segments.forEach((segment, i) => {
    transmuxer.push(segment, { discontinuity: breaks.has(i) });
    const isLast = i === segments.length - 1;
    if ((i + 1) % window === 0 || isLast) {
      const flushed = transmuxer.flush({ endTimeline: isLast });
      init = init || flushed.initSegment;
      fragments.push(...flushed.fragments);
    }
  });
  return concatBytes([init, ...fragments]);
}

/**
 * Runs a video and an audio rendition through the dual stream muxer.
 * @param {Array<Uint8Array>} video
 * @param {Array<Uint8Array>} audio
 * @param {number} window
 * @param {{ video?: Set<number>, audio?: Set<number> }} [breaks]
 * @returns {Uint8Array}
 */
function runDual(video, audio, window, { video: videoBreaks = BREAKS, audio: audioBreaks = BREAKS } = {}) {
  const muxer = createDualFmp4StreamMuxer({
    TransmuxerCtor: Transmuxer,
    videoSegmentCount: video.length,
    audioSegmentCount: audio.length,
    flushWindowSegments: window,
    videoDiscontinuities: videoBreaks,
    audioDiscontinuities: audioBreaks
  });
  const out = [...muxer.start()];
  video.forEach((segment, i) => out.push(...muxer.pushPair(i, segment, audio[i])));
  out.push(...muxer.finish());
  return concatBytes(out);
}

/* ---------------------------------------------------------------- analysis */

/**
 * Per-sample decode times of every track of an fMP4, in output order.
 * @param {Uint8Array} bytes
 * @returns {Map<number, { times: Array<number>, durations: Array<number>, sizes: Array<number> }>}
 */
function sampleTimelines(bytes) {
  const timelines = new Map();
  for (const fragment of describeFmp4(bytes).fragments) {
    const track = timelines.get(fragment.trackId) || { times: [], durations: [], sizes: [] };
    timelines.set(fragment.trackId, track);
    let time = fragment.baseDecodeTime;
    for (const duration of fragment.sampleDurations) {
      track.times.push(time);
      track.durations.push(duration);
      time += duration;
    }
    track.sizes.push(...fragment.sampleSizes);
  }
  return timelines;
}

/**
 * @param {Uint8Array} bytes
 * @param {string} handler
 * @returns {{ trackId: number, times: Array<number>, durations: Array<number>, sizes: Array<number> }}
 */
function trackByHandler(bytes, handler) {
  const track = describeFmp4(bytes).tracks.find((candidate) => candidate.handler === handler);
  assert.ok(track, `the output has a ${handler} track`);
  return { trackId: track.trackId, ...sampleTimelines(bytes).get(track.trackId) };
}

/**
 * Asserts that decode times strictly increase and no sample starts before the previous one ended.
 * @param {{ times: Array<number>, durations: Array<number> }} track
 * @param {string} label
 */
function assertContinuous(track, label) {
  track.times.forEach((time, i) => {
    if (i === 0) {
      return;
    }
    assert.ok(time > track.times[i - 1], `${label}: decode time of sample ${i} strictly increases`);
    assert.ok(time >= track.times[i - 1] + track.durations[i - 1], `${label}: sample ${i} does not overlap the previous one`);
  });
}

/**
 * Asserts only that decode times strictly increase. mux.js rounds PES timestamps of a 44.1 kHz audio
 * track to whole ticks, so two audio fragments of one timeline can overlap by one tick on their own.
 * @param {{ times: Array<number> }} track
 * @param {string} label
 */
function assertStrictlyIncreasing(track, label) {
  track.times.forEach((time, i) => {
    assert.ok(i === 0 || time > track.times[i - 1], `${label}: decode time of sample ${i} strictly increases`);
  });
}

/**
 * Counts the samples of each track of a standalone transmux of `segments`.
 * @param {Array<Uint8Array>} segments
 * @returns {{ video: number, audio: number }}
 */
function standaloneSampleCounts(segments) {
  const bytes = concatBytes(transmuxTsSegmentsToMp4Parts(segments, Transmuxer).parts);
  const counts = { video: 0, audio: 0 };
  const description = describeFmp4(bytes);
  for (const track of description.tracks) {
    const total = description.fragments
      .filter((fragment) => fragment.trackId === track.trackId)
      .reduce((sum, fragment) => sum + fragment.sampleCount, 0);
    counts[track.handler === HANDLER_VIDEO ? 'video' : 'audio'] = total;
  }
  return counts;
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

const BOX_HEADER_BYTES = 8;
const HDLR_BOX_HANDLER_TYPE_OFFSET = 16;
const HDLR_BOX_RESERVED_END_OFFSET = 32;
/** The pre-fix hdlr started its name 2 bytes early, inside the reserved area (a 36-byte box). */
const LEGACY_HDLR_NAME_OFFSET = 30;
const LEGACY_HDLR_BOX_BYTES = 36;
const HDLR_PATH = ['moov', 'trak', 'mdia'];

function readBoxType(bytes, offset) {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}

/**
 * Rewrites a sound hdlr box (ISO/IEC 14496-12 8.4.3 layout) back to the pre-fix 36-byte layout:
 * name `Sound\0` starting 2 bytes early, inside the reserved area.
 * @param {Uint8Array} box
 * @returns {Uint8Array}
 */
function legacyHdlrBox(box) {
  const legacy = new Uint8Array(LEGACY_HDLR_BOX_BYTES);
  legacy.set(box.subarray(0, HDLR_BOX_RESERVED_END_OFFSET - 2), 0);
  legacy.set(box.subarray(HDLR_BOX_RESERVED_END_OFFSET), LEGACY_HDLR_NAME_OFFSET);
  new DataView(legacy.buffer).setUint32(0, LEGACY_HDLR_BOX_BYTES, false);
  return legacy;
}

/**
 * Walks the boxes of `bytes` and rewrites every `moov > trak > mdia > hdlr` of handler type `soun`
 * to the legacy layout; the ancestor box sizes follow from the rebuilt children. Boxes are located
 * by walking the structure, never by fixed offsets. Outputs with several moov boxes or none work.
 * @param {Uint8Array} bytes
 * @param {Array<string>} path Container types still to descend into.
 * @returns {Uint8Array}
 */
function rewriteSoundHdlr(bytes, path) {
  const parts = [];
  let offset = 0;
  while (offset + BOX_HEADER_BYTES <= bytes.byteLength) {
    const size = new DataView(bytes.buffer, bytes.byteOffset + offset, BOX_HEADER_BYTES).getUint32(0, false);
    assert.ok(size >= BOX_HEADER_BYTES && offset + size <= bytes.byteLength, `box at ${offset} is well formed`);
    const type = readBoxType(bytes, offset);
    const box = bytes.subarray(offset, offset + size);
    if (path.length > 0 && type === path[0]) {
      const children = rewriteSoundHdlr(box.subarray(BOX_HEADER_BYTES), path.slice(1));
      const rebuilt = new Uint8Array(BOX_HEADER_BYTES + children.byteLength);
      rebuilt.set(box.subarray(0, BOX_HEADER_BYTES), 0);
      new DataView(rebuilt.buffer).setUint32(0, rebuilt.byteLength, false);
      rebuilt.set(children, BOX_HEADER_BYTES);
      parts.push(rebuilt);
    } else if (path.length === 0 && type === 'hdlr' && String.fromCharCode(...box.subarray(HDLR_BOX_HANDLER_TYPE_OFFSET, HDLR_BOX_HANDLER_TYPE_OFFSET + 4)) === HANDLER_AUDIO) {
      parts.push(legacyHdlrBox(box));
    } else {
      parts.push(box);
    }
    offset += size;
  }
  assert.equal(offset, bytes.byteLength, 'boxes tile the region exactly');
  return concatBytes(parts);
}

/**
 * Test helper: turns the output of the fixed transmuxer back into the bytes it produced before the
 * hdlr fix, so the old golden hashes still prove the hdlr is the only difference.
 * @param {Uint8Array} output
 * @returns {Uint8Array}
 */
function restoreLegacyAdtsHdlr(output) {
  return rewriteSoundHdlr(output, HDLR_PATH);
}

/* ---------------------------------------------------------------- 1. video only */

test('video-only TS keeps every frame and a continuous timeline across a discontinuity at any flush window', () => {
  const segments = buildBrokenTs(videoOptions);
  const frames = SEGMENT_COUNT * FRAMES_PER_SEGMENT;
  const reference = trackByHandler(runStreamed(segments, 1), HANDLER_VIDEO);
  assert.equal(reference.times.length, frames);
  assertContinuous(reference, 'window 1');
  const boundary = TIMELINE_ONE_SEGMENTS * FRAMES_PER_SEGMENT;
  assert.ok(
    reference.times[boundary] >= reference.times[boundary - 1] + reference.durations[boundary - 1],
    'the first frame after the break starts after the last frame before it'
  );
  for (const window of FLUSH_WINDOWS) {
    const track = trackByHandler(runStreamed(segments, window), HANDLER_VIDEO);
    assert.deepEqual(
      { times: track.times, durations: track.durations, sizes: track.sizes },
      { times: reference.times, durations: reference.durations, sizes: reference.sizes },
      `window ${window} yields the same per-sample timeline`
    );
  }
});

test('video-only TS transmuxed in one pass is continuous with and without per-segment flushes', () => {
  const segments = buildBrokenTs(videoOptions);
  for (const flushPerSegment of [false, true]) {
    const result = transmuxTsSegmentsToMp4Parts(segments, Transmuxer, {
      discontinuityIndices: [BREAK_INDEX],
      flushPerSegment
    });
    assert.equal(result.timelines.length, 2, 'one timeline per side of the break');
    assert.equal(result.timelineRebased, true);
    const track = trackByHandler(concatBytes(result.parts), HANDLER_VIDEO);
    assert.equal(track.times.length, SEGMENT_COUNT * FRAMES_PER_SEGMENT);
    assertContinuous(track, `flushPerSegment ${flushPerSegment}`);
  }
});

/* ---------------------------------------------------------------- 2 and 3. muxed */

test('muxed TS at 48 kHz stays continuous per track and keeps audio and video aligned after the break', () => {
  const timelineOne = muxedOptions(SAMPLE_RATE_48K);
  const segments = buildBrokenTs(timelineOne, { audioLeadTicks: AUDIO_LEAD_TICKS });
  const counts = standaloneSampleCounts(segments.slice(0, TIMELINE_ONE_SEGMENTS));
  for (const window of FLUSH_WINDOWS) {
    const bytes = runStreamed(segments, window);
    const video = trackByHandler(bytes, HANDLER_VIDEO);
    const audio = trackByHandler(bytes, HANDLER_AUDIO);
    assertContinuous(video, `video, window ${window}`);
    assertContinuous(audio, `audio, window ${window}`);
    const videoStart = video.times[counts.video] / VIDEO_TIMESCALE;
    const audioStart = audio.times[counts.audio] / SAMPLE_RATE_48K;
    assert.ok(
      Math.abs(audioStart - videoStart) < AAC_SAMPLES_PER_FRAME / SAMPLE_RATE_48K,
      `window ${window}: the second timeline starts within one audio frame on both tracks`
    );
  }
});

test('muxed TS at 44.1 kHz stays continuous with no overlap at the break', () => {
  const segments = buildBrokenTs(muxedOptions(SAMPLE_RATE_44K));
  const counts = standaloneSampleCounts(segments.slice(0, TIMELINE_ONE_SEGMENTS));
  for (const window of FLUSH_WINDOWS) {
    const bytes = runStreamed(segments, window);
    const video = trackByHandler(bytes, HANDLER_VIDEO);
    const audio = trackByHandler(bytes, HANDLER_AUDIO);
    assertContinuous(video, `video, window ${window}`);
    assertStrictlyIncreasing(audio, `audio, window ${window}`);
    assert.ok(
      audio.times[counts.audio] >= audio.times[counts.audio - 1] + audio.durations[counts.audio - 1],
      `window ${window}: audio after the break starts after the audio before it`
    );
  }
});

/* ---------------------------------------------------------------- 4 and 5. dual muxer */

test('dual muxer with TS video and TS audio starts both tracks of the second timeline on one base', () => {
  const video = buildBrokenTs(videoOptions);
  const audio = buildBrokenTs(audioOnlyOptions(SAMPLE_RATE_48K));
  const videoBoundary = TIMELINE_ONE_SEGMENTS * FRAMES_PER_SEGMENT;
  const audioBoundary = TIMELINE_ONE_SEGMENTS * AUDIO_FRAMES_PER_SEGMENT;
  let reference = null;
  for (const window of FLUSH_WINDOWS) {
    const bytes = runDual(video, audio, window);
    const videoTrack = trackByHandler(bytes, HANDLER_VIDEO);
    const audioTrack = trackByHandler(bytes, HANDLER_AUDIO);
    assert.equal(videoTrack.times.length, SEGMENT_COUNT * FRAMES_PER_SEGMENT);
    assert.equal(audioTrack.times.length, SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
    assertContinuous(videoTrack, `video, window ${window}`);
    assertContinuous(audioTrack, `audio, window ${window}`);
    const videoStart = videoTrack.times[videoBoundary] / VIDEO_TIMESCALE;
    const audioStart = audioTrack.times[audioBoundary] / SAMPLE_RATE_48K;
    assert.ok(
      Math.abs(videoStart - audioStart) <= 1 / SAMPLE_RATE_48K + 1 / VIDEO_TIMESCALE,
      `window ${window}: both tracks start the second timeline on the same base`
    );
    const timelines = {
      video: { times: videoTrack.times, durations: videoTrack.durations, sizes: videoTrack.sizes },
      audio: { times: audioTrack.times, durations: audioTrack.durations, sizes: audioTrack.sizes }
    };
    reference = reference || timelines;
    assert.deepEqual(timelines, reference, `window ${window} yields the same per-sample timelines`);
  }
});

test('dual muxer with TS video and ADTS audio moves the audio decode time onto the shared base', () => {
  const video = buildBrokenTs(videoOptions);
  const audio = buildAdtsSegments({
    segmentCount: SEGMENT_COUNT,
    framesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
    sampleRate: SAMPLE_RATE_44K
  });
  const videoBoundary = TIMELINE_ONE_SEGMENTS * FRAMES_PER_SEGMENT;
  const audioBoundary = TIMELINE_ONE_SEGMENTS * AUDIO_FRAMES_PER_SEGMENT;
  for (const window of FLUSH_WINDOWS) {
    const bytes = runDual(video, audio, window, { audio: BREAKS });
    const videoTrack = trackByHandler(bytes, HANDLER_VIDEO);
    const audioTrack = trackByHandler(bytes, HANDLER_AUDIO);
    assert.equal(audioTrack.times.length, SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
    assertContinuous(videoTrack, `video, window ${window}`);
    assertContinuous(audioTrack, `audio, window ${window}`);
    const videoEnd = videoTrack.times[videoBoundary - 1] + videoTrack.durations[videoBoundary - 1];
    const audioEnd = audioTrack.times[audioBoundary - 1] + audioTrack.durations[audioBoundary - 1];
    const base90k = Math.max(videoEnd, Math.ceil((audioEnd * TS_CLOCK_HZ) / SAMPLE_RATE_44K));
    assert.equal(videoTrack.times[videoBoundary], ticksFromBase90k(base90k, VIDEO_TIMESCALE));
    assert.equal(audioTrack.times[audioBoundary], ticksFromBase90k(base90k, SAMPLE_RATE_44K));
    assert.ok(audioTrack.times[audioBoundary] >= audioEnd, `window ${window}: audio does not overlap the break`);
  }
});

test('dual muxer pairs breaks by ordinal when the video and the audio break at different indexes', () => {
  const AUDIO_BREAK_INDEX = BREAK_INDEX + 1;
  const video = buildBrokenTs(videoOptions);
  const audioStreams = audioOnlyOptions(SAMPLE_RATE_48K);
  const audio = [
    ...buildTsSegments({ segmentCount: AUDIO_BREAK_INDEX, startTicks: TIMELINE_ONE_START_TICKS, ...audioStreams }),
    ...buildTsSegments({ segmentCount: SEGMENT_COUNT - AUDIO_BREAK_INDEX, startTicks: TIMELINE_TWO_START_TICKS, ...audioStreams })
  ];
  const videoBoundary = TIMELINE_ONE_SEGMENTS * FRAMES_PER_SEGMENT;
  const audioBoundary = AUDIO_BREAK_INDEX * AUDIO_FRAMES_PER_SEGMENT;
  // The video breaks first and fixes the base of ordinal 1: its own end (3 segments of video) against the
  // audio emitted so far (3 segments). The audio reaches its break one segment later, so it starts at its
  // own end if that is later than the base.
  const videoEnd90k = videoBoundary * TICKS_PER_FRAME;
  const audioEndBeforeVideoBreak90k = TIMELINE_ONE_SEGMENTS * AUDIO_FRAMES_PER_SEGMENT * (AAC_SAMPLES_PER_FRAME * TS_CLOCK_HZ / SAMPLE_RATE_48K);
  const baseOfOrdinalOne = Math.max(videoEnd90k, audioEndBeforeVideoBreak90k);
  const audioEnd90k = audioBoundary * (AAC_SAMPLES_PER_FRAME * TS_CLOCK_HZ / SAMPLE_RATE_48K);
  const expectedAudioStart = ticksFromBase90k(Math.max(baseOfOrdinalOne, audioEnd90k), SAMPLE_RATE_48K);
  assert.equal(baseOfOrdinalOne, videoEnd90k, 'the video end fixes the base of ordinal 1');
  assert.ok(audioEnd90k > baseOfOrdinalOne, 'the audio lags the base, so its own end wins');
  let reference = null;
  for (const window of FLUSH_WINDOWS) {
    const bytes = runDual(video, audio, window, { video: BREAKS, audio: new Set([AUDIO_BREAK_INDEX]) });
    const videoTrack = trackByHandler(bytes, HANDLER_VIDEO);
    const audioTrack = trackByHandler(bytes, HANDLER_AUDIO);
    assert.equal(videoTrack.times.length, SEGMENT_COUNT * FRAMES_PER_SEGMENT);
    assert.equal(audioTrack.times.length, SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
    assertContinuous(videoTrack, `video, window ${window}`);
    assertContinuous(audioTrack, `audio, window ${window}`);
    assert.equal(videoTrack.times[videoBoundary], baseOfOrdinalOne, `window ${window}: video starts on the ordinal base`);
    assert.equal(audioTrack.times[audioBoundary], expectedAudioStart, `window ${window}: audio starts at the later of the base and its own end`);
    const timelines = {
      video: { times: videoTrack.times, durations: videoTrack.durations, sizes: videoTrack.sizes },
      audio: { times: audioTrack.times, durations: audioTrack.durations, sizes: audioTrack.sizes }
    };
    reference = reference || timelines;
    assert.deepEqual(timelines, reference, `window ${window} yields the same per-sample timelines`);
  }
});

test('an ADTS break before any converted segment moves the audio onto the base once its timescale is known', () => {
  const adts = buildAdtsSegments({
    segmentCount: SEGMENT_COUNT,
    framesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
    sampleRate: SAMPLE_RATE_44K
  });
  adts[0] = null;
  const firstBreak = new Set([1]);
  const videoSegments = [
    ...buildTsSegments({ segmentCount: 1, startTicks: TIMELINE_ONE_START_TICKS, ...videoOptions }),
    ...buildTsSegments({ segmentCount: SEGMENT_COUNT - 1, startTicks: TIMELINE_TWO_START_TICKS, firstFrameIndex: FRAMES_PER_SEGMENT, ...videoOptions })
  ];
  for (const window of FLUSH_WINDOWS) {
    const bytes = runDual(videoSegments, adts, window, { video: firstBreak, audio: firstBreak });
    const videoTrack = trackByHandler(bytes, HANDLER_VIDEO);
    const audioTrack = trackByHandler(bytes, HANDLER_AUDIO);
    const base90k = FRAMES_PER_SEGMENT * TICKS_PER_FRAME;
    assert.equal(videoTrack.times[FRAMES_PER_SEGMENT], base90k);
    assert.equal(audioTrack.times[0], ticksFromBase90k(base90k, SAMPLE_RATE_44K), `window ${window}: audio starts on the base`);
    assert.equal(audioTrack.times.length, (SEGMENT_COUNT - 1) * AUDIO_FRAMES_PER_SEGMENT);
    assertStrictlyIncreasing(audioTrack, `audio, window ${window}`);
    assert.equal(
      audioTrack.times[AUDIO_FRAMES_PER_SEGMENT],
      audioTrack.times[0] + (AUDIO_FRAMES_PER_SEGMENT * AAC_SAMPLES_PER_FRAME),
      `window ${window}: the shift is applied exactly once`
    );
  }
});

/**
 * Builds a video rendition of SEGMENT_COUNT segments whose timeline breaks after `videoTimelineOne` of them.
 * @param {number} videoTimelineOne
 * @returns {Array<Uint8Array>}
 */
function buildVideoBrokenAt(videoTimelineOne) {
  return [
    ...buildTsSegments({ segmentCount: videoTimelineOne, startTicks: TIMELINE_ONE_START_TICKS, ...videoOptions }),
    ...buildTsSegments({
      segmentCount: SEGMENT_COUNT - videoTimelineOne,
      startTicks: TIMELINE_TWO_START_TICKS,
      firstFrameIndex: videoTimelineOne * FRAMES_PER_SEGMENT,
      ...videoOptions
    })
  ];
}

test('dual muxer pairs breaks by ordinal when the TS audio breaks before the video', () => {
  const VIDEO_BREAK_INDEX = BREAK_INDEX + 1;
  const video = buildVideoBrokenAt(VIDEO_BREAK_INDEX);
  const audioStreams = audioOnlyOptions(SAMPLE_RATE_48K);
  const audio = [
    ...buildTsSegments({ segmentCount: BREAK_INDEX, startTicks: TIMELINE_ONE_START_TICKS, ...audioStreams }),
    ...buildTsSegments({ segmentCount: SEGMENT_COUNT - BREAK_INDEX, startTicks: TIMELINE_TWO_START_TICKS, ...audioStreams })
  ];
  const audioBoundary = BREAK_INDEX * AUDIO_FRAMES_PER_SEGMENT;
  const videoBoundary = VIDEO_BREAK_INDEX * FRAMES_PER_SEGMENT;
  const ticksPerAudioFrame90k = (AAC_SAMPLES_PER_FRAME * TS_CLOCK_HZ) / SAMPLE_RATE_48K;
  // The audio breaks first: base = max(video end of 3 segments, audio end of 3 segments); the audio
  // starts there, and the video, breaking one segment later, starts at its own end if that is later.
  const base90k = Math.max(BREAK_INDEX * FRAMES_PER_SEGMENT * TICKS_PER_FRAME, audioBoundary * ticksPerAudioFrame90k);
  const expectedAudioStart = ticksFromBase90k(base90k, SAMPLE_RATE_48K);
  const expectedVideoStart = Math.max(base90k, videoBoundary * TICKS_PER_FRAME);
  assert.equal(expectedVideoStart, videoBoundary * TICKS_PER_FRAME, 'the video lags the base, so its own end wins');
  let reference = null;
  for (const window of FLUSH_WINDOWS) {
    const bytes = runDual(video, audio, window, { video: new Set([VIDEO_BREAK_INDEX]), audio: BREAKS });
    const videoTrack = trackByHandler(bytes, HANDLER_VIDEO);
    const audioTrack = trackByHandler(bytes, HANDLER_AUDIO);
    assert.equal(videoTrack.times.length, SEGMENT_COUNT * FRAMES_PER_SEGMENT);
    assert.equal(audioTrack.times.length, SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
    assertContinuous(videoTrack, `video, window ${window}`);
    assertContinuous(audioTrack, `audio, window ${window}`);
    assert.equal(audioTrack.times[audioBoundary], expectedAudioStart, `window ${window}: audio starts on the ordinal base`);
    assert.equal(videoTrack.times[videoBoundary], expectedVideoStart, `window ${window}: video starts at its own end`);
    const timelines = {
      video: { times: videoTrack.times, durations: videoTrack.durations, sizes: videoTrack.sizes },
      audio: { times: audioTrack.times, durations: audioTrack.durations, sizes: audioTrack.sizes }
    };
    reference = reference || timelines;
    assert.deepEqual(timelines, reference, `window ${window} yields the same per-sample timelines`);
  }
});

test('dual muxer pairs breaks by ordinal when the ADTS audio breaks before the video', () => {
  const VIDEO_BREAK_INDEX = BREAK_INDEX + 1;
  const video = buildVideoBrokenAt(VIDEO_BREAK_INDEX);
  const adts = buildAdtsSegments({
    segmentCount: SEGMENT_COUNT,
    framesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
    sampleRate: SAMPLE_RATE_44K
  });
  const audioBoundary = BREAK_INDEX * AUDIO_FRAMES_PER_SEGMENT;
  const videoBoundary = VIDEO_BREAK_INDEX * FRAMES_PER_SEGMENT;
  // The audio breaks first: base = max(video end of 3 segments, audio end of 3 segments rounded up to
  // 90 kHz); the audio converter jumps to that base, the video starts at its own end when it is later.
  const audioEnd90k = Math.ceil((audioBoundary * AAC_SAMPLES_PER_FRAME * TS_CLOCK_HZ) / SAMPLE_RATE_44K);
  const base90k = Math.max(BREAK_INDEX * FRAMES_PER_SEGMENT * TICKS_PER_FRAME, audioEnd90k);
  const expectedAudioStart = Math.max(audioBoundary * AAC_SAMPLES_PER_FRAME, ticksFromBase90k(base90k, SAMPLE_RATE_44K));
  const expectedVideoStart = Math.max(base90k, videoBoundary * TICKS_PER_FRAME);
  let reference = null;
  for (const window of FLUSH_WINDOWS) {
    const bytes = runDual(video, adts, window, { video: new Set([VIDEO_BREAK_INDEX]), audio: BREAKS });
    const videoTrack = trackByHandler(bytes, HANDLER_VIDEO);
    const audioTrack = trackByHandler(bytes, HANDLER_AUDIO);
    assert.equal(videoTrack.times.length, SEGMENT_COUNT * FRAMES_PER_SEGMENT);
    assert.equal(audioTrack.times.length, SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
    assertContinuous(videoTrack, `video, window ${window}`);
    assertStrictlyIncreasing(audioTrack, `audio, window ${window}`);
    assert.equal(audioTrack.times[audioBoundary], expectedAudioStart, `window ${window}: audio starts on the ordinal base`);
    assert.equal(videoTrack.times[videoBoundary], expectedVideoStart, `window ${window}: video starts at its own end`);
    const timelines = {
      video: { times: videoTrack.times, durations: videoTrack.durations, sizes: videoTrack.sizes },
      audio: { times: audioTrack.times, durations: audioTrack.durations, sizes: audioTrack.sizes }
    };
    reference = reference || timelines;
    assert.deepEqual(timelines, reference, `window ${window} yields the same per-sample timelines`);
  }
});

/* ---------------------------------------------------------------- 6. VOD */

test('rebaseTimelinesTogether starts the video and audio timelines of a VOD on the same base', () => {
  const video = buildBrokenTs(videoOptions);
  const audio = buildBrokenTs(audioOnlyOptions(SAMPLE_RATE_48K));
  const options = { discontinuityIndices: [BREAK_INDEX], deferTimelineRebase: true };
  const videoResult = transmuxTsSegmentsToMp4Parts(video, Transmuxer, options);
  const audioResult = transmuxTsSegmentsToMp4Parts(audio, Transmuxer, options);
  const videoBoundary = TIMELINE_ONE_SEGMENTS * FRAMES_PER_SEGMENT;
  const audioBoundary = TIMELINE_ONE_SEGMENTS * AUDIO_FRAMES_PER_SEGMENT;
  assert.equal(videoResult.timelineRebased, false);
  const unshifted = trackByHandler(concatBytes(videoResult.parts), HANDLER_VIDEO);
  assert.equal(unshifted.times[videoBoundary], 0, 'a deferred result keeps the timeline restarted at zero');

  rebaseTimelinesTogether([videoResult, audioResult]);
  assert.equal(videoResult.timelineRebased, true);
  assert.equal(audioResult.timelineRebased, true);
  const videoTrack = trackByHandler(concatBytes(videoResult.parts), HANDLER_VIDEO);
  const audioTrack = trackByHandler(concatBytes(audioResult.parts), HANDLER_AUDIO);
  assertContinuous(videoTrack, 'video');
  assertContinuous(audioTrack, 'audio');
  assert.ok(
    Math.abs((videoTrack.times[videoBoundary] / VIDEO_TIMESCALE) - (audioTrack.times[audioBoundary] / SAMPLE_RATE_48K)) <=
      (1 / SAMPLE_RATE_48K) + (1 / VIDEO_TIMESCALE),
    'both tracks start the second timeline on the same base'
  );

  const snapshot = sha256(concatBytes(videoResult.parts));
  rebaseTimelinesTogether([videoResult, audioResult, null, {}]);
  assert.equal(sha256(concatBytes(videoResult.parts)), snapshot, 'a result is rebased exactly once');
});

/* ---------------------------------------------------------------- 7. PID change */

test('a PID change at the break keeps every fragment on a track declared by the init segment', () => {
  const segments = buildBrokenTs(muxedOptions(SAMPLE_RATE_48K), { videoPid: CHANGED_VIDEO_PID, audioPid: CHANGED_AUDIO_PID });
  const outputs = [
    runStreamed(segments, 1),
    runStreamed(segments, SEGMENT_COUNT),
    concatBytes(transmuxTsSegmentsToMp4Parts(segments, Transmuxer, { discontinuityIndices: [BREAK_INDEX] }).parts)
  ];
  for (const bytes of outputs) {
    const description = describeFmp4(bytes);
    const declared = new Set(description.tracks.map((track) => track.trackId));
    assert.equal(declared.size, 2);
    for (const fragment of description.fragments) {
      assert.ok(declared.has(fragment.trackId), `fragment track ${fragment.trackId} is declared in the init segment`);
    }
    assertContinuous(trackByHandler(bytes, HANDLER_VIDEO), 'video');
    assertContinuous(trackByHandler(bytes, HANDLER_AUDIO), 'audio');
    assert.equal(trackByHandler(bytes, HANDLER_VIDEO).times.length, SEGMENT_COUNT * FRAMES_PER_SEGMENT);
  }
});

/* ---------------------------------------------------------------- 8. units */

/**
 * Builds a moof/mdat pair with one traf carrying only the boxes given.
 * @param {{ trackId?: number, tfdt?: { version: number, time: number } | null, trun?: { duration: number, count: number } | null, defaultDuration?: number }} spec
 * @returns {Uint8Array}
 */
function buildFakeChunk({ trackId = 1, tfdt = null, trun = null, defaultDuration = 0 }) {
  const FULL_BOX_HEADER_BYTES = 4;
  const TFHD_DEFAULT_DURATION_FLAG = 0x08;
  const TRUN_DURATION_FLAG = 0x100;
  const TRUN_SIZE_FLAG = 0x200;
  const SAMPLE_BYTES = 8;
  const tfhd = new Uint8Array(FULL_BOX_HEADER_BYTES + 4 + (defaultDuration ? 4 : 0));
  const tfhdView = new DataView(tfhd.buffer);
  tfhdView.setUint32(0, defaultDuration ? TFHD_DEFAULT_DURATION_FLAG : 0);
  tfhdView.setUint32(FULL_BOX_HEADER_BYTES, trackId);
  if (defaultDuration) {
    tfhdView.setUint32(FULL_BOX_HEADER_BYTES + 4, defaultDuration);
  }
  const children = [buildIsoBox('tfhd', [tfhd])];
  if (tfdt) {
    const body = new Uint8Array(FULL_BOX_HEADER_BYTES + (tfdt.version === 1 ? 8 : 4));
    const view = new DataView(body.buffer);
    view.setUint32(0, tfdt.version << 24);
    if (tfdt.version === 1) {
      view.setBigUint64(FULL_BOX_HEADER_BYTES, BigInt(tfdt.time));
    } else {
      view.setUint32(FULL_BOX_HEADER_BYTES, tfdt.time);
    }
    children.push(buildIsoBox('tfdt', [body]));
  }
  if (trun) {
    const hasDuration = trun.duration > 0;
    const body = new Uint8Array(FULL_BOX_HEADER_BYTES + 4 + (trun.count * (hasDuration ? SAMPLE_BYTES : 0)));
    const view = new DataView(body.buffer);
    view.setUint32(0, hasDuration ? TRUN_DURATION_FLAG | TRUN_SIZE_FLAG : 0);
    view.setUint32(FULL_BOX_HEADER_BYTES, trun.count);
    for (let i = 0; hasDuration && i < trun.count; i += 1) {
      view.setUint32(FULL_BOX_HEADER_BYTES + 4 + (i * SAMPLE_BYTES), trun.duration);
    }
    children.push(buildIsoBox('trun', [body]));
  }
  return concatBytes([buildIsoBox('moof', [buildIsoBox('traf', children)]), buildIsoBox('mdat', [new Uint8Array(4)])]);
}

test('ticksFromBase90k never lands before the end it was derived from', () => {
  for (const end of [0, 1, 1023, 1024, 44100, 123457, 3999999]) {
    const base90k = Math.ceil((end * TS_CLOCK_HZ) / SAMPLE_RATE_44K);
    assert.ok(ticksFromBase90k(base90k, SAMPLE_RATE_44K) >= end, `ceil keeps ${end} ticks`);
  }
  assert.equal(ticksFromBase90k(TS_CLOCK_HZ, SAMPLE_RATE_48K), SAMPLE_RATE_48K);
  assert.equal(ticksFromBase90k(0, SAMPLE_RATE_48K), 0);
});

test('prepareTimelineChunk with base 0 and identical ids leaves the bytes untouched', () => {
  const segments = buildTsSegments({ ...muxedOptions(SAMPLE_RATE_48K), segmentCount: TIMELINE_ONE_SEGMENTS });
  const result = transmuxTsSegmentsToMp4Parts(segments, Transmuxer);
  const [chunk] = result.dataChunks;
  const copy = new Uint8Array(chunk);
  const clock = createTimelineClock();
  const returned = prepareTimelineChunk({
    chunk, instanceInit: result.initSegment, firstInit: result.initSegment, base90k: 0, clock, owner: 'x'
  });
  assert.equal(returned, chunk);
  assert.deepEqual(chunk, copy);
  assert.ok(clock.base90k(['x']) > 0, 'the chunk end was recorded');
  assert.equal(clock.base90k(['other']), 0);
});

test('timeline helpers tolerate chunks without tfdt or trun and read defaults from tfhd', () => {
  const clock = createTimelineClock();
  const info = new Map([[1, { timescale: TS_CLOCK_HZ, handler: HANDLER_VIDEO }]]);
  const tfhdOnly = buildFakeChunk({});
  const noTrun = buildFakeChunk({ tfdt: { version: 1, time: 5 } });
  const noTfdt = buildFakeChunk({ trun: { duration: 10, count: 2 } });
  for (const chunk of [tfhdOnly, noTrun, noTfdt, new Uint8Array(0), Uint8Array.of(1, 2, 3), new Uint8Array(40)]) {
    assert.deepEqual(readTrafTimings(chunk), []);
    assert.doesNotThrow(() => shiftChunkDecodeTimes(chunk, new Map([[1, 100]])));
    assert.doesNotThrow(() => remapChunkTrackIds(chunk, new Map([[1, 2]])));
    assert.doesNotThrow(() => clock.observe('o', chunk, info));
  }
  assert.equal(clock.base90k(['o']), 0);
  const withDefault = buildFakeChunk({ tfdt: { version: 1, time: 1000 }, trun: { duration: 0, count: 4 }, defaultDuration: 25 });
  assert.deepEqual(readTrafTimings(withDefault), [{ trackId: 1, baseDecodeTime: 1000, duration: 100 }]);
  const explicit = buildFakeChunk({ tfdt: { version: 0, time: 7 }, trun: { duration: 30, count: 3 } });
  assert.deepEqual(readTrafTimings(explicit), [{ trackId: 1, baseDecodeTime: 7, duration: 90 }]);
});

test('shiftChunkDecodeTimes patches tfdt in place and rejects a version 0 overflow', () => {
  const v1 = buildFakeChunk({ tfdt: { version: 1, time: 1000 }, trun: { duration: 10, count: 1 } });
  shiftChunkDecodeTimes(v1, new Map([[1, 2 ** 40]]));
  assert.equal(readTrafTimings(v1)[0].baseDecodeTime, 1000 + (2 ** 40));
  const v0 = buildFakeChunk({ tfdt: { version: 0, time: 1000 }, trun: { duration: 10, count: 1 } });
  shiftChunkDecodeTimes(v0, new Map([[1, 24]]));
  assert.equal(readTrafTimings(v0)[0].baseDecodeTime, 1024);
  assert.throws(() => shiftChunkDecodeTimes(v0, new Map([[1, 2 ** 32]])), /TFDT_OVERFLOW/);
  const other = buildFakeChunk({ trackId: 2, tfdt: { version: 1, time: 5 }, trun: { duration: 10, count: 1 } });
  shiftChunkDecodeTimes(other, new Map([[1, 100]]));
  assert.equal(readTrafTimings(other)[0].baseDecodeTime, 5, 'a track without an offset is not shifted');
  remapChunkTrackIds(other, new Map([[2, 9]]));
  assert.equal(readTrafTimings(other)[0].trackId, 9);
});

test('readTrackInfo reads the handler and timescale of every track of a muxed init', () => {
  const segments = buildTsSegments({ ...muxedOptions(SAMPLE_RATE_44K), segmentCount: 1 });
  const { initSegment } = transmuxTsSegmentsToMp4Parts(segments, Transmuxer);
  const timescales = new Map([...readTrackInfo(initSegment).values()].map((info) => [info.handler, info.timescale]));
  assert.deepEqual([...timescales.entries()].sort(), [[HANDLER_AUDIO, SAMPLE_RATE_44K], [HANDLER_VIDEO, VIDEO_TIMESCALE]]);
  assert.equal(readTrackInfo(null).size, 0);
});

/* ---------------------------------------------------------------- 9. no break */

test('streams without a break keep the exact bytes produced before the timeline rework', () => {
  const videoOnly = buildTsSegments({ segmentCount: SEGMENT_COUNT, framesPerSegment: FRAMES_PER_SEGMENT });
  const muxed = buildTsSegments({
    segmentCount: SEGMENT_COUNT,
    framesPerSegment: FRAMES_PER_SEGMENT,
    audioFramesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
    audio: true
  });
  const adts = buildAdtsSegments({
    segmentCount: SEGMENT_COUNT,
    framesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
    sampleRate: SAMPLE_RATE_44K
  });
  const none = new Set();
  for (const window of FLUSH_WINDOWS) {
    assert.equal(sha256(runStreamed(videoOnly, window, none)), NO_BREAK_HASHES.videoOnly[window], `video only, window ${window}`);
    assert.equal(sha256(runStreamed(muxed, window, none)), NO_BREAK_HASHES.muxed[window], `muxed, window ${window}`);
    const dual = runDual(videoOnly, adts, window, { video: none, audio: none });
    assert.equal(sha256(dual), NO_BREAK_HASHES.dualTsAdts[window], `dual TS and ADTS, window ${window}`);
    assert.equal(
      sha256(restoreLegacyAdtsHdlr(dual)),
      LEGACY_DUAL_TS_ADTS_HASHES[window],
      `dual TS and ADTS with the legacy hdlr restored, window ${window}`
    );
  }
  assert.equal(sha256(concatBytes(transmuxTsSegmentsToMp4Parts(videoOnly, Transmuxer).parts)), NO_BREAK_HASHES.vodVideoOnly);
  assert.equal(sha256(concatBytes(transmuxTsSegmentsToMp4Parts(muxed, Transmuxer).parts)), NO_BREAK_HASHES.vodMuxed);
});

test('restoreLegacyAdtsHdlr rewrites every moov of the output and leaves outputs without one untouched', () => {
  const adts = buildAdtsSegments({ segmentCount: 2, framesPerSegment: AUDIO_FRAMES_PER_SEGMENT, sampleRate: SAMPLE_RATE_44K });
  const video = buildTsSegments({ segmentCount: 2, framesPerSegment: FRAMES_PER_SEGMENT });
  const dual = runDual(video, adts, 1, { video: new Set(), audio: new Set() });
  const restored = restoreLegacyAdtsHdlr(dual);
  assert.equal(restored.byteLength, dual.byteLength - 2, 'one sound hdlr shrinks by 2 bytes, the video hdlr is untouched');
  const twice = restoreLegacyAdtsHdlr(concatBytes([dual, dual]));
  assert.deepEqual(twice, concatBytes([restored, restored]), 'two concatenated outputs are both rewritten');
  assert.equal(restoreLegacyAdtsHdlr(new Uint8Array(0)).byteLength, 0, 'empty output');
  const noMoov = buildIsoBox('free', [new Uint8Array(8)]);
  assert.deepEqual(restoreLegacyAdtsHdlr(noMoov), noMoov, 'no moov: unchanged');
});
