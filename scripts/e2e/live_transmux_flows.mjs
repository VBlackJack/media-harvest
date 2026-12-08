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
 * Chromium end-to-end flow for a live HLS stream made of an H.264 MPEG-TS video playlist and a
 * separate packed AAC (ADTS) audio rendition declared with EXT-X-MEDIA in a master playlist.
 * It exercises the real mux.js transmux inside the extension offscreen document and the real
 * OPFS output spool, then checks that the saved file is a two-track fragmented MP4.
 */

import assert from 'node:assert/strict';
import { describeFmp4, totalSamples } from '../../tests/live_media_fixtures.js';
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
import { LIVE_TS_AAC_FRAMES_PER_SEGMENT, LIVE_TS_FRAMES_PER_SEGMENT, PATH_LIVE_TS_MASTER } from './live_transmux_fixtures.mjs';

const MSG_DOWNLOAD_MEDIA = 'DOWNLOAD_MEDIA';
const MSG_STOP_LIVE_RECORD = 'STOP_LIVE_RECORD';

const FLOW_NAME = 'live-ts-aac';
const FILE_NAME = 'e2e_live_ts_aac.mp4';
const REQUEST_ID = 'e2elivetsaac';
const RESPONSE_KEY = 'livetsaac';
const POLL_INTERVAL_MS = 300;
const MIN_SEGMENTS_PER_TRACK = 6;
const POLLS_TIMEOUT_MS = 40000;
const RESPONSE_TIMEOUT_MS = 40000;
const SHORT_POLL_MS = 150;
const EXPECTED_TRACK_COUNT = 2;
const HANDLER_VIDEO = 'vide';
const HANDLER_AUDIO = 'soun';
const MOOV_HEAD_TYPES = ['ftyp', 'moov'];
const FRAGMENT_TYPES = ['moof', 'mdat'];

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
 * Flow: live recording of the TS + packed AAC master playlist, stopped by the user.
 * @param {object} ctx Runner context extended with `liveTs` (the live TS fixture routes).
 */
async function flowLiveTsAac(ctx) {
  const { stats } = ctx.liveTs;
  await startMessage(ctx, RESPONSE_KEY, {
    type: MSG_DOWNLOAD_MEDIA,
    payload: {
      url: `${ctx.baseUrl}${PATH_LIVE_TS_MASTER}`,
      isStream: true,
      recordLive: true,
      pollIntervalMs: POLL_INTERVAL_MS,
      filename: FILE_NAME,
      requestId: REQUEST_ID
    }
  });
  const enough = await pollUntil(
    async () => stats.video.segmentsServed.size >= MIN_SEGMENTS_PER_TRACK
      && stats.audio.segmentsServed.size >= MIN_SEGMENTS_PER_TRACK,
    POLLS_TIMEOUT_MS,
    SHORT_POLL_MS
  );
  assert.ok(enough, `fewer than ${MIN_SEGMENTS_PER_TRACK} segments per track within ${POLLS_TIMEOUT_MS}ms: video ${stats.video.segmentsServed.size}, audio ${stats.audio.segmentsServed.size}`);

  const stopResponse = await sendShort(ctx, { type: MSG_STOP_LIVE_RECORD, requestId: REQUEST_ID });
  assert.ok(stopResponse && stopResponse.ok === true, `STOP_LIVE_RECORD answered ${JSON.stringify(stopResponse)}`);

  const response = await waitResponse(ctx, RESPONSE_KEY, RESPONSE_TIMEOUT_MS);
  const done = await waitDownloadComplete(ctx, requireDownloadId(response));
  assertDownloadLocation(ctx, done, FILE_NAME);
  const bytes = await readFileWithRetry(done.filename);

  const description = describeFmp4(bytes);
  assertTopLevelLayout(description.topLevelTypes);
  assert.equal(description.tracks.length, EXPECTED_TRACK_COUNT, `expected ${EXPECTED_TRACK_COUNT} tracks, got ${JSON.stringify(description.tracks)}`);
  assert.deepEqual(description.tracks.map((track) => track.handler).sort(), [HANDLER_AUDIO, HANDLER_VIDEO].sort(), 'moov must hold a video and an audio track');
  const videoTrack = description.tracks.find((track) => track.handler === HANDLER_VIDEO);
  const audioTrack = description.tracks.find((track) => track.handler === HANDLER_AUDIO);

  const videoSegments = stats.video.segmentsServed.size;
  assert.equal(
    totalSamples(description, videoTrack.trackId),
    LIVE_TS_FRAMES_PER_SEGMENT * videoSegments,
    `video samples differ from ${LIVE_TS_FRAMES_PER_SEGMENT} frames x ${videoSegments} served video segments`
  );
  const audioSegments = stats.audio.segmentsServed.size;
  assert.equal(
    totalSamples(description, audioTrack.trackId),
    LIVE_TS_AAC_FRAMES_PER_SEGMENT * audioSegments,
    `audio samples differ from ${LIVE_TS_AAC_FRAMES_PER_SEGMENT} frames x ${audioSegments} served audio segments`
  );

  for (const track of [videoTrack, audioTrack]) {
    const times = description.fragments.filter((fragment) => fragment.trackId === track.trackId).map((fragment) => fragment.baseDecodeTime);
    assert.ok(times.length > 0, `track ${track.trackId} has no fragment`);
    times.forEach((time, position) => {
      if (position > 0) {
        assert.ok(time > times[position - 1], `tfdt of track ${track.trackId} (${track.handler}) does not strictly increase: ${JSON.stringify(times)}`);
      }
    });
  }

  await assertSpoolCleaned(ctx, REQUEST_ID);
}

/**
 * Runs the live TS + packed AAC flow.
 * @param {{
 *   cdp: object,
 *   sessionId: string,
 *   baseUrl: string,
 *   downloadDir: string,
 *   routes: object,
 *   liveTs: {stats: object, reset: () => void},
 *   log: (line: string) => void
 * }} ctx
 * @returns {Promise<void>}
 */
export async function runLiveTransmuxFlows(ctx) {
  ctx.log('Live transmux flows:');
  ctx.liveTs.reset();
  await runFlow(ctx, FLOW_NAME, () => flowLiveTsAac(ctx));
}
