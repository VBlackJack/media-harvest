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
 * Fixture routes for the live TS + packed AAC end-to-end flow: a master playlist that declares
 * an H.264 MPEG-TS video playlist and a separate packed AAC (ADTS) audio rendition through
 * EXT-X-MEDIA. Both media playlists are endless live sliding windows that advance by one
 * segment on every GET of that playlist, independently per track.
 */

import { buildAdtsSegments, buildTsVideoSegments } from '../../tests/live_media_fixtures.js';

/** URL prefix of every route served here. */
export const LIVE_TS_PATH_PREFIX = '/livets';
/** Master playlist path. */
export const PATH_LIVE_TS_MASTER = `${LIVE_TS_PATH_PREFIX}/master.m3u8`;
/** Number of H.264 frames inside every video segment. */
export const LIVE_TS_FRAMES_PER_SEGMENT = 4;
/** Number of AAC frames inside every audio segment. */
export const LIVE_TS_AAC_FRAMES_PER_SEGMENT = 6;

const TRACK_VIDEO = 'video';
const TRACK_AUDIO = 'audio';
const TRACKS = [TRACK_VIDEO, TRACK_AUDIO];
/** Number of segments listed in every playlist window. */
const WINDOW_SEGMENTS = 3;
/** Number of prebuilt segments per track; the window stops sliding at the end of the pool. */
const POOL_SEGMENTS = 60;
const SEGMENT_DURATION_SECONDS = '1.000';
const TARGET_DURATION_SECONDS = 1;
const AUDIO_GROUP_ID = 'aud';
const VIDEO_PLAYLIST_NAME = 'video.m3u8';
const AUDIO_PLAYLIST_NAME = 'audio.m3u8';
const BANDWIDTH_BPS = 500000;
const CODECS = 'avc1.42c00d,mp4a.40.2';
const RESOLUTION = '16x16';

const MIME_HLS = 'application/vnd.apple.mpegurl';
const MIME_TS = 'video/mp2t';
const MIME_AAC = 'audio/aac';
const CACHE_CONTROL_VALUE = 'no-store';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const ROUTE_BASE_URL = 'http://fixture.invalid';

const PLAYLIST_PATHS = Object.freeze({
  [TRACK_VIDEO]: `${LIVE_TS_PATH_PREFIX}/${VIDEO_PLAYLIST_NAME}`,
  [TRACK_AUDIO]: `${LIVE_TS_PATH_PREFIX}/${AUDIO_PLAYLIST_NAME}`
});
const SEGMENT_PATH = new RegExp(`^${LIVE_TS_PATH_PREFIX}/(v|a)/(\\d+)\\.(ts|aac)$`);
const SEGMENT_DIRS = Object.freeze({ v: TRACK_VIDEO, a: TRACK_AUDIO });
const SEGMENT_EXTENSIONS = Object.freeze({ [TRACK_VIDEO]: 'ts', [TRACK_AUDIO]: 'aac' });

/**
 * @typedef {object} LiveTsTrackStats
 * @property {number} playlistGets Playlist requests served so far.
 * @property {Set<number>} segmentsServed Segment indices answered with 200.
 * @property {number} highestExposed Highest segment index listed by a served playlist (-1 when none).
 */

/**
 * Builds the request handler of the live TS + packed AAC fixture.
 * @returns {{
 *   handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean,
 *   stats: { video: LiveTsTrackStats, audio: LiveTsTrackStats },
 *   reset: () => void
 * }}
 */
export function createLiveTransmuxRoutes() {
  const pools = {
    [TRACK_VIDEO]: buildTsVideoSegments({ segmentCount: POOL_SEGMENTS, framesPerSegment: LIVE_TS_FRAMES_PER_SEGMENT }),
    [TRACK_AUDIO]: buildAdtsSegments({ segmentCount: POOL_SEGMENTS, framesPerSegment: LIVE_TS_AAC_FRAMES_PER_SEGMENT })
  };
  const stats = {
    [TRACK_VIDEO]: { playlistGets: 0, segmentsServed: new Set(), highestExposed: -1 },
    [TRACK_AUDIO]: { playlistGets: 0, segmentsServed: new Set(), highestExposed: -1 }
  };

  function reset() {
    for (const track of TRACKS) {
      stats[track].playlistGets = 0;
      stats[track].segmentsServed.clear();
      stats[track].highestExposed = -1;
    }
  }

  function send(res, status, contentType, body) {
    const headers = { 'Cache-Control': CACHE_CONTROL_VALUE, 'Content-Type': contentType };
    if (typeof body !== 'string') {
      headers['Content-Length'] = body.byteLength;
    }
    res.writeHead(status, headers);
    res.end(body);
  }

  function renderMaster() {
    return [
      '#EXTM3U',
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${AUDIO_GROUP_ID}",NAME="main",DEFAULT=YES,AUTOSELECT=YES,URI="${AUDIO_PLAYLIST_NAME}"`,
      `#EXT-X-STREAM-INF:BANDWIDTH=${BANDWIDTH_BPS},RESOLUTION=${RESOLUTION},CODECS="${CODECS}",AUDIO="${AUDIO_GROUP_ID}"`,
      VIDEO_PLAYLIST_NAME,
      ''
    ].join('\n');
  }

  function servePlaylist(res, track) {
    const stream = stats[track];
    const first = Math.min(stream.playlistGets, POOL_SEGMENTS - WINDOW_SEGMENTS);
    stream.playlistGets += 1;
    stream.highestExposed = Math.max(stream.highestExposed, first + WINDOW_SEGMENTS - 1);
    const dir = track === TRACK_VIDEO ? 'v' : 'a';
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${TARGET_DURATION_SECONDS}`,
      `#EXT-X-MEDIA-SEQUENCE:${first}`
    ];
    for (let i = 0; i < WINDOW_SEGMENTS; i += 1) {
      lines.push(`#EXTINF:${SEGMENT_DURATION_SECONDS},`, `${dir}/${first + i}.${SEGMENT_EXTENSIONS[track]}`);
    }
    send(res, HTTP_OK, MIME_HLS, `${lines.join('\n')}\n`);
  }

  function handle(req, res) {
    if (req.method !== 'GET') {
      return false;
    }
    const { pathname } = new URL(req.url, ROUTE_BASE_URL);
    if (pathname === PATH_LIVE_TS_MASTER) {
      send(res, HTTP_OK, MIME_HLS, renderMaster());
      return true;
    }
    for (const track of TRACKS) {
      if (pathname === PLAYLIST_PATHS[track]) {
        servePlaylist(res, track);
        return true;
      }
    }
    const match = SEGMENT_PATH.exec(pathname);
    if (match) {
      const track = SEGMENT_DIRS[match[1]];
      const index = Number(match[2]);
      if (match[3] !== SEGMENT_EXTENSIONS[track] || index > stats[track].highestExposed) {
        send(res, HTTP_NOT_FOUND, 'text/plain', 'not found');
      } else {
        stats[track].segmentsServed.add(index);
        send(res, HTTP_OK, track === TRACK_VIDEO ? MIME_TS : MIME_AAC, Buffer.from(pools[track][index]));
      }
      return true;
    }
    return false;
  }

  return { handle, stats, reset };
}
