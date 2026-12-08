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
 * Chromium end-to-end flows for a live H.264 MPEG-TS media playlist whose PTS timeline restarts
 * at a fixed segment: once with EXT-X-DISCONTINUITY listed before that segment, once with the
 * window jumping over it so that only EXT-X-DISCONTINUITY-SEQUENCE reveals the break. Both check
 * in the saved fragmented MP4 that the decode times are exactly continuous across the break: the
 * first fragment starts at 0, every fragment starts exactly where the previous one ends, and the
 * last one ends at the total sample count times the frame duration.
 */

import assert from 'node:assert/strict';
import { describeFmp4, TICKS_PER_FRAME, totalSamples } from '../../tests/live_media_fixtures.js';
import {
  assertDownloadLocation,
  assertSpoolCleaned,
  pollUntil,
  readFileWithRetry,
  requireDownloadId,
  runFlow,
  sendShort,
  startMessage,
  waitDownloadComplete,
  waitResponse
} from './flows.mjs';
import {
  LIVE_DISCONTINUITY_BREAK_INDEX,
  LIVE_DISCONTINUITY_FRAMES_PER_SEGMENT,
  LIVE_DISCONTINUITY_MODE_SKIPPED,
  LIVE_DISCONTINUITY_MODE_TAGGED,
  liveDiscontinuityPlaylistPath
} from './live_discontinuity_fixtures.mjs';

const MSG_DOWNLOAD_MEDIA = 'DOWNLOAD_MEDIA';
const MSG_STOP_LIVE_RECORD = 'STOP_LIVE_RECORD';

const POLL_INTERVAL_MS = 300;
const POLLS_TIMEOUT_MS = 40000;
const RESPONSE_TIMEOUT_MS = 40000;
const SHORT_POLL_MS = 150;
/** Segments that must be served after the break before the recording is stopped. */
const SEGMENTS_AFTER_BREAK = 3;
const EXPECTED_TRACK_COUNT = 1;
const HANDLER_VIDEO = 'vide';
const MOOV_HEAD_TYPES = ['ftyp', 'moov'];
const FRAGMENT_TYPES = ['moof', 'mdat'];

/**
 * Per-flow settings.
 * @type {Readonly<Record<string, {flowName: string, fileName: string, requestId: string, responseKey: string}>>}
 */
const FLOWS = Object.freeze({
  [LIVE_DISCONTINUITY_MODE_TAGGED]: {
    flowName: 'live-ts-discontinuity',
    fileName: 'e2e_live_ts_discontinuity.mp4',
    requestId: 'e2elivetsdisc',
    responseKey: 'livetsdisc'
  },
  [LIVE_DISCONTINUITY_MODE_SKIPPED]: {
    flowName: 'live-ts-discontinuity-skipped',
    fileName: 'e2e_live_ts_discontinuity_skipped.mp4',
    requestId: 'e2elivetsdiscskip',
    responseKey: 'livetsdiscskip'
  }
});

/**
 * Asserts that the top-level layout is ftyp, moov, then only moof/mdat pairs.
 * @param {Array<string>} types
 */
function assertTopLevelLayout(types) {
  assert.deepEqual(types.slice(0, MOOV_HEAD_TYPES.length), MOOV_HEAD_TYPES, 'file must start with ftyp, moov');
  const tail = types.slice(MOOV_HEAD_TYPES.length);
  assert.ok(tail.length > 0, 'no fragment after moov');
  tail.forEach((type, position) => {
    assert.equal(type, FRAGMENT_TYPES[position % FRAGMENT_TYPES.length], `box ${position} after moov is "${type}", expected alternating moof/mdat`);
  });
  assert.equal(tail.length % FRAGMENT_TYPES.length, 0, 'fragment boxes do not come in moof/mdat pairs');
}

/**
 * Records the discontinuity fixture of one mode and checks the saved file.
 * @param {object} ctx Runner context extended with `liveDiscontinuity` (fixture routes by mode).
 * @param {string} mode
 */
async function flowLiveDiscontinuity(ctx, mode) {
  const { flowName, fileName, requestId, responseKey } = FLOWS[mode];
  const { stats } = ctx.liveDiscontinuity[mode];
  await startMessage(ctx, responseKey, {
    type: MSG_DOWNLOAD_MEDIA,
    payload: {
      url: `${ctx.baseUrl}${liveDiscontinuityPlaylistPath(mode)}`,
      isStream: true,
      recordLive: true,
      pollIntervalMs: POLL_INTERVAL_MS,
      filename: fileName,
      requestId
    }
  });
  const lastBeforeBreak = LIVE_DISCONTINUITY_BREAK_INDEX - 1;
  const lastAfterBreak = LIVE_DISCONTINUITY_BREAK_INDEX + SEGMENTS_AFTER_BREAK;
  const enough = await pollUntil(
    async () => stats.segmentsServed.has(lastBeforeBreak) && stats.segmentsServed.has(lastAfterBreak),
    POLLS_TIMEOUT_MS,
    SHORT_POLL_MS
  );
  assert.ok(enough, `${flowName}: segments ${lastBeforeBreak} and ${lastAfterBreak} not both served within ${POLLS_TIMEOUT_MS}ms: ${JSON.stringify([...stats.segmentsServed])}`);

  const stopResponse = await sendShort(ctx, { type: MSG_STOP_LIVE_RECORD, requestId });
  assert.ok(stopResponse && stopResponse.ok === true, `STOP_LIVE_RECORD answered ${JSON.stringify(stopResponse)}`);

  const response = await waitResponse(ctx, responseKey, RESPONSE_TIMEOUT_MS);
  const done = await waitDownloadComplete(ctx, requireDownloadId(response));
  assertDownloadLocation(ctx, done, fileName);
  const bytes = await readFileWithRetry(done.filename);

  const description = describeFmp4(bytes);
  assertTopLevelLayout(description.topLevelTypes);
  assert.equal(description.tracks.length, EXPECTED_TRACK_COUNT, `expected ${EXPECTED_TRACK_COUNT} track, got ${JSON.stringify(description.tracks)}`);
  const [videoTrack] = description.tracks;
  assert.equal(videoTrack.handler, HANDLER_VIDEO, 'moov must hold a video track');

  const servedSegments = stats.segmentsServed.size;
  assert.equal(
    totalSamples(description, videoTrack.trackId),
    LIVE_DISCONTINUITY_FRAMES_PER_SEGMENT * servedSegments,
    `video samples differ from ${LIVE_DISCONTINUITY_FRAMES_PER_SEGMENT} frames x ${servedSegments} served segments`
  );
  assert.ok(stats.segmentsServed.has(LIVE_DISCONTINUITY_BREAK_INDEX) === (mode === LIVE_DISCONTINUITY_MODE_TAGGED),
    `segment ${LIVE_DISCONTINUITY_BREAK_INDEX} served: ${stats.segmentsServed.has(LIVE_DISCONTINUITY_BREAK_INDEX)}, mode ${mode}`);
  assert.equal(stats.segmentsListed.has(LIVE_DISCONTINUITY_BREAK_INDEX), mode === LIVE_DISCONTINUITY_MODE_TAGGED,
    `segment ${LIVE_DISCONTINUITY_BREAK_INDEX} listing does not match mode ${mode}`);

  const fragments = description.fragments.filter((fragment) => fragment.trackId === videoTrack.trackId);
  assert.ok(fragments.length > 1, `${flowName}: expected several fragments, got ${fragments.length}`);
  const times = fragments.map((fragment) => fragment.baseDecodeTime);
  assert.equal(times[0], 0, `${flowName}: first tfdt is ${times[0]}, expected 0: ${JSON.stringify(times)}`);
  let previousEnd = 0;
  fragments.forEach((fragment, position) => {
    assert.equal(fragment.baseDecodeTime, previousEnd, `${flowName}: fragment ${position} starts at ${fragment.baseDecodeTime}, expected exactly the end ${previousEnd} of the previous one: ${JSON.stringify(times)}`);
    previousEnd = fragment.baseDecodeTime + fragment.sampleDurations.reduce((sum, duration) => sum + duration, 0);
  });
  assert.equal(previousEnd, totalSamples(description, videoTrack.trackId) * TICKS_PER_FRAME, `${flowName}: last fragment ends at ${previousEnd}, expected total samples x ${TICKS_PER_FRAME}`);

  await assertSpoolCleaned(ctx, requestId);
}

/**
 * Runs the live TS discontinuity flows.
 * @param {{
 *   cdp: object,
 *   sessionId: string,
 *   baseUrl: string,
 *   downloadDir: string,
 *   routes: object,
 *   liveDiscontinuity: Record<string, {stats: object, reset: () => void}>,
 *   log: (line: string) => void
 * }} ctx
 * @returns {Promise<void>}
 */
export async function runLiveDiscontinuityFlows(ctx) {
  ctx.log('Live TS discontinuity flows:');
  for (const mode of [LIVE_DISCONTINUITY_MODE_TAGGED, LIVE_DISCONTINUITY_MODE_SKIPPED]) {
    ctx.liveDiscontinuity[mode].reset();
    await runFlow(ctx, FLOWS[mode].flowName, () => flowLiveDiscontinuity(ctx, mode));
  }
}
