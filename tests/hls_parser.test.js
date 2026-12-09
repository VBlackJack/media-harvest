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
import { estimateHlsBytes, parseHlsAttributes, parseHlsPlaylist, selectBestVariant } from '../src/shared/hls_parser.js';

test('parseHlsPlaylist parses master playlist variants sorted by resolution and bandwidth', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",LANGUAGE="en",URI="/audio/main.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=832000,RESOLUTION=640x360,AUDIO="audio"',
    '/360p/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2176000,RESOLUTION=1280x720,AUDIO="audio"',
    '/720p/index.m3u8'
  ].join('\n');

  const parsed = parseHlsPlaylist(master, 'https://video.twimg.com/ext_tw_video/1/pl/master.m3u8');
  assert.equal(parsed.isMaster, true);
  assert.equal(parsed.encrypted, false);
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].resolution, '1280x720');
  assert.equal(parsed.variants[0].url, 'https://video.twimg.com/720p/index.m3u8');
  assert.equal(parsed.audioTracks.length, 1);
  assert.equal(parsed.audioTracks[0].url, 'https://video.twimg.com/audio/main.m3u8');
  assert.equal(selectBestVariant(parsed.variants).resolution, '1280x720');
});

test('parseHlsPlaylist detects fMP4 init segment and outputs mp4 extension', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:3.0,',
    'seg1.m4s',
    '#EXTINF:2.5,',
    'seg2.m4s',
    '#EXT-X-ENDLIST'
  ].join('\n');

  const parsed = parseHlsPlaylist(media, 'https://cdn.example.com/hls/720p/index.m3u8');
  assert.equal(parsed.isMaster, false);
  assert.equal(parsed.initSegmentUrl, 'https://cdn.example.com/hls/720p/init.mp4');
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.totalDurationSec, 6);
  assert.equal(estimateHlsBytes(2000000, parsed.totalDurationSec), 1500000);
  assert.equal(parsed.outputExtension, 'mp4');
});

test('parseHlsPlaylist flags encrypted streams explicitly', () => {
  const encrypted = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key"',
    '#EXTINF:4.0,',
    'seg1.ts'
  ].join('\n');

  const parsed = parseHlsPlaylist(encrypted, 'https://example.com/stream.m3u8');
  assert.equal(parsed.encrypted, true);
  assert.equal(parsed.encryptionMethod, 'AES-128');
});

test('parseHlsPlaylist handles METHOD=NONE, EXT-X-SESSION-KEY, and boundary helpers', () => {
  const clear = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:2.0,',
    'seg1.ts'
  ].join('\n');
  const clearParsed = parseHlsPlaylist(clear, 'https://example.com/clear.m3u8');
  assert.equal(clearParsed.encrypted, false);
  assert.equal(clearParsed.outputExtension, 'ts');

  const sessionEncrypted = [
    '#EXTM3U',
    '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
    '720p.m3u8'
  ].join('\n');
  const sessionParsed = parseHlsPlaylist(sessionEncrypted, 'https://example.com/master.m3u8');
  assert.equal(sessionParsed.encrypted, true);
  assert.equal(sessionParsed.encryptionMethod, 'SAMPLE-AES');

  assert.equal(estimateHlsBytes(0, 10), 0);
  assert.equal(estimateHlsBytes(1000000, -5), 0);
  assert.equal(selectBestVariant([]), null);
});

test('parseHlsPlaylist parses EXT-X-BYTERANGE and EXT-X-MAP BYTERANGE per target URL', () => {
  const byterangePlaylist = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="media.mp4",BYTERANGE="800@0"',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:1000@800',
    'media.mp4',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:1200',
    'media.mp4',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:500@200',
    'other.mp4',
    '#EXTINF:4.0,',
    '#EXT-X-BYTERANGE:600',
    'media.mp4',
    '#EXT-X-ENDLIST'
  ].join('\n');

  const parsed = parseHlsPlaylist(byterangePlaylist, 'https://cdn.example.com/hls/playlist.m3u8');
  assert.equal(parsed.format, 'hls');
  assert.deepEqual(parsed.initSegmentByteRange, { offset: 0, length: 800 });
  assert.equal(parsed.segments.length, 4);
  assert.deepEqual(parsed.segments[0].byteRange, { offset: 800, length: 1000 });
  assert.deepEqual(parsed.segments[1].byteRange, { offset: 1800, length: 1200 });
  assert.deepEqual(parsed.segments[2].byteRange, { offset: 200, length: 500 });
  assert.deepEqual(parsed.segments[3].byteRange, { offset: 3000, length: 600 });
});

test('parseHlsPlaylist parses SUBTITLES tracks and detects live/event playlists accurately', () => {
  const masterWithSubs = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="aud_en.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="French",LANGUAGE="fr",DEFAULT=YES,URI="subs/fr.m3u8"',
    '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,AUDIO="aud",SUBTITLES="subs"',
    '720p.m3u8'
  ].join('\n');

  const parsedMaster = parseHlsPlaylist(masterWithSubs, 'https://cdn.example.com/hls/master.m3u8');
  assert.equal(parsedMaster.isDynamic, false);
  assert.equal(parsedMaster.subtitles.length, 2);
  assert.deepEqual(parsedMaster.subtitles[0], {
    groupId: 'subs',
    name: 'French',
    language: 'fr',
    url: 'https://cdn.example.com/hls/subs/fr.m3u8',
    isDefault: true
  });
  assert.equal(parsedMaster.subtitles[1].url, 'https://cdn.example.com/hls/subs/en.m3u8');
  assert.equal(parsedMaster.subtitles[1].isDefault, false);

  const eventLive = parseHlsPlaylist(
    '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg1.ts',
    'https://cdn.example.com/hls/event.m3u8'
  );
  assert.equal(eventLive.isDynamic, true);

  const slidingWindowLive = parseHlsPlaylist(
    '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:4.0,\nseg100.ts',
    'https://cdn.example.com/hls/live.m3u8'
  );
  assert.equal(slidingWindowLive.isDynamic, true);

  const vodEnded = parseHlsPlaylist(
    '#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4.0,\nseg1.ts',
    'https://cdn.example.com/hls/vod.m3u8'
  );
  assert.equal(vodEnded.isDynamic, false);

  const discontVod = parseHlsPlaylist(
    [
      '#EXTM3U',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:4.0,',
      'pre.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:6.0,',
      'ad.ts',
      '#EXT-X-ENDLIST'
    ].join('\n'),
    'https://cdn.example.com/hls/discont.m3u8'
  );
  assert.equal(discontVod.segments.length, 2);
  assert.equal(discontVod.segments[0].discontinuity, false);
  assert.equal(discontVod.segments[1].discontinuity, true);
  assert.equal(discontVod.discontinuityCount, 1);
});

test('parseHlsPlaylist tracks per-segment EXT-X-MAP changes and LL-HLS EXT-X-PART segments', () => {
  const mapSwitch = parseHlsPlaylist(
    [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init_a.mp4"',
      '#EXTINF:4.0,',
      'seg_a.m4s',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-MAP:URI="init_b.mp4"',
      '#EXTINF:4.0,',
      'seg_b.m4s',
      '#EXT-X-ENDLIST'
    ].join('\n'),
    'https://cdn.example.com/hls/switch.m3u8'
  );
  assert.equal(mapSwitch.initSegmentUrl, 'https://cdn.example.com/hls/init_a.mp4');
  assert.equal(mapSwitch.segments[0].initSegmentUrl, 'https://cdn.example.com/hls/init_a.mp4');
  assert.equal(mapSwitch.segments[1].initSegmentUrl, 'https://cdn.example.com/hls/init_b.mp4');

  const llHls = parseHlsPlaylist(
    [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-PART:DURATION=0.5,URI="part1.m4s"',
      '#EXT-X-PART:DURATION=0.5,URI="part2.m4s"'
    ].join('\n'),
    'https://cdn.example.com/hls/ll.m3u8'
  );
  assert.equal(llHls.isLowLatency, true);
  assert.equal(llHls.segments.length, 2);
  assert.equal(llHls.segments[0].url, 'https://cdn.example.com/hls/part1.m4s');
  assert.equal(llHls.segments[1].isPartial, true);
});

const DSN_TEST_BASE_URL = 'https://cdn.example.com/hls/dsn.m3u8';

function parseDsnPlaylist(lines) {
  return parseHlsPlaylist(['#EXTM3U', ...lines].join('\n'), DSN_TEST_BASE_URL);
}

test('parseHlsPlaylist reads EXT-X-DISCONTINUITY-SEQUENCE and numbers each segment after the tags before it', () => {
  const playlist = parseDsnPlaylist([
    '#EXT-X-MEDIA-SEQUENCE:40',
    '#EXT-X-DISCONTINUITY-SEQUENCE:7',
    '#EXTINF:4.0,',
    'a.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:4.0,',
    'b.ts',
    '#EXTINF:4.0,',
    'c.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:4.0,',
    'd.ts'
  ]);
  assert.equal(playlist.hasDiscontinuitySequence, true);
  assert.equal(playlist.discontinuitySequence, 7);
  assert.deepEqual(playlist.segments.map((seg) => seg.discontinuitySequence), [7, 8, 8, 9]);
  assert.deepEqual(playlist.segments.map((seg) => seg.discontinuity), [false, true, false, true]);
  assert.equal(playlist.discontinuityCount, 2);
});

test('parseHlsPlaylist gives no per-segment discontinuity sequence when the playlist has no such tag', () => {
  const playlist = parseDsnPlaylist([
    '#EXTINF:4.0,',
    'a.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:4.0,',
    'b.ts'
  ]);
  assert.equal(playlist.hasDiscontinuitySequence, false);
  assert.equal(playlist.discontinuitySequence, 0);
  assert.deepEqual(playlist.segments.map((seg) => seg.discontinuitySequence), [null, null]);
  assert.equal(playlist.segments[1].discontinuity, true);
  assert.equal(playlist.discontinuityCount, 1);
});

test('parseHlsPlaylist ignores an invalid or negative EXT-X-DISCONTINUITY-SEQUENCE value', () => {
  for (const value of ['-3', 'abc', '']) {
    const playlist = parseDsnPlaylist([
      `#EXT-X-DISCONTINUITY-SEQUENCE:${value}`,
      '#EXTINF:4.0,',
      'a.ts'
    ]);
    assert.equal(playlist.hasDiscontinuitySequence, false, value);
    assert.equal(playlist.discontinuitySequence, 0, value);
    assert.equal(playlist.segments[0].discontinuitySequence, null, value);
  }
});

test('parseHlsPlaylist does not take EXT-X-DISCONTINUITY-SEQUENCE for a discontinuity tag', () => {
  const playlist = parseDsnPlaylist([
    '#EXT-X-DISCONTINUITY-SEQUENCE:3',
    '#EXTINF:4.0,',
    'a.ts'
  ]);
  assert.equal(playlist.discontinuityCount, 0);
  assert.equal(playlist.segments[0].discontinuity, false);
  assert.equal(playlist.segments[0].discontinuitySequence, 3);
});

test('parseHlsPlaylist numbers LL-HLS parts, and the parent segment after a tagged part', () => {
  const partsOnly = parseDsnPlaylist([
    '#EXT-X-DISCONTINUITY-SEQUENCE:2',
    '#EXT-X-PART:DURATION=1.0,URI="p1.m4s"',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-PART:DURATION=1.0,URI="p2.m4s"'
  ]);
  assert.equal(partsOnly.isLowLatency, true);
  assert.deepEqual(partsOnly.segments.map((seg) => seg.discontinuitySequence), [2, 3]);

  const withParent = parseDsnPlaylist([
    '#EXT-X-DISCONTINUITY-SEQUENCE:2',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-PART:DURATION=1.0,URI="p1.m4s"',
    '#EXT-X-PART:DURATION=1.0,URI="p2.m4s"',
    '#EXTINF:2.0,',
    'full.m4s'
  ]);
  assert.equal(withParent.isLowLatency, false);
  // The parts carry the tag on their own flag, so the parent segment is still flagged
  assert.equal(withParent.segments[0].discontinuity, true);
  assert.equal(withParent.segments[0].discontinuitySequence, 3);
});

const HLS_PERF_BOUND_MS = 1000;
const HLS_PERF_INPUT_LENGTH = 200000;

test('parseHlsAttributes parses representative attribute lists', () => {
  assert.deepEqual(
    parseHlsAttributes('BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"'),
    { BANDWIDTH: '800000', RESOLUTION: '640x360', CODECS: 'avc1.4d401e,mp4a.40.2' }
  );
  assert.deepEqual(
    parseHlsAttributes('METHOD=AES-128,URI="https://k.example.com/key?a=1&b=2,c",IV=0x00112233445566778899AABBCCDDEEFF'),
    {
      METHOD: 'AES-128',
      URI: 'https://k.example.com/key?a=1&b=2,c',
      IV: '0x00112233445566778899AABBCCDDEEFF'
    }
  );
  assert.deepEqual(parseHlsAttributes('NAME="",LANGUAGE="en"'), { NAME: '', LANGUAGE: 'en' });
  assert.deepEqual(parseHlsAttributes('NAME="Main audio",DEFAULT=YES'), { NAME: 'Main audio', DEFAULT: 'YES' });
  assert.deepEqual(parseHlsAttributes('A=1, B=2'), { A: '1', B: '2' });
  assert.deepEqual(parseHlsAttributes('A=1,\tB=2'), { A: '1', B: '2' });
  assert.deepEqual(parseHlsAttributes('A=x=y,B=2'), { A: 'x=y', B: '2' });
  assert.deepEqual(parseHlsAttributes('FRAME-RATE=29.970,AVERAGE-BANDWIDTH=700000'), {
    'FRAME-RATE': '29.970',
    'AVERAGE-BANDWIDTH': '700000'
  });
  assert.deepEqual(parseHlsAttributes(''), {});
});

test('parseHlsAttributes stays linear on hostile input', () => {
  const noEquals = 'A'.repeat(HLS_PERF_INPUT_LENGTH);
  const unterminated = `URI="${'A'.repeat(HLS_PERF_INPUT_LENGTH)}`;
  for (const input of [noEquals, unterminated]) {
    const startedAt = Date.now();
    parseHlsAttributes(input);
    assert.ok(Date.now() - startedAt < HLS_PERF_BOUND_MS);
  }
});

test('parseHlsPlaylist keeps a discontinuity on the parent segment after LL-HLS parts', () => {
  const playlist = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MEDIA-SEQUENCE:10',
    '#EXTINF:4,',
    's10.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-PART:DURATION=1,URI="s11.p0.ts"',
    '#EXT-X-PART:DURATION=1,URI="s11.p1.ts"',
    '#EXTINF:2,',
    's11.ts'
  ].join('\n');
  const result = parseHlsPlaylist(playlist, 'https://example.com/a.m3u8');
  assert.deepEqual(result.segments.map((segment) => segment.discontinuity), [false, true]);
  assert.equal(result.discontinuityCount, 1);
});

test('parseHlsPlaylist treats a negative EXTINF duration as zero', () => {
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:-5,\na.ts\n#EXTINF:2,\nb.ts\n';
  const result = parseHlsPlaylist(playlist, 'https://example.com/a.m3u8');
  assert.deepEqual(result.segments.map((segment) => segment.duration), [0, 2]);
});
