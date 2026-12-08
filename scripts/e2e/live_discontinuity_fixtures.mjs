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
 * Fixture routes for the live TS discontinuity end-to-end flows: a single-variant media playlist
 * of H.264 MPEG-TS segments whose PTS timeline restarts at a fixed segment index. The playlist
 * is a live sliding window that advances by one segment on every GET and stops sliding at the end
 * of the segment pool (POOL_SEGMENTS), where it keeps listing the last window. Two modes:
 * - "tagged": the window lists EXT-X-DISCONTINUITY before the restart segment while it is in the
 *   window, and EXT-X-DISCONTINUITY-SEQUENCE moves from 0 to 1 once that segment slid out.
 * - "skipped": the first GET after the segment before the restart was served jumps past the
 *   restart segment, so it is never listed and only the discontinuity sequence (1, no tag)
 *   reveals the break. This models a client that missed polls: a compliant server would publish
 *   the restart segment. The jump is keyed on the served segment, not on a GET count, so an extra
 *   probe or a retried GET cannot make the recorder miss the segment before the break.
 */

import { buildTsVideoSegments, TS_CLOCK_HZ } from '../../tests/live_media_fixtures.js';

/** Mode of the fixture that lists the discontinuity tag. */
export const LIVE_DISCONTINUITY_MODE_TAGGED = 'tagged';
/** Mode of the fixture whose window jumps over the restart segment. */
export const LIVE_DISCONTINUITY_MODE_SKIPPED = 'skipped';

/** Number of H.264 frames inside every video segment. */
export const LIVE_DISCONTINUITY_FRAMES_PER_SEGMENT = 4;
/** Index of the first segment of the second PTS timeline. */
export const LIVE_DISCONTINUITY_BREAK_INDEX = 5;

const PATH_PREFIXES = Object.freeze({
  [LIVE_DISCONTINUITY_MODE_TAGGED]: '/livetsdisc',
  [LIVE_DISCONTINUITY_MODE_SKIPPED]: '/livetsdiscskip'
});
const PLAYLIST_NAME = 'media.m3u8';
const MODES = Object.freeze(Object.keys(PATH_PREFIXES));

/** Number of segments listed in every playlist window. */
const WINDOW_SEGMENTS = 3;
/** Number of segments of the first timeline and of the second one. */
const FIRST_TIMELINE_SEGMENTS = LIVE_DISCONTINUITY_BREAK_INDEX;
const SECOND_TIMELINE_SEGMENTS = 20;
/** Total number of prebuilt segments; the window stops sliding at its end. */
const POOL_SEGMENTS = FIRST_TIMELINE_SEGMENTS + SECOND_TIMELINE_SEGMENTS;
/** The second timeline restarts at the first one's start, so it is lower than the first one's end. */
const FIRST_TIMELINE_START_TICKS = TS_CLOCK_HZ;
const SECOND_TIMELINE_START_TICKS = TS_CLOCK_HZ;
const SEGMENT_DURATION_SECONDS = '1.000';
const TARGET_DURATION_SECONDS = 1;
/** Discontinuity sequence before and after the restart segment left the window. */
const DISCONTINUITY_SEQUENCE_BEFORE = 0;
const DISCONTINUITY_SEQUENCE_AFTER = 1;
/** Segment whose service arms the jump of the "skipped" mode: the one just before the restart. */
const SKIP_TRIGGER_SEGMENT = LIVE_DISCONTINUITY_BREAK_INDEX - 1;
/** First segment listed after the jump of the "skipped" mode: the one right after the restart segment. */
const SKIP_LANDING_INDEX = LIVE_DISCONTINUITY_BREAK_INDEX + 1;
/** Media sequence held in "skipped" mode until the trigger segment is served: its window ends on that segment. */
const SKIP_HOLD_INDEX = SKIP_TRIGGER_SEGMENT - (WINDOW_SEGMENTS - 1);

const MIME_HLS = 'application/vnd.apple.mpegurl';
const MIME_TS = 'video/mp2t';
const MIME_TEXT = 'text/plain';
const CACHE_CONTROL_VALUE = 'no-store';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const ROUTE_BASE_URL = 'http://fixture.invalid';

/**
 * @param {string} mode One of the LIVE_DISCONTINUITY_MODE_* values.
 * @returns {string} Absolute URL path of the media playlist of that mode.
 */
export function liveDiscontinuityPlaylistPath(mode) {
  return `${PATH_PREFIXES[mode]}/${PLAYLIST_NAME}`;
}

/**
 * @typedef {object} LiveDiscontinuityStats
 * @property {number} playlistGets Playlist requests served so far.
 * @property {Set<number>} segmentsServed Segment indices answered with 200.
 * @property {number} highestExposed Highest segment index listed by a served playlist (-1 when none).
 * @property {Set<number>} segmentsListed Every segment index listed by a served playlist.
 */

/**
 * Builds the request handler of the live TS discontinuity fixture.
 * @param {string} mode LIVE_DISCONTINUITY_MODE_TAGGED or LIVE_DISCONTINUITY_MODE_SKIPPED.
 * @returns {{
 *   handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean,
 *   stats: LiveDiscontinuityStats,
 *   reset: () => void
 * }}
 */
export function createLiveDiscontinuityRoutes(mode) {
  if (!MODES.includes(mode)) {
    throw new Error(`Unknown live discontinuity mode "${mode}"`);
  }
  const prefix = PATH_PREFIXES[mode];
  const playlistPath = liveDiscontinuityPlaylistPath(mode);
  const segmentPath = new RegExp(`^${prefix}/(\\d+)\\.ts$`);
  const secondTimelineFirstFrame = FIRST_TIMELINE_SEGMENTS * LIVE_DISCONTINUITY_FRAMES_PER_SEGMENT;
  const pool = [
    ...buildTsVideoSegments({
      segmentCount: FIRST_TIMELINE_SEGMENTS,
      framesPerSegment: LIVE_DISCONTINUITY_FRAMES_PER_SEGMENT,
      startTicks: FIRST_TIMELINE_START_TICKS
    }),
    ...buildTsVideoSegments({
      segmentCount: SECOND_TIMELINE_SEGMENTS,
      framesPerSegment: LIVE_DISCONTINUITY_FRAMES_PER_SEGMENT,
      firstFrameIndex: secondTimelineFirstFrame,
      startTicks: SECOND_TIMELINE_START_TICKS
    })
  ];
  const stats = { playlistGets: 0, segmentsServed: new Set(), highestExposed: -1, segmentsListed: new Set() };

  /** First segment listed by the next GET once the "skipped" mode jumped, else null. */
  let skippedCursor = null;

  function reset() {
    skippedCursor = null;
    stats.playlistGets = 0;
    stats.segmentsServed.clear();
    stats.segmentsListed.clear();
    stats.highestExposed = -1;
  }

  function send(res, status, contentType, body) {
    const headers = { 'Cache-Control': CACHE_CONTROL_VALUE, 'Content-Type': contentType };
    if (typeof body !== 'string') {
      headers['Content-Length'] = body.byteLength;
    }
    res.writeHead(status, headers);
    res.end(body);
  }

  /** @returns {number} Media sequence (index of the first listed segment) of the current GET. */
  function firstListedIndex() {
    let first = stats.playlistGets;
    if (mode === LIVE_DISCONTINUITY_MODE_SKIPPED) {
      if (skippedCursor === null) {
        // Hold the window ending on the trigger segment until it was served, then jump past the break.
        first = Math.min(first, SKIP_HOLD_INDEX);
        if (first === SKIP_HOLD_INDEX && stats.segmentsServed.has(SKIP_TRIGGER_SEGMENT)) {
          skippedCursor = SKIP_LANDING_INDEX;
        }
      } else {
        skippedCursor += 1;
      }
      if (skippedCursor !== null) {
        first = skippedCursor;
      }
    }
    return Math.min(first, POOL_SEGMENTS - WINDOW_SEGMENTS);
  }

  function servePlaylist(res) {
    const first = firstListedIndex();
    stats.playlistGets += 1;
    stats.highestExposed = Math.max(stats.highestExposed, first + WINDOW_SEGMENTS - 1);
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${TARGET_DURATION_SECONDS}`,
      `#EXT-X-MEDIA-SEQUENCE:${first}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${first > LIVE_DISCONTINUITY_BREAK_INDEX ? DISCONTINUITY_SEQUENCE_AFTER : DISCONTINUITY_SEQUENCE_BEFORE}`
    ];
    for (let i = 0; i < WINDOW_SEGMENTS; i += 1) {
      const index = first + i;
      if (mode === LIVE_DISCONTINUITY_MODE_TAGGED && index === LIVE_DISCONTINUITY_BREAK_INDEX) {
        lines.push('#EXT-X-DISCONTINUITY');
      }
      stats.segmentsListed.add(index);
      lines.push(`#EXTINF:${SEGMENT_DURATION_SECONDS},`, `${index}.ts`);
    }
    send(res, HTTP_OK, MIME_HLS, `${lines.join('\n')}\n`);
  }

  function handle(req, res) {
    if (req.method !== 'GET') {
      return false;
    }
    const { pathname } = new URL(req.url, ROUTE_BASE_URL);
    if (pathname === playlistPath) {
      servePlaylist(res);
      return true;
    }
    const match = segmentPath.exec(pathname);
    if (match) {
      const index = Number(match[1]);
      if (index > stats.highestExposed || index >= POOL_SEGMENTS) {
        send(res, HTTP_NOT_FOUND, MIME_TEXT, 'not found');
      } else {
        stats.segmentsServed.add(index);
        send(res, HTTP_OK, MIME_TS, Buffer.from(pool[index]));
      }
      return true;
    }
    return false;
  }

  return { handle, stats, reset };
}
