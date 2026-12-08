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
 * Sanity checks of the TS and ADTS fixture builders used by the timeline tests: they must produce
 * what the tests assume before any mux.js output is judged with them.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { transmuxTsSegmentsToMp4Parts } from '../src/shared/ts_transmuxer.js';
import {
  AAC_SAMPLES_PER_FRAME,
  TICKS_PER_FRAME,
  buildAdtsSegments,
  buildTsSegments,
  concatBytes,
  describeFmp4,
  loadMuxjs,
  totalSamples
} from './live_media_fixtures.js';

const { Transmuxer } = loadMuxjs();

const SEGMENT_COUNT = 3;
const FRAMES_PER_SEGMENT = 6;
const AUDIO_FRAMES_PER_SEGMENT = 9;
const ALTERNATE_SAMPLE_RATE = 44100;
const ADTS_FREQ_INDEX_BYTE = 2;
const ADTS_FREQ_INDEX_SHIFT = 2;
const ADTS_FREQ_INDEX_MASK = 0x0f;
const ADTS_FREQ_INDEX_44K = 4;
const ADTS_FREQ_INDEX_48K = 3;
const CUSTOM_VIDEO_PID = 0x0200;
const CUSTOM_AUDIO_PID = 0x0201;

/**
 * @param {Array<Uint8Array>} segments
 * @returns {ReturnType<typeof describeFmp4>}
 */
function describeTranscoded(segments) {
  return describeFmp4(concatBytes(transmuxTsSegmentsToMp4Parts(segments, Transmuxer).parts));
}

test('ADTS fixture selects the frequency index of the requested sample rate', () => {
  const [first48] = buildAdtsSegments({ segmentCount: 1, framesPerSegment: 1 });
  const [first44] = buildAdtsSegments({ segmentCount: 1, framesPerSegment: 1, sampleRate: ALTERNATE_SAMPLE_RATE });
  assert.equal((first48[ADTS_FREQ_INDEX_BYTE] >> ADTS_FREQ_INDEX_SHIFT) & ADTS_FREQ_INDEX_MASK, ADTS_FREQ_INDEX_48K);
  assert.equal((first44[ADTS_FREQ_INDEX_BYTE] >> ADTS_FREQ_INDEX_SHIFT) & ADTS_FREQ_INDEX_MASK, ADTS_FREQ_INDEX_44K);
  assert.throws(() => buildAdtsSegments({ segmentCount: 1, framesPerSegment: 1, sampleRate: 1234 }), /Unsupported ADTS sample rate/);
});

test('muxed TS fixture transmuxes into one video and one audio track with per-sample durations', () => {
  const segments = buildTsSegments({
    segmentCount: SEGMENT_COUNT,
    framesPerSegment: FRAMES_PER_SEGMENT,
    audioFramesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
    audio: true
  });
  const description = describeTranscoded(segments);
  assert.deepEqual(description.tracks.map((track) => track.handler).sort(), ['soun', 'vide']);
  const video = description.tracks.find((track) => track.handler === 'vide');
  const audio = description.tracks.find((track) => track.handler === 'soun');
  assert.equal(totalSamples(description, video.trackId), SEGMENT_COUNT * FRAMES_PER_SEGMENT);
  assert.equal(totalSamples(description, audio.trackId), SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
  for (const fragment of description.fragments) {
    assert.equal(fragment.sampleDurations.length, fragment.sampleCount);
    assert.equal(fragment.sampleSizes.length, fragment.sampleCount);
    const expected = fragment.trackId === video.trackId ? TICKS_PER_FRAME : AAC_SAMPLES_PER_FRAME;
    assert.ok(fragment.sampleDurations.every((duration) => duration === expected));
  }
});

test('TS fixture honours custom PIDs and builds audio-only and video-only streams', () => {
  const audioOnly = describeTranscoded(buildTsSegments({
    segmentCount: SEGMENT_COUNT,
    audioFramesPerSegment: AUDIO_FRAMES_PER_SEGMENT,
    video: false,
    audio: true,
    audioPid: CUSTOM_AUDIO_PID
  }));
  assert.deepEqual(audioOnly.tracks, [{ trackId: CUSTOM_AUDIO_PID, handler: 'soun' }]);
  assert.equal(totalSamples(audioOnly, CUSTOM_AUDIO_PID), SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);

  const videoOnly = describeTranscoded(buildTsSegments({
    segmentCount: SEGMENT_COUNT,
    framesPerSegment: FRAMES_PER_SEGMENT,
    videoPid: CUSTOM_VIDEO_PID
  }));
  assert.deepEqual(videoOnly.tracks, [{ trackId: CUSTOM_VIDEO_PID, handler: 'vide' }]);
});
