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
import { LIMITS } from '../src/config/constants.js';
import {
  decodeXmlEntities,
  expandDashTemplate,
  parseDashManifest,
  parseIsoDurationSec,
  parseIsoDurationSecExact,
  parseXmlTree
} from '../src/shared/dash_parser.js';

test('parseIsoDurationSec and decodeXmlEntities handle standard DASH values', () => {
  assert.equal(parseIsoDurationSec('PT1H2M3.5S'), 3724);
  assert.equal(parseIsoDurationSec('P0Y0M0DT0H1M30S'), 90);
  assert.equal(parseIsoDurationSec('PT12.4S'), 12);
  assert.equal(parseIsoDurationSec(''), 0);
  assert.equal(decodeXmlEntities('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e'), 'a&b<c>"d"\'e');
});

test('expandDashTemplate expands RepresentationID, Bandwidth, Number with padding, and Time', () => {
  const expanded = expandDashTemplate('seg/$RepresentationID$/$Bandwidth$/chunk-$Number%04d$-$Time$.m4s', {
    repId: 'v720',
    bandwidth: 1500000,
    number: 7,
    time: 4000
  });
  assert.equal(expanded, 'seg/v720/1500000/chunk-0007-4000.m4s');
});

test('parseDashManifest parses SegmentTemplate + SegmentTimeline static VOD and prefers MP4', () => {
  const mpd = `<?xml version="1.0" encoding="utf-8"?>
  <MPD type="static" mediaPresentationDuration="PT6S">
    <BaseURL>https://cdn.example.com/dash/</BaseURL>
    <Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%03d$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="2000" r="2"/>
          </SegmentTimeline>
        </SegmentTemplate>
        <Representation id="360p" bandwidth="800000" width="640" height="360"/>
        <Representation id="720p" bandwidth="2400000" width="1280" height="720"/>
      </AdaptationSet>
      <AdaptationSet contentType="video" mimeType="video/webm">
        <Representation id="vp9" bandwidth="3000000" width="1920" height="1080">
          <BaseURL>vp9.webm</BaseURL>
        </Representation>
      </AdaptationSet>
      <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
        <SegmentTemplate timescale="1000" initialization="audio/init.mp4" media="audio/seg-$Number$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="3000" r="1"/>
          </SegmentTimeline>
        </SegmentTemplate>
        <Representation id="a128" bandwidth="128000"/>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const parsed = parseDashManifest(mpd, 'https://cdn.example.com/manifest.mpd');
  assert.equal(parsed.format, 'dash');
  assert.equal(parsed.encrypted, false);
  assert.equal(parsed.isDynamic, false);
  assert.equal(parsed.totalDurationSec, 6);
  assert.equal(parsed.variants.length, 2);
  assert.equal(parsed.variants[0].id, '720p');
  assert.equal(parsed.variants[0].resolution, '1280x720');
  assert.equal(parsed.variants[0].initSegmentUrl, 'https://cdn.example.com/dash/720p/init.mp4');
  assert.equal(parsed.variants[0].segments.length, 3);
  assert.equal(parsed.variants[0].segments[0].url, 'https://cdn.example.com/dash/720p/seg-001.m4s');
  assert.equal(parsed.variants[0].segments[2].url, 'https://cdn.example.com/dash/720p/seg-003.m4s');
  assert.equal(parsed.audioTracks.length, 1);
  assert.equal(parsed.audioTracks[0].initSegmentUrl, 'https://cdn.example.com/dash/audio/init.mp4');
  assert.equal(parsed.audioTracks[0].segments.length, 2);
});

test('parseDashManifest supports SegmentList, progressive BaseURL, ContentProtection, and dynamic rejection', () => {
  const segmentListMpd = `
  <MPD type="static" mediaPresentationDuration="PT4S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="854" height="480">
          <SegmentList timescale="1" duration="2">
            <Initialization sourceURL="init.mp4"/>
            <SegmentURL media="part1.m4s"/>
            <SegmentURL media="part2.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  const listParsed = parseDashManifest(segmentListMpd, 'https://cdn.example.com/vod/stream.mpd');
  assert.equal(listParsed.variants.length, 1);
  assert.equal(listParsed.variants[0].initSegmentUrl, 'https://cdn.example.com/vod/init.mp4');
  assert.deepEqual(
    listParsed.variants[0].segments.map((s) => s.url),
    ['https://cdn.example.com/vod/part1.m4s', 'https://cdn.example.com/vod/part2.m4s']
  );

  const drmMpd = `
  <MPD type="dynamic">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>
        <Representation id="v1" bandwidth="1000000">
          <BaseURL>enc.mp4</BaseURL>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;
  const drmParsed = parseDashManifest(drmMpd, 'https://cdn.example.com/drm.mpd');
  assert.equal(drmParsed.encrypted, true);
  assert.equal(drmParsed.encryptionMethod, 'cenc');
  assert.equal(drmParsed.isDynamic, true);

  assert.throws(() => parseDashManifest('<html><body>not mpd</body></html>', 'https://example.com/x.mpd'), /INVALID_DASH_MANIFEST/);
});

test('parseDashManifest supports duration-based SegmentTemplate, r=-1 repeat, and blocks non-HTTP schemes', () => {
  const durationMpd = `
  <MPD type="static" mediaPresentationDuration="PT6S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <SegmentTemplate timescale="1" duration="2" startNumber="bad" initialization="data:text/plain,evil" media="chunk-$Number$.m4s"/>
        <Representation id="v1" bandwidth="1000000" width="640" height="360"/>
      </AdaptationSet>
    </Period>
  </MPD>`;
  const durParsed = parseDashManifest(durationMpd, 'https://cdn.example.com/vod/dur.mpd');
  assert.equal(durParsed.variants[0].initSegmentUrl, null);
  assert.deepEqual(
    durParsed.variants[0].segments.map((s) => s.url),
    [
      'https://cdn.example.com/vod/chunk-1.m4s',
      'https://cdn.example.com/vod/chunk-2.m4s',
      'https://cdn.example.com/vod/chunk-3.m4s'
    ]
  );

  const openRepeatMpd = `
  <MPD type="static" mediaPresentationDuration="PT6S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <SegmentTemplate timescale="1000" media="seg-$Number$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="2000" r="-1"/>
          </SegmentTimeline>
        </SegmentTemplate>
        <Representation id="v1" bandwidth="900000"/>
      </AdaptationSet>
    </Period>
  </MPD>`;
  const repeatParsed = parseDashManifest(openRepeatMpd, 'https://cdn.example.com/vod/rep.mpd');
  assert.equal(repeatParsed.variants[0].segments.length, 3);
});

test('parseDashManifest concatenates multi-Period segments and supports SegmentBase representations', () => {
  const multiPeriodXml = `
    <MPD type="static">
      <Period duration="PT10S">
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v1" width="1280" height="720" bandwidth="2000000">
            <SegmentList>
              <SegmentURL media="p1_seg1.m4s" />
            </SegmentList>
          </Representation>
        </AdaptationSet>
      </Period>
      <Period duration="PT15S">
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v1_p2" width="1280" height="720" bandwidth="2000000">
            <SegmentList>
              <SegmentURL media="p2_seg1.m4s" />
            </SegmentList>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>
  `;
  const multi = parseDashManifest(multiPeriodXml, 'https://cdn.example.com/dash/multi.mpd');
  assert.equal(multi.variants.length, 1);
  assert.equal(multi.variants[0].segments.length, 2);
  assert.equal(multi.totalDurationSec, 25);

  const segBaseXml = `
    <MPD type="static" mediaPresentationDuration="PT30S">
      <Period>
        <AdaptationSet mimeType="video/mp4">
          <BaseURL>https://cdn.example.com/dash/video_ondemand.mp4</BaseURL>
          <Representation id="sb1" width="1920" height="1080" bandwidth="4500000">
            <SegmentBase indexRange="800-1600">
              <Initialization range="0-799" />
            </SegmentBase>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>
  `;
  const segBase = parseDashManifest(segBaseXml, 'https://cdn.example.com/dash/sb.mpd');
  assert.equal(segBase.variants.length, 1);
  assert.equal(segBase.variants[0].isProgressive, true);
  assert.equal(segBase.variants[0].segments[0].url, 'https://cdn.example.com/dash/video_ondemand.mp4');
});

const buildTemplateMpd = (periodAttrs, template) => `
  <MPD type="static" mediaPresentationDuration="PT1H">
    <Period ${periodAttrs}>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" width="640" height="360" bandwidth="1000000">
          ${template}
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>
`;

test('expandDashTemplate clamps an oversized zero-pad width', () => {
  const expanded = expandDashTemplate('s-$Number%0999999999d$.m4s', {
    repId: 'v', bandwidth: 1, number: 7, time: 0
  });
  assert.equal(expanded, `s-${'0'.repeat(LIMITS.DASH_TEMPLATE_MAX_PAD_WIDTH - 1)}7.m4s`);
});

test('parseIsoDurationSecExact keeps fractional seconds while parseIsoDurationSec still rounds', () => {
  assert.equal(parseIsoDurationSecExact('PT6.4S'), 6.4);
  assert.equal(parseIsoDurationSecExact('PT1H2M3.5S'), 3723.5);
  assert.equal(parseIsoDurationSec('PT6.4S'), 6);
  assert.equal(parseIsoDurationSecExact(''), 0);
});

test('duration-based SegmentTemplate counts segments from the exact period duration', () => {
  const tpl = '<SegmentTemplate timescale="1000" duration="2000" startNumber="1" media="s-$Number$.m4s" />';
  const frac = parseDashManifest(buildTemplateMpd('duration="PT6.4S"', tpl), 'https://cdn.example.com/a/m.mpd');
  assert.equal(frac.variants[0].segments.length, 4);
  const exact = parseDashManifest(buildTemplateMpd('duration="PT6S"', tpl), 'https://cdn.example.com/a/m.mpd');
  assert.equal(exact.variants[0].segments.length, 3);
  assert.equal(frac.totalDurationSec, 3600);
});

test('SegmentTimeline keeps exact $Time$ values above Number.MAX_SAFE_INTEGER', () => {
  const tpl = '<SegmentTemplate timescale="10000000" media="s-$Time$.m4s">' +
    '<SegmentTimeline><S t="17000000000000001" d="20000000" r="2" /></SegmentTimeline>' +
    '</SegmentTemplate>';
  const mpd = parseDashManifest(buildTemplateMpd('', tpl), 'https://cdn.example.com/a/m.mpd');
  assert.deepEqual(
    mpd.variants[0].segments.map((seg) => seg.url),
    [
      'https://cdn.example.com/a/s-17000000000000001.m4s',
      'https://cdn.example.com/a/s-17000000020000001.m4s',
      'https://cdn.example.com/a/s-17000000040000001.m4s'
    ]
  );
  assert.equal(mpd.variants[0].segments[0].duration, 2);
});

const LIVE_AST = '2026-01-01T00:00:00Z';
const LIVE_AST_MS = Date.parse(LIVE_AST);
const LIVE_BASE_URL = 'https://cdn.example.com/live/stream.mpd';
const DEFAULT_LIVE_TEMPLATE = 'timescale="1" duration="2" media="v-$Number$.m4s" initialization="init.mp4"';

function liveMpd({
  mpdAttrs = `availabilityStartTime="${LIVE_AST}"`,
  periodAttrs = '',
  template = DEFAULT_LIVE_TEMPLATE,
  audioTemplate = '',
  body = ''
} = {}) {
  const audio = audioTemplate
    ? `<AdaptationSet mimeType="audio/mp4"><Representation id="a1" bandwidth="128000"><SegmentTemplate ${audioTemplate}/></Representation></AdaptationSet>`
    : '';
  const period = body || `<Period ${periodAttrs}>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="1280" height="720">
          <SegmentTemplate ${template}/>
        </Representation>
      </AdaptationSet>
      ${audio}
    </Period>`;
  return `<MPD type="dynamic" ${mpdAttrs}>${period}</MPD>`;
}

function liveNumbers(parsed) {
  return parsed.variants[0].segments.map((seg) => Number(/v-(\d+)\.m4s$/.exec(seg.url)[1]));
}

function range(first, last) {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

test('live $Number$ template exposes the window up to the live edge and sets targetDurationSec', () => {
  const nowMs = LIVE_AST_MS + 100000;
  const parsed = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs });
  assert.equal(parsed.isDynamic, true);
  // elapsed 100 s, d 2 s: newest k = 46 (end 94 <= 100 - 3 * 2), anchor 70 s -> oldest k = 35.
  assert.deepEqual(liveNumbers(parsed), range(36, 47));
  assert.equal(parsed.variants[0].segments[0].duration, 2);
  assert.equal(parsed.variants[0].targetDurationSec, 2);
  assert.equal(parsed.variants[0].initSegmentUrl, 'https://cdn.example.com/live/init.mp4');
  const pinned = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs, liveStartMs: nowMs });
  assert.deepEqual(liveNumbers(pinned), range(36, 47));
});

test('live template honours startNumber', () => {
  const template = `${DEFAULT_LIVE_TEMPLATE} startNumber="100"`;
  const parsed = parseDashManifest(liveMpd({ template }), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 100000 });
  assert.deepEqual(liveNumbers(parsed), range(135, 146));
});

test('live $Time$ template adds presentationTimeOffset and keeps BigInt precision above 2^53', () => {
  const nowMs = LIVE_AST_MS + 100000;
  const template = 'timescale="1000" duration="2000" presentationTimeOffset="5000" media="t-$Time$.m4s"';
  const parsed = parseDashManifest(liveMpd({ template }), LIVE_BASE_URL, { nowMs });
  assert.equal(parsed.variants[0].segments.length, 12);
  assert.equal(parsed.variants[0].segments[0].url, 'https://cdn.example.com/live/t-75000.m4s');

  const bigOffset = '9007199254740993';
  const bigTemplate = `timescale="1000" duration="2000" presentationTimeOffset="${bigOffset}" media="t-$Time$.m4s"`;
  const big = parseDashManifest(liveMpd({ template: bigTemplate }), LIVE_BASE_URL, { nowMs });
  assert.equal(
    big.variants[0].segments[0].url,
    `https://cdn.example.com/live/t-${BigInt(bigOffset) + (35n * 2000n)}.m4s`
  );
});

test('static $Time$ template with @duration includes presentationTimeOffset', () => {
  const mpd = `
  <MPD type="static" mediaPresentationDuration="PT6S">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000">
          <SegmentTemplate timescale="1" duration="2" presentationTimeOffset="100" media="t-$Time$.m4s"/>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;
  const parsed = parseDashManifest(mpd, LIVE_BASE_URL);
  assert.deepEqual(
    parsed.variants[0].segments.map((seg) => seg.url.split('/').pop()),
    ['t-100.m4s', 't-102.m4s', 't-104.m4s']
  );
});

test('live Period@start shifts the live edge', () => {
  const parsed = parseDashManifest(
    liveMpd({ periodAttrs: 'start="PT10S"' }),
    LIVE_BASE_URL,
    { nowMs: LIVE_AST_MS + 100000 }
  );
  // Period time: elapsed 90 s -> newest k = 41; anchor 60 s -> oldest k = 30.
  assert.deepEqual(liveNumbers(parsed), range(31, 42));
});

test('live segment becomes available exactly at its end (plus the edge margin)', () => {
  const before = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 99999 });
  const exact = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 100000 });
  assert.equal(liveNumbers(before).at(-1), 46);
  assert.equal(liveNumbers(exact).at(-1), 47);
});

test('live timeShiftBufferDepth caps the start of the window', () => {
  const mpdAttrs = `availabilityStartTime="${LIVE_AST}" timeShiftBufferDepth="PT20S"`;
  const parsed = parseDashManifest(liveMpd({ mpdAttrs }), LIVE_BASE_URL, {
    nowMs: LIVE_AST_MS + 100000,
    liveStartMs: LIVE_AST_MS + 30000
  });
  // Segment k = 39 ends at 80 s, so it leaves the 20 s buffer exactly at 100 s.
  assert.deepEqual(liveNumbers(parsed), range(41, 47));
});

test('a fixed liveStartMs makes the window grow across re-parses', () => {
  const liveStartMs = LIVE_AST_MS + 100000;
  const first = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs: liveStartMs, liveStartMs });
  const later = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 120000, liveStartMs });
  assert.deepEqual(liveNumbers(first), range(36, 47));
  assert.deepEqual(liveNumbers(later), range(36, 57));
});

test('live default anchor is nowMs minus the live window', () => {
  const nowMs = LIVE_AST_MS + 100000;
  const implicit = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs });
  const explicit = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs, liveStartMs: nowMs });
  assert.deepEqual(implicit.variants[0].segments, explicit.variants[0].segments);
  assert.equal(LIMITS.DASH_LIVE_WINDOW_SEC, 30);
  assert.equal(LIMITS.DASH_LIVE_EDGE_SEGMENTS, 3);
});

test('live manifest before availabilityStartTime yields no variants', () => {
  const parsed = parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs: LIVE_AST_MS - 10000 });
  assert.equal(parsed.variants.length, 0);
});

test('live expansion keeps the newest MAX_TIMELINE_SEGMENTS', () => {
  const template = 'timescale="1" duration="1" media="v-$Number$.m4s"';
  const parsed = parseDashManifest(liveMpd({ template }), LIVE_BASE_URL, {
    nowMs: LIVE_AST_MS + (20000 * 1000),
    liveStartMs: LIVE_AST_MS
  });
  const numbers = liveNumbers(parsed);
  assert.equal(numbers.length, 10000);
  assert.equal(numbers.at(-1), 19997);
  assert.equal(numbers[0], 9998);
});

test('live audio AdaptationSet with a different duration covers the same time span', () => {
  const audioTemplate = 'timescale="48000" duration="92160" media="a-$Number$.m4s"';
  const parsed = parseDashManifest(liveMpd({ audioTemplate }), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 100000 });
  const audio = parsed.audioTracks[0];
  assert.equal(audio.segments.length, 13);
  assert.ok(Math.abs(audio.segments[0].duration - 1.92) < 1e-9);
  // Audio covers [69.12, 94.08); video covers [70, 94).
  assert.ok(audio.segments[0].url.endsWith('/a-37.m4s'));
  const audioStart = 36 * 1.92;
  const audioEnd = audioStart + (audio.segments.length * 1.92);
  assert.ok(audioStart <= 70);
  assert.ok(audioEnd >= 94);
});

test('live two-period manifest merges periods and leaves the last period open', () => {
  const body = `
    <Period id="p1" start="PT0S" duration="PT60S">
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="1280" height="720">
          <SegmentTemplate ${DEFAULT_LIVE_TEMPLATE}/>
        </Representation>
      </AdaptationSet>
    </Period>
    <Period id="p2">
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000" width="1280" height="720">
          <SegmentTemplate ${DEFAULT_LIVE_TEMPLATE}/>
        </Representation>
      </AdaptationSet>
    </Period>`;
  const parsed = parseDashManifest(liveMpd({ body }), LIVE_BASE_URL, {
    nowMs: LIVE_AST_MS + 100000,
    liveStartMs: LIVE_AST_MS + 40000
  });
  const numbers = liveNumbers(parsed);
  // Period 1 (ends at 60 s): k 5..29 = 25 segments. Period 2 (starts at 60 s, open): k 0..16 = 17 segments.
  assert.equal(numbers.length, 42);
  assert.deepEqual(numbers.slice(0, 25), range(6, 30));
  assert.deepEqual(numbers.slice(25), range(1, 17));
});

test('live availabilityStartTime without a timezone is read as UTC', () => {
  const mpdAttrs = 'availabilityStartTime="2026-01-01T00:00:00"';
  const parsed = parseDashManifest(liveMpd({ mpdAttrs }), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 100000 });
  assert.deepEqual(liveNumbers(parsed), range(36, 47));
});

test('live manifest without a valid availabilityStartTime yields no variants', () => {
  const missing = parseDashManifest(liveMpd({ mpdAttrs: '' }), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 100000 });
  const invalid = parseDashManifest(
    liveMpd({ mpdAttrs: 'availabilityStartTime="not-a-date"' }),
    LIVE_BASE_URL,
    { nowMs: LIVE_AST_MS + 100000 }
  );
  assert.equal(missing.variants.length, 0);
  assert.equal(invalid.variants.length, 0);
});

test('dynamic manifests without nowMs behave as before', () => {
  assert.equal(parseDashManifest(liveMpd(), LIVE_BASE_URL).variants.length, 0);
  assert.equal(parseDashManifest(liveMpd(), LIVE_BASE_URL, { nowMs: null }).variants.length, 0);

  const timelineMpd = `
  <MPD type="dynamic" availabilityStartTime="${LIVE_AST}">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000">
          <SegmentTemplate timescale="1" duration="2" media="v-$Number$.m4s">
            <SegmentTimeline><S t="0" d="2" r="2"/></SegmentTimeline>
          </SegmentTemplate>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;
  const listMpd = `
  <MPD type="dynamic" availabilityStartTime="${LIVE_AST}">
    <Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000000">
          <SegmentList timescale="1" duration="2">
            <SegmentURL media="p1.m4s"/><SegmentURL media="p2.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;
  for (const mpd of [timelineMpd, listMpd]) {
    const plain = parseDashManifest(mpd, LIVE_BASE_URL);
    const withClock = parseDashManifest(mpd, LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 100000 });
    assert.ok(plain.variants[0].segments.length > 0);
    assert.deepEqual(withClock, plain);
  }
});

test('live manifest with a Period duration clamps to the period end', () => {
  const parsed = parseDashManifest(
    liveMpd({ periodAttrs: 'duration="PT40S"' }),
    LIVE_BASE_URL,
    { nowMs: LIVE_AST_MS + 100000, liveStartMs: LIVE_AST_MS + 40000 }
  );
  // Period ends at 40 s -> newest k = 19; anchor 10 s -> oldest k = 5.
  assert.deepEqual(liveNumbers(parsed), range(6, 20));
});

test('live manifest clamps the last period to mediaPresentationDuration', () => {
  const mpdAttrs = `availabilityStartTime="${LIVE_AST}" mediaPresentationDuration="PT60S"`;
  const parsed = parseDashManifest(liveMpd({ mpdAttrs }), LIVE_BASE_URL, {
    nowMs: LIVE_AST_MS + (3600 * 1000),
    liveStartMs: LIVE_AST_MS + 40000
  });
  // Presentation ends at 60 s -> newest k = 29; anchor 10 s -> oldest k = 5.
  assert.deepEqual(liveNumbers(parsed), range(6, 30));
});

test('live manifest with an unparsable timeShiftBufferDepth treats the buffer as unbounded', () => {
  const mpdAttrs = `availabilityStartTime="${LIVE_AST}" timeShiftBufferDepth="garbage"`;
  const parsed = parseDashManifest(liveMpd({ mpdAttrs }), LIVE_BASE_URL, { nowMs: LIVE_AST_MS + 100000 });
  assert.deepEqual(liveNumbers(parsed), range(36, 47));
});

test('live manifest with an epoch availabilityStartTime and a realistic clock', () => {
  const template = 'timescale="48000" duration="92160" media="v-$Number$.m4s"';
  const mpdAttrs = 'availabilityStartTime="1970-01-01T00:00:00Z"';
  const nowMs = 1.9e12;
  const parsed = parseDashManifest(liveMpd({ mpdAttrs, template }), LIVE_BASE_URL, { nowMs });
  const numbers = liveNumbers(parsed);
  const segSec = 92160 / 48000;
  const expectedNewestNumber = Math.floor((nowMs / 1000 / segSec) - 3 + 1e-9);
  assert.equal(numbers.at(-1), expectedNewestNumber);
  assert.ok(numbers.at(-1) > 9e8);
  assert.ok(numbers.length >= 11 && numbers.length <= 14);
});

const DASH_PERF_BOUND_MS = 1000;
const DASH_PERF_REPEATS = 200000;

test('parseXmlTree stays linear on unterminated constructs', () => {
  const hostileInputs = [
    `<MPD>${'<!--'.repeat(DASH_PERF_REPEATS)}`,
    '<a '.repeat(DASH_PERF_REPEATS),
    `<MPD>${'<![CDATA['.repeat(DASH_PERF_REPEATS)}`,
    `<MPD>${'<?x '.repeat(DASH_PERF_REPEATS)}`,
    `<MPD>${'<!'.repeat(DASH_PERF_REPEATS)}`
  ];
  for (const input of hostileInputs) {
    const startedAt = Date.now();
    parseXmlTree(input);
    assert.ok(Date.now() - startedAt < DASH_PERF_BOUND_MS);
  }
});

test('parseXmlTree reads attributes of one huge tag in linear time', () => {
  const noEquals = `<a ${'A'.repeat(DASH_PERF_REPEATS)}>`;
  const unterminated = `<a href="${'A'.repeat(DASH_PERF_REPEATS)}>`;
  for (const input of [noEquals, unterminated]) {
    const startedAt = Date.now();
    parseXmlTree(input);
    assert.ok(Date.now() - startedAt < DASH_PERF_BOUND_MS);
  }
});

const DASH_PERF_MIME_PERIODS = 3000;

test('parseDashManifest builds chains in linear time over Periods of distinct MIME types', () => {
  for (const type of ['video', 'audio']) {
    const periods = Array.from({ length: DASH_PERF_MIME_PERIODS }, (_, index) => (
      `<Period duration="PT1S"><AdaptationSet mimeType="${type}/x${index}"><Representation/></AdaptationSet></Period>`
    )).join('');
    const xml = `<MPD type="static" mediaPresentationDuration="PT${DASH_PERF_MIME_PERIODS}S">`
      + `<SegmentTemplate media="s" duration="1"/>${periods}</MPD>`;
    const startedAt = Date.now();
    parseDashManifest(xml, 'https://cdn.example.com/dash/mime.mpd');
    assert.ok(Date.now() - startedAt < DASH_PERF_BOUND_MS, type);
  }
});

test('parseXmlTree parses well-formed attributes', () => {
  const tree = parseXmlTree(`<a  x = "1" y='two words' xlink:href="u?a=1&amp;b=2" z="" w='"'  />`);
  assert.deepEqual(tree.attrs, { x: '1', y: 'two words', 'xlink:href': 'u?a=1&b=2', z: '', w: '"' });
});

test('parseDashManifest survives a stray unterminated construct before valid content', () => {
  const body = `<Period duration="PT10S"><AdaptationSet mimeType="video/mp4">
      <Representation id="v" width="1280" height="720" bandwidth="1000000">
        <SegmentList duration="2"><SegmentURL media="s1.m4s"/></SegmentList>
      </Representation></AdaptationSet></Period>`;
  for (const stray of ['<?pi', '<!-- open', '<![CDATA[ open']) {
    const xml = `${stray} x>\n<MPD type="static">${body}</MPD>`;
    const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/stray.mpd');
    assert.equal(parsed.variants.length, 1, stray);
  }
});

test('parseDashManifest ignores comments, CDATA and processing instructions in a valid MPD', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE MPD>
    <!-- leading comment with <Period> inside -->
    <MPD type="static" mediaPresentationDuration="PT10S">
      <?pi target data?>
      <Period>
        <!-- <AdaptationSet mimeType="video/mp4"> -->
        <AdaptationSet mimeType="video/mp4">
          <Representation id="v1" width="1280" height="720" bandwidth="2000000">
            <BaseURL><![CDATA[video.mp4]]></BaseURL>
            <SegmentBase indexRange="0-99"><!-- note --><Initialization range="0-49"/></SegmentBase>
          </Representation>
        </AdaptationSet>
      </Period>
    </MPD>`;
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/m.mpd');
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.variants[0].segments[0].url, 'https://cdn.example.com/dash/video.mp4');

  const tree = parseXmlTree('<a>x<!-- c -->y<![CDATA[z]]><?p q?></a>');
  assert.equal(tree.text, 'xyz');
});

function adPeriodMpd(periods) {
  const body = periods.map(({ duration, init, media }) => `
      <Period duration="${duration}">
        <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401e">
          <Representation id="v" width="1280" height="720" bandwidth="2000000">
            <SegmentList duration="2">
              <Initialization sourceURL="${init}"/>
              <SegmentURL media="${media}"/>
            </SegmentList>
          </Representation>
        </AdaptationSet>
      </Period>`).join('');
  return `<MPD type="static">${body}</MPD>`;
}

test('periods with their own BaseURL and init are all merged, none is dropped', () => {
  const period = (duration, base) => `
    <Period duration="${duration}">
      <BaseURL>${base}/</BaseURL>
      <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401e">
        <Representation id="v" width="1280" height="720" bandwidth="2000000">
          <SegmentTemplate timescale="1" duration="2" media="s$Number$.m4s" initialization="init.mp4"/>
        </Representation>
      </AdaptationSet>
    </Period>`;
  const xml = `<MPD type="static">${period('PT600S', 'p1')}${period('PT400S', 'p2')}</MPD>`;
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/base.mpd');
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.variants[0].segments.length, 500);
  assert.equal(parsed.variants[0].segments[0].url, 'https://cdn.example.com/dash/p1/s1.m4s');
  assert.equal(parsed.variants[0].segments[499].url, 'https://cdn.example.com/dash/p2/s200.m4s');
});

test('single-period output keeps every codec, bitrate and audio track', () => {
  const xml = `<MPD type="static"><Period duration="PT10S">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="a" codecs="avc1.640028" width="1920" height="1080" bandwidth="4000000">
        <SegmentList duration="2"><SegmentURL media="a.m4s"/></SegmentList></Representation>
      <Representation id="h" codecs="hvc1.1.6.L120" width="1920" height="1080" bandwidth="3000000">
        <SegmentList duration="2"><SegmentURL media="h.m4s"/></SegmentList></Representation>
      <Representation id="b" codecs="avc1.640028" width="1920" height="1080" bandwidth="2000000">
        <SegmentList duration="2"><SegmentURL media="b.m4s"/></SegmentList></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Representation id="a1" bandwidth="128000"><SegmentList duration="2"><SegmentURL media="a1.m4s"/></SegmentList></Representation>
      <Representation id="a2" bandwidth="64000"><SegmentList duration="2"><SegmentURL media="a2.m4s"/></SegmentList></Representation>
    </AdaptationSet>
  </Period></MPD>`;
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/s.mpd');
  assert.equal(parsed.variants.length, 3);
  assert.equal(parsed.audioTracks.length, 2);
});

test('periods sharing one init segment are still merged', () => {
  const xml = adPeriodMpd([
    { duration: 'PT10S', init: 'init.mp4', media: 'a1.m4s' },
    { duration: 'PT10S', init: 'init.mp4', media: 'a2.m4s' }
  ]);
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/same.mpd');
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.variants[0].segments.length, 2);
  assert.equal(parsed.variants[0].isProgressive, false);
});

const DASH_TEST_BASE_URL = 'https://cdn.example.com/dash/manifest.mpd';

function singleVideoMpd(inner, { mpdAttrs = 'type="static" mediaPresentationDuration="PT30S"', periodAttrs = '' } = {}) {
  return `<MPD ${mpdAttrs}><Period ${periodAttrs}>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="1000" width="640" height="360">${inner}</Representation>
    </AdaptationSet></Period></MPD>`;
}

test('static multi-period MPD with only Period@start still yields segments (S-05)', () => {
  const period = (start) => `<Period start="${start}">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1" media="${start}-$Number$.m4s"/>
      <Representation id="v1" bandwidth="1000" width="640" height="360"/>
    </AdaptationSet></Period>`;
  const mpd = `<MPD type="static" mediaPresentationDuration="PT20S">${period('PT0S')}${period('PT10S')}</MPD>`;
  const parsed = parseDashManifest(mpd, DASH_TEST_BASE_URL);
  assert.equal(parsed.variants.length, 1);
  const urls = parsed.variants[0].segments.map((s) => s.url.split('/').pop());
  assert.equal(urls.length, 10);
  assert.equal(urls[0], 'PT0S-1.m4s');
  assert.equal(urls[5], 'PT10S-1.m4s');
  assert.equal(parsed.variants[0].segments[0].duration, 2);
});

test('r=-1 on a non-last S repeats up to the next S@t (S-06)', () => {
  const timeline = '<SegmentTemplate timescale="1000" media="s-$Time$.m4s"><SegmentTimeline>'
    + '<S t="0" d="2000" r="-1"/><S t="10000" d="2000"/></SegmentTimeline></SegmentTemplate>';
  const parsed = parseDashManifest(singleVideoMpd(timeline), DASH_TEST_BASE_URL);
  const times = parsed.variants[0].segments.map((s) => s.url.split('/').pop());
  assert.deepEqual(times, ['s-0.m4s', 's-2000.m4s', 's-4000.m4s', 's-6000.m4s', 's-8000.m4s', 's-10000.m4s']);
});

test('r=-1 on the last S still runs to the period end (S-06)', () => {
  const timeline = '<SegmentTemplate timescale="1000" media="s-$Time$.m4s"><SegmentTimeline>'
    + '<S t="0" d="10000"/><S d="10000" r="-1"/></SegmentTimeline></SegmentTemplate>';
  const parsed = parseDashManifest(singleVideoMpd(timeline), DASH_TEST_BASE_URL);
  assert.equal(parsed.variants[0].segments.length, 3);
});

test('SegmentList maps mediaRange and Initialization@range to offset and length (S-07)', () => {
  const list = `<BaseURL>video.mp4</BaseURL><SegmentList timescale="1" duration="2">
    <Initialization range="0-999"/>
    <SegmentURL mediaRange="1000-1999"/>
    <SegmentURL media="extra.mp4" mediaRange="2000-2499"/>
    <SegmentURL media="plain.mp4"/>
  </SegmentList>`;
  const parsed = parseDashManifest(singleVideoMpd(list), DASH_TEST_BASE_URL);
  const variant = parsed.variants[0];
  assert.equal(variant.initSegmentUrl, 'https://cdn.example.com/dash/video.mp4');
  assert.deepEqual(variant.initSegmentByteRange, { offset: 0, length: 1000 });
  assert.deepEqual(variant.segments.map((s) => [s.url, s.byteRange]), [
    ['https://cdn.example.com/dash/video.mp4', { offset: 1000, length: 1000 }],
    ['https://cdn.example.com/dash/extra.mp4', { offset: 2000, length: 500 }],
    ['https://cdn.example.com/dash/plain.mp4', null]
  ]);
});

test('SegmentList Initialization with sourceURL and range keeps both (S-07)', () => {
  const list = '<SegmentList duration="2"><Initialization sourceURL="init.mp4" range="10-19"/>'
    + '<SegmentURL media="a.m4s"/></SegmentList>';
  const parsed = parseDashManifest(singleVideoMpd(list), DASH_TEST_BASE_URL);
  assert.equal(parsed.variants[0].initSegmentUrl, 'https://cdn.example.com/dash/init.mp4');
  assert.deepEqual(parsed.variants[0].initSegmentByteRange, { offset: 10, length: 10 });
});

test('a timeline above the cap is truncated and flagged, a short one carries no flag (S-08)', () => {
  const cap = LIMITS.MAX_DASH_TIMELINE_SEGMENTS;
  const big = `<SegmentTemplate timescale="1" media="s-$Number$.m4s"><SegmentTimeline><S t="0" d="1" r="${cap + 50}"/></SegmentTimeline></SegmentTemplate>`;
  const exact = `<SegmentTemplate timescale="1" media="s-$Number$.m4s"><SegmentTimeline><S t="0" d="1" r="${cap - 1}"/></SegmentTimeline></SegmentTemplate>`;
  const truncated = parseDashManifest(singleVideoMpd(big), DASH_TEST_BASE_URL).variants[0];
  assert.equal(truncated.segments.length, cap);
  assert.equal(truncated.segmentsTruncated, true);
  const complete = parseDashManifest(singleVideoMpd(exact), DASH_TEST_BASE_URL).variants[0];
  assert.equal(complete.segments.length, cap);
  assert.equal('segmentsTruncated' in complete, false);
});

test('a duration-based template above the cap is flagged truncated (S-08)', () => {
  const cap = LIMITS.MAX_DASH_TIMELINE_SEGMENTS;
  const template = '<SegmentTemplate timescale="1" duration="1" media="s-$Number$.m4s"/>';
  const mpd = singleVideoMpd(template, { mpdAttrs: `type="static" mediaPresentationDuration="PT${cap + 10}S"` });
  const variant = parseDashManifest(mpd, DASH_TEST_BASE_URL).variants[0];
  assert.equal(variant.segments.length, cap);
  assert.equal(variant.segmentsTruncated, true);
});

// S-03: period provenance. The merge key is untouched; each merged segment names its Period and the
// variant lists the init segment every contributing Period declared.

function stripPeriodFields(value) {
  if (Array.isArray(value)) {
    return value.map(stripPeriodFields);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      if (key !== 'periodIndex' && key !== 'periodInits') {
        out[key] = stripPeriodFields(inner);
      }
    }
    return out;
  }
  return value;
}

function periodTracks(parsed) {
  return [...parsed.variants, ...parsed.audioTracks];
}

test('single-period output equals its golden snapshot once periodIndex and periodInits are removed', () => {
  const xml = `<MPD type="static"><Period duration="PT4S">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v" codecs="avc1.4d401e" width="1280" height="720" bandwidth="2000000">
        <SegmentList duration="2"><Initialization sourceURL="init.mp4" range="0-99"/>
          <SegmentURL media="a.m4s"/><SegmentURL media="b.m4s"/></SegmentList></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Representation id="a1" bandwidth="128000">
        <SegmentTemplate timescale="1" duration="2" media="a-$Number$.m4s" initialization="ai.mp4"/></Representation>
    </AdaptationSet>
  </Period></MPD>`;
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/g.mpd');
  assert.deepEqual(stripPeriodFields(parsed), {
    format: 'dash',
    isMaster: true,
    isDynamic: false,
    encrypted: false,
    encryptionMethod: 'NONE',
    variants: [{
      id: 'v',
      bandwidth: 2000000,
      width: 1280,
      height: 720,
      resolution: '1280x720',
      mimeType: 'video/mp4',
      audioGroup: 'dash-audio',
      url: 'https://cdn.example.com/dash/g.mpd#dash-video-v',
      initSegmentUrl: 'https://cdn.example.com/dash/init.mp4',
      initSegmentByteRange: { offset: 0, length: 100 },
      segments: [
        { url: 'https://cdn.example.com/dash/a.m4s', duration: 2, byteRange: null },
        { url: 'https://cdn.example.com/dash/b.m4s', duration: 2, byteRange: null }
      ],
      isProgressive: false
    }],
    audioTracks: [{
      groupId: 'dash-audio',
      name: 'en',
      language: 'en',
      mimeType: 'audio/mp4',
      bandwidth: 128000,
      url: 'https://cdn.example.com/dash/g.mpd#dash-audio-a1',
      initSegmentUrl: 'https://cdn.example.com/dash/ai.mp4',
      segments: [
        { url: 'https://cdn.example.com/dash/a-1.m4s', duration: 2, byteRange: null },
        { url: 'https://cdn.example.com/dash/a-2.m4s', duration: 2, byteRange: null }
      ],
      isProgressive: false
    }],
    initSegmentUrl: null,
    segments: [],
    totalDurationSec: 4,
    outputExtension: parsed.outputExtension
  });
});

test('a single-period manifest has one periodInits entry and period 0 on every segment', () => {
  const xml = `<MPD type="static"><Period duration="PT4S">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v" width="1280" height="720" bandwidth="2000000">
        <SegmentList duration="2"><Initialization sourceURL="init.mp4" range="0-99"/>
          <SegmentURL media="a.m4s"/><SegmentURL media="b.m4s"/></SegmentList></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Representation id="a1" bandwidth="128000">
        <SegmentTemplate timescale="1" duration="2" media="a-$Number$.m4s" initialization="ai.mp4"/></Representation>
    </AdaptationSet>
  </Period></MPD>`;
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/g.mpd');
  assert.deepEqual(parsed.variants[0].periodInits, [{
    periodIndex: 0,
    initSegmentUrl: 'https://cdn.example.com/dash/init.mp4',
    initSegmentByteRange: { offset: 0, length: 100 }
  }]);
  assert.deepEqual(parsed.audioTracks[0].periodInits, [{
    periodIndex: 0,
    initSegmentUrl: 'https://cdn.example.com/dash/ai.mp4',
    initSegmentByteRange: null
  }]);
  for (const track of periodTracks(parsed)) {
    assert.ok(track.segments.every((segment) => segment.periodIndex === 0));
  }
});

test('multi-period merge records each period init and the period of every segment', () => {
  const xml = adPeriodMpd([
    { duration: 'PT10S', init: 'main-init.mp4', media: 'm1.m4s' },
    { duration: 'PT10S', init: 'ad-init.mp4', media: 'ad1.m4s' },
    { duration: 'PT10S', init: 'main-init.mp4', media: 'm2.m4s' }
  ]);
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/ads.mpd');
  assert.equal(parsed.variants.length, 1);
  const [variant] = parsed.variants;
  // The merge keeps the first period's init as the variant init, exactly as before.
  assert.equal(variant.initSegmentUrl, 'https://cdn.example.com/dash/main-init.mp4');
  assert.deepEqual(variant.segments.map((s) => [s.url.split('/').pop(), s.periodIndex]), [
    ['m1.m4s', 0],
    ['ad1.m4s', 1],
    ['m2.m4s', 2]
  ]);
  assert.deepEqual(variant.periodInits, [
    { periodIndex: 0, initSegmentUrl: 'https://cdn.example.com/dash/main-init.mp4', initSegmentByteRange: null },
    { periodIndex: 1, initSegmentUrl: 'https://cdn.example.com/dash/ad-init.mp4', initSegmentByteRange: null },
    { periodIndex: 2, initSegmentUrl: 'https://cdn.example.com/dash/main-init.mp4', initSegmentByteRange: null }
  ]);
});

test('a period that only contributes to some tracks appears only in those periodInits', () => {
  const period = (index, withAudio) => `<Period duration="PT4S">
    <AdaptationSet mimeType="video/mp4"><Representation id="v" width="640" height="360" bandwidth="1000">
      <SegmentList duration="2"><Initialization sourceURL="v${index}.mp4"/><SegmentURL media="v${index}.m4s"/></SegmentList>
    </Representation></AdaptationSet>
    ${withAudio ? `<AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="64000">
      <SegmentList duration="2"><Initialization sourceURL="a${index}.mp4"/><SegmentURL media="a${index}.m4s"/></SegmentList>
    </Representation></AdaptationSet>` : ''}
  </Period>`;
  const xml = `<MPD type="static">${period(0, false)}${period(1, true)}${period(2, true)}</MPD>`;
  const parsed = parseDashManifest(xml, 'https://cdn.example.com/dash/partial.mpd');
  assert.deepEqual(parsed.variants[0].periodInits.map((entry) => entry.periodIndex), [0, 1, 2]);
  assert.deepEqual(parsed.audioTracks[0].periodInits.map((entry) => entry.periodIndex), [1, 2]);
  assert.deepEqual(parsed.audioTracks[0].segments.map((s) => s.periodIndex), [1, 2]);
});

test('the period fields never change the rest of the parsed output', () => {
  const periodList = (media) => `<Period duration="PT4S"><AdaptationSet mimeType="video/mp4">
    <Representation id="v" width="640" height="360" bandwidth="1000"><SegmentList duration="2">
    <Initialization sourceURL="init.mp4"/><SegmentURL media="${media}"/></SegmentList></Representation></AdaptationSet></Period>`;
  const fixtures = [
    adPeriodMpd([{ duration: 'PT10S', init: 'i.mp4', media: 'a.m4s' }]),
    adPeriodMpd([
      { duration: 'PT10S', init: 'i.mp4', media: 'a.m4s' },
      { duration: 'PT10S', init: 'j.mp4', media: 'b.m4s' }
    ]),
    `<MPD type="static">${periodList('x.m4s')}${periodList('y.m4s')}</MPD>`,
    singleVideoMpd('<SegmentTemplate timescale="1" duration="2" media="s-$Number$.m4s" initialization="i.mp4"/>'),
    singleVideoMpd('<SegmentBase indexRange="0-9"><Initialization range="0-5"/></SegmentBase><BaseURL>v.mp4</BaseURL>')
  ];
  for (const xml of fixtures) {
    const parsed = parseDashManifest(xml, DASH_TEST_BASE_URL);
    const stripped = stripPeriodFields(parsed);
    assert.equal(JSON.stringify(stripped).includes('periodIndex'), false);
    assert.equal(JSON.stringify(stripped).includes('periodInits'), false);
    for (const track of periodTracks(parsed)) {
      assert.ok(Array.isArray(track.periodInits) && track.periodInits.length >= 1);
      assert.ok(track.segments.every((segment) => Number.isInteger(segment.periodIndex)));
      assert.ok(track.periodInits.every((entry) => 'initSegmentUrl' in entry && 'initSegmentByteRange' in entry));
    }
    // Every merged segment keeps exactly its previous fields plus periodIndex.
    for (const track of periodTracks(parsed)) {
      for (const segment of track.segments) {
        const { periodIndex, ...rest } = segment;
        assert.ok(Number.isInteger(periodIndex));
        assert.deepEqual(Object.keys(rest).sort(), Object.keys(stripPeriodFields(segment)).sort());
      }
    }
  }
});

// Rendition chains: Representations of one Period never merge into the same variant.
const chainRep = (mime, id, bandwidth, size, media, lang = '') => {
  const sizeAttrs = size ? ` width="${size[0]}" height="${size[1]}"` : '';
  return `<AdaptationSet mimeType="${mime}"${lang ? ` lang="${lang}"` : ''}>
    <Representation id="${id}" bandwidth="${bandwidth}"${sizeAttrs}>
      <SegmentList duration="2"><Initialization sourceURL="${media}-init.mp4"/>
        <SegmentURL media="${media}-1.m4s"/><SegmentURL media="${media}-2.m4s"/></SegmentList>
    </Representation></AdaptationSet>`;
};
const chainPeriod = (inner) => `<Period duration="PT4S">${inner}</Period>`;
const segmentNames = (track) => track.segments.map((s) => s.url.split('/').pop());
const CHAIN_BASE_URL = 'https://cdn.example.com/dash/chain.mpd';
const HD = [1280, 720];

test('same-resolution renditions with stable ids form one chain each across periods', () => {
  const period = (p) => chainPeriod(['lo', 'mid', 'hi'].map((name, i) =>
    chainRep('video/mp4', name, (i + 1) * 1000, HD, `${name}-p${p}`)).join(''));
  const xml = `<MPD type="static">${period(0)}${period(1)}</MPD>`;
  const parsed = parseDashManifest(xml, CHAIN_BASE_URL);
  assert.equal(parsed.variants.length, 3);
  assert.equal(new Set(parsed.variants.map((v) => v.url)).size, 3);
  for (const variant of parsed.variants) {
    const name = variant.id;
    assert.deepEqual(segmentNames(variant), [`${name}-p0-1.m4s`, `${name}-p0-2.m4s`, `${name}-p1-1.m4s`, `${name}-p1-2.m4s`]);
    assert.equal(variant.periodInits.length, 2);
    assert.deepEqual(variant.periodInits.map((entry) => entry.periodIndex), [0, 1]);
    assert.equal(variant.isProgressive, false);
  }
});

test('renamed ids in a later period are matched by nearest bandwidth', () => {
  const programme = chainPeriod(['lo', 'mid', 'hi'].map((name, i) =>
    chainRep('video/mp4', name, (i + 1) * 1000, HD, `${name}-p0`)).join(''));
  const renamed = chainPeriod(['x3', 'x1', 'x2'].map((name, i) =>
    chainRep('video/mp4', name, [3100, 900, 2200][i], HD, `${name}-p1`)).join(''));
  const parsed = parseDashManifest(`<MPD type="static">${programme}${renamed}</MPD>`, CHAIN_BASE_URL);
  const byId = Object.fromEntries(parsed.variants.map((v) => [v.id, segmentNames(v)]));
  assert.deepEqual(byId.lo.slice(2), ['x1-p1-1.m4s', 'x1-p1-2.m4s']);
  assert.deepEqual(byId.mid.slice(2), ['x2-p1-1.m4s', 'x2-p1-2.m4s']);
  assert.deepEqual(byId.hi.slice(2), ['x3-p1-1.m4s', 'x3-p1-2.m4s']);
});

test('an ad period with a single rendition feeds every chain exactly once', () => {
  const programme = chainPeriod(['lo', 'mid', 'hi'].map((name, i) =>
    chainRep('video/mp4', name, (i + 1) * 1000, HD, `${name}-p0`)).join(''));
  const ad = chainPeriod(chainRep('video/mp4', 'ad', 1500, HD, 'ad-p1'));
  const xml = `<MPD type="static">${programme}${ad}</MPD>`;
  const parsed = parseDashManifest(xml, CHAIN_BASE_URL);
  assert.equal(parsed.variants.length, 3);
  for (const variant of parsed.variants) {
    assert.deepEqual(variant.segments.map((s) => s.periodIndex), [0, 0, 1, 1]);
    assert.deepEqual(segmentNames(variant).slice(2), ['ad-p1-1.m4s', 'ad-p1-2.m4s']);
    assert.deepEqual(variant.periodInits.map((entry) => entry.periodIndex), [0, 1]);
  }
});

test('two audio bitrates of one language give two audio tracks over several periods', () => {
  const period = (p) => chainPeriod(
    chainRep('audio/mp4', 'a-lo', 64000, null, `alo-p${p}`, 'en')
    + chainRep('audio/mp4', 'a-hi', 128000, null, `ahi-p${p}`, 'en')
  );
  const parsed = parseDashManifest(`<MPD type="static">${period(0)}${period(1)}</MPD>`, CHAIN_BASE_URL);
  assert.equal(parsed.audioTracks.length, 2);
  const [hi, lo] = parsed.audioTracks;
  assert.deepEqual(segmentNames(hi), ['ahi-p0-1.m4s', 'ahi-p0-2.m4s', 'ahi-p1-1.m4s', 'ahi-p1-2.m4s']);
  assert.deepEqual(segmentNames(lo), ['alo-p0-1.m4s', 'alo-p0-2.m4s', 'alo-p1-1.m4s', 'alo-p1-2.m4s']);
});

test('one rendition per group across periods still yields a single concatenated variant', () => {
  const period = (p) => chainPeriod(
    chainRep('video/mp4', 'v', 1000, [640, 360], `v-p${p}`) + chainRep('audio/mp4', 'a', 64000, null, `a-p${p}`, 'en')
  );
  const parsed = parseDashManifest(`<MPD type="static">${period(0)}${period(1)}</MPD>`, CHAIN_BASE_URL);
  assert.equal(parsed.variants.length, 1);
  assert.equal(parsed.audioTracks.length, 1);
  assert.deepEqual(segmentNames(parsed.variants[0]), ['v-p0-1.m4s', 'v-p0-2.m4s', 'v-p1-1.m4s', 'v-p1-2.m4s']);
  assert.deepEqual(parsed.variants[0].periodInits.map((entry) => entry.periodIndex), [0, 1]);
  assert.equal(parsed.variants[0].isProgressive, false);
  assert.deepEqual(segmentNames(parsed.audioTracks[0]), ['a-p0-1.m4s', 'a-p0-2.m4s', 'a-p1-1.m4s', 'a-p1-2.m4s']);
});

/**
 * Builds a static MPD with one Period per entry; each Period lists its Representations as raw XML.
 * @param {Array<string>} periodBodies
 * @returns {string}
 */
function splitMpd(periodBodies) {
  return `<MPD type="static">${periodBodies.map((body) => `<Period duration="PT2S">${body}</Period>`).join('')}</MPD>`;
}

/**
 * Builds one Representation with a single-segment SegmentList.
 * @param {{ id?: string, bandwidth: number, size?: string, tag: string }} spec
 * @returns {string}
 */
function splitRep({ id, bandwidth, size = '', tag }) {
  return `<Representation ${id ? `id="${id}" ` : ''}${size} bandwidth="${bandwidth}">
    <SegmentList duration="2"><Initialization sourceURL="${tag}-init.mp4"/><SegmentURL media="${tag}.m4s"/></SegmentList>
  </Representation>`;
}

test('same-resolution video reps without id and with equal bandwidth stay separate chains across periods', () => {
  const video = (p) => `<AdaptationSet mimeType="video/mp4">
    ${splitRep({ bandwidth: 1000, size: 'width="640" height="360"', tag: `a${p}` })}
    ${splitRep({ bandwidth: 1000, size: 'width="640" height="360"', tag: `b${p}` })}
  </AdaptationSet>`;
  const parsed = parseDashManifest(splitMpd([video(0), video(1)]), 'https://cdn.example.com/dash/m.mpd');
  assert.equal(parsed.variants.length, 2);
  const names = (variant) => variant.segments.map((s) => s.url.split('/').pop());
  const inits = (variant) => variant.periodInits.map((entry) => entry.initSegmentUrl.split('/').pop());
  assert.deepEqual(parsed.variants.map(names), [['a0.m4s', 'a1.m4s'], ['b0.m4s', 'b1.m4s']]);
  assert.deepEqual(parsed.variants.map(inits), [['a0-init.mp4', 'a1-init.mp4'], ['b0-init.mp4', 'b1-init.mp4']]);
});

test('same-language same-bandwidth audio reps with distinct ids keep their own segments across periods', () => {
  const audio = (p) => `<AdaptationSet mimeType="audio/mp4" lang="en">
    ${splitRep({ id: 'a1', bandwidth: 64000, tag: `x${p}` })}
    ${splitRep({ id: 'a2', bandwidth: 64000, tag: `y${p}` })}
  </AdaptationSet>`;
  const parsed = parseDashManifest(splitMpd([audio(0), audio(1)]), 'https://cdn.example.com/dash/m.mpd');
  assert.equal(parsed.audioTracks.length, 2);
  const names = (track) => track.segments.map((s) => s.url.split('/').pop());
  assert.deepEqual(parsed.audioTracks.map(names), [['x0.m4s', 'x1.m4s'], ['y0.m4s', 'y1.m4s']]);
  for (const track of parsed.audioTracks) {
    assert.equal('id' in track, false);
  }
});

test('audio Representation ids are matched across periods even when bandwidths are swapped', () => {
  const period = (bandwidthA, bandwidthB, p) => `<AdaptationSet mimeType="audio/mp4" lang="en">
    ${splitRep({ id: 'low', bandwidth: bandwidthA, tag: `low${p}` })}
    ${splitRep({ id: 'high', bandwidth: bandwidthB, tag: `high${p}` })}
  </AdaptationSet>`;
  const parsed = parseDashManifest(
    splitMpd([period(64000, 128000, 0), period(128000, 64000, 1)]),
    'https://cdn.example.com/dash/m.mpd'
  );
  const names = (track) => track.segments.map((s) => s.url.split('/').pop());
  const byFirst = new Map(parsed.audioTracks.map((track) => [names(track)[0], names(track)]));
  assert.deepEqual(byFirst.get('low0.m4s'), ['low0.m4s', 'low1.m4s']);
  assert.deepEqual(byFirst.get('high0.m4s'), ['high0.m4s', 'high1.m4s']);
});

// Manifest-wide segment budget, SegmentList cap, Representation cap (SH-01, SH-02, SH-03, SH-07).

const refCount = (parsed) => [...parsed.variants, ...parsed.audioTracks]
  .reduce((sum, track) => sum + track.segments.length, 0);

test('an inherited timeline expanded per bare Representation stays within the manifest budget', () => {
  const reps = Array.from({ length: 400 }, () => '<Representation/>').join('');
  const xml = `<MPD type="static"><SegmentTemplate media="s$Number$"><SegmentTimeline><S d="1" r="9999"/></SegmentTimeline></SegmentTemplate>`
    + `<Period><AdaptationSet mimeType="video/mp4">${reps}</AdaptationSet></Period></MPD>`;
  const started = performance.now();
  const parsed = parseDashManifest(xml, DASH_TEST_BASE_URL);
  assert.ok(performance.now() - started < 5000);
  assert.ok(refCount(parsed) <= LIMITS.MAX_DASH_SEGMENT_REFS_PER_MANIFEST);
  assert.ok(parsed.variants.length > 0);
  assert.ok(parsed.variants.every((variant) => variant.segmentsTruncated === true));
});

test('a short period copied into many chains is bounded by the manifest budget and flagged', () => {
  const reps = Array.from({ length: 64 }, (_, i) =>
    `<Representation id="r${i}" bandwidth="${i + 1}"><SegmentTemplate media="s" duration="1"/></Representation>`).join('');
  const sets = Array.from({ length: 50 }, (_, i) =>
    `<AdaptationSet mimeType="video/mp4" width="${i + 1}" height="1">${reps}</AdaptationSet>`).join('');
  const xml = `<MPD type="static"><Period duration="PT1S">${sets}</Period>`
    + '<Period duration="PT1S"><AdaptationSet mimeType="video/mp4" width="1" height="1"><Representation id="x" bandwidth="1">'
    + '<SegmentTemplate media="t"><SegmentTimeline><S d="1" r="9999"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>';
  const parsed = parseDashManifest(xml, DASH_TEST_BASE_URL);
  assert.ok(refCount(parsed) <= LIMITS.MAX_DASH_SEGMENT_REFS_PER_MANIFEST);
  assert.ok(parsed.variants.length > 0);
  assert.ok(parsed.variants.every((variant) => variant.segmentsTruncated === true));
});

test('video and audio draw on separate segment budgets and a complete track is never flagged', () => {
  const template = (id) => `<SegmentTemplate timescale="1" duration="2" media="${id}-$Number$.m4s"/>`;
  const video = (count) => Array.from({ length: count }, (_, i) =>
    `<Representation id="v${i}" width="${1920 - i}" height="1080" bandwidth="${i + 1}">${template(`v${i}`)}</Representation>`).join('');
  const audio = ['en', 'fr', 'it', 'pt'].map((lang) =>
    `<AdaptationSet mimeType="audio/mp4" lang="${lang}"><Representation id="a-${lang}" bandwidth="1">${template(`a-${lang}`)}</Representation></AdaptationSet>`).join('');
  const xml = (videoCount) => `<MPD type="static"><Period duration="PT19800S"><AdaptationSet mimeType="video/mp4">${video(videoCount)}</AdaptationSet>${audio}</Period></MPD>`;
  const perRep = 9900;
  // 16 video + 4 audio Representations exceed one shared budget but fit their own: nothing is cut.
  const fits = parseDashManifest(xml(16), DASH_TEST_BASE_URL);
  assert.equal(fits.variants.length, 16);
  assert.equal(fits.audioTracks.length, 4);
  for (const track of [...fits.variants, ...fits.audioTracks]) {
    assert.equal(track.segments.length, perRep);
    assert.equal('segmentsTruncated' in track, false);
  }
  // 25 video Representations overflow the video budget only: audio stays complete and unflagged.
  const over = parseDashManifest(xml(25), DASH_TEST_BASE_URL);
  assert.ok(over.variants.some((track) => track.segmentsTruncated === true));
  assert.equal(over.audioTracks.length, 4);
  for (const track of over.audioTracks) {
    assert.equal(track.segments.length, perRep);
    assert.equal('segmentsTruncated' in track, false);
  }
});

test('Representations beyond the per-AdaptationSet cap are ignored in document order', () => {
  const cap = LIMITS.MAX_DASH_REPRESENTATIONS_PER_ADAPTATION_SET;
  const reps = Array.from({ length: cap + 5 }, (_, i) =>
    `<Representation id="r${i}" bandwidth="${i + 1}" width="640" height="360"><SegmentTemplate media="s-$RepresentationID$-$Number$" duration="2" timescale="1"/></Representation>`).join('');
  const xml = `<MPD type="static" mediaPresentationDuration="PT2S"><Period><AdaptationSet mimeType="video/mp4">${reps}</AdaptationSet></Period></MPD>`;
  const parsed = parseDashManifest(xml, DASH_TEST_BASE_URL);
  assert.equal(parsed.variants.length, cap);
  assert.equal(parsed.variants.some((variant) => variant.id === `r${cap}`), false);
  assert.equal(parsed.variants.some((variant) => variant.id === `r${cap - 1}`), true);
});

test('a SegmentList above the cap is truncated and flagged, and two big periods do not overflow the stack', () => {
  const cap = LIMITS.MAX_DASH_TIMELINE_SEGMENTS;
  const list = (count, media) => `<SegmentList duration="1">${`<SegmentURL media="${media}"/>`.repeat(count)}</SegmentList>`;
  const period = (count, media) => `<Period><AdaptationSet mimeType="video/mp4"><Representation id="a" width="1" height="1" bandwidth="1">${list(count, media)}</Representation></AdaptationSet></Period>`;
  const single = parseDashManifest(`<MPD type="static">${period(cap + 20, 'a')}</MPD>`, DASH_TEST_BASE_URL).variants[0];
  assert.equal(single.segments.length, cap);
  assert.equal(single.segmentsTruncated, true);
  const exact = parseDashManifest(`<MPD type="static">${period(cap, 'a')}</MPD>`, DASH_TEST_BASE_URL).variants[0];
  assert.equal(exact.segments.length, cap);
  assert.equal('segmentsTruncated' in exact, false);
  const big = 100000;
  const chained = parseDashManifest(`<MPD type="static">${period(big, 'a')}${period(big, 'b')}</MPD>`, DASH_TEST_BASE_URL).variants[0];
  assert.equal(chained.segments.length, 2 * cap);
  assert.equal(chained.segmentsTruncated, true);
});

// Multi-period coverage (SH-04, SH-05, SH-11) and variant URLs (NEW-1).

const coveredPeriods = (track) => [...new Set(track.segments.map((segment) => segment.periodIndex))];
const lastName = (url) => url.split('/').pop();

/**
 * Builds a Period with a video AdaptationSet and one English-or-given audio Representation, all SegmentList based.
 * @param {string} tag prefix of every media and init file of the Period
 * @param {Array<{ id: string, width: number, height: number, bandwidth: number }>} videos
 * @param {string} audioLang
 * @returns {string}
 */
function adLadderPeriod(tag, videos, audioLang = 'en') {
  const video = videos.map((v) => `<Representation id="${v.id}" width="${v.width}" height="${v.height}" bandwidth="${v.bandwidth}">
    <SegmentList duration="2"><Initialization sourceURL="${tag}-${v.id}-init.mp4"/><SegmentURL media="${tag}-${v.id}-1.m4s"/><SegmentURL media="${tag}-${v.id}-2.m4s"/></SegmentList></Representation>`).join('');
  return `<Period duration="PT4S"><AdaptationSet mimeType="video/mp4">${video}</AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="${audioLang}"><Representation id="a" bandwidth="128000">
    <SegmentList duration="2"><Initialization sourceURL="${tag}-a-init.mp4"/><SegmentURL media="${tag}-a-1.m4s"/><SegmentURL media="${tag}-a-2.m4s"/></SegmentList></Representation></AdaptationSet></Period>`;
}
const CONTENT_LADDER = [
  { id: 'v1080', width: 1920, height: 1080, bandwidth: 5000000 },
  { id: 'v720', width: 1280, height: 720, bandwidth: 3000000 },
  { id: 'v360', width: 640, height: 360, bandwidth: 800000 }
];
const AD_LADDER = [
  { id: 'ad720', width: 1280, height: 720, bandwidth: 2000000 },
  { id: 'ad360', width: 640, height: 360, bandwidth: 700000 }
];

test('every chain spans the ad period even when its group is missing there, with the init of the contributing track', () => {
  const xml = `<MPD type="static">${adLadderPeriod('c0', CONTENT_LADDER)}${adLadderPeriod('ad', AD_LADDER)}${adLadderPeriod('c2', CONTENT_LADDER)}</MPD>`;
  const parsed = parseDashManifest(xml, CHAIN_BASE_URL);
  assert.equal(parsed.variants.length, 3);
  for (const variant of parsed.variants) {
    assert.deepEqual(coveredPeriods(variant), [0, 1, 2]);
    assert.deepEqual(variant.periodInits.map((entry) => entry.periodIndex), [0, 1, 2]);
  }
  const byId = Object.fromEntries(parsed.variants.map((variant) => [variant.id, variant]));
  // 1080p has no ad rendition of its own: it continues from the nearest resolution (720p), as the init says.
  assert.deepEqual(segmentNames(byId.v1080), ['c0-v1080-1.m4s', 'c0-v1080-2.m4s', 'ad-ad720-1.m4s', 'ad-ad720-2.m4s', 'c2-v1080-1.m4s', 'c2-v1080-2.m4s']);
  assert.deepEqual(byId.v1080.periodInits.map((entry) => lastName(entry.initSegmentUrl)), ['c0-v1080-init.mp4', 'ad-ad720-init.mp4', 'c2-v1080-init.mp4']);
  assert.deepEqual(segmentNames(byId.v360).slice(2, 4), ['ad-ad360-1.m4s', 'ad-ad360-2.m4s']);
  assert.equal(parsed.variants[0].id, 'v1080');
  // The audio chain covers the same periods, with the init of the audio of each period.
  assert.equal(parsed.audioTracks.length, 1);
  assert.deepEqual(coveredPeriods(parsed.audioTracks[0]), [0, 1, 2]);
});

test('a chain takes its init from a period of its own group, not from a pre-roll ad of another group', () => {
  const xml = `<MPD type="static">${adLadderPeriod('ad', AD_LADDER)}${adLadderPeriod('c1', CONTENT_LADDER)}${adLadderPeriod('c2', CONTENT_LADDER)}</MPD>`;
  const parsed = parseDashManifest(xml, CHAIN_BASE_URL);
  const v1080 = parsed.variants.find((variant) => variant.id === 'v1080');
  assert.deepEqual(coveredPeriods(v1080), [0, 1, 2]);
  assert.equal(lastName(v1080.initSegmentUrl), 'c1-v1080-init.mp4');
  // The per-period inits still name the actual contributor of each period.
  assert.deepEqual(v1080.periodInits.map((entry) => lastName(entry.initSegmentUrl)), ['ad-ad720-init.mp4', 'c1-v1080-init.mp4', 'c2-v1080-init.mp4']);
});

test('an ad audio set tagged und still gives the same periods to the audio chain', () => {
  const xml = `<MPD type="static">${adLadderPeriod('c0', CONTENT_LADDER)}${adLadderPeriod('ad', AD_LADDER, 'und')}${adLadderPeriod('c2', CONTENT_LADDER)}</MPD>`;
  const parsed = parseDashManifest(xml, CHAIN_BASE_URL);
  assert.equal(parsed.audioTracks[0].language, 'en');
  for (const track of parsed.audioTracks) {
    assert.deepEqual(coveredPeriods(track), [0, 1, 2]);
    assert.deepEqual(track.periodInits.map((entry) => entry.periodIndex), [0, 1, 2]);
  }
  const english = parsed.audioTracks.find((track) => track.language === 'en');
  assert.deepEqual(english.periodInits.map((entry) => lastName(entry.initSegmentUrl)), ['c0-a-init.mp4', 'ad-a-init.mp4', 'c2-a-init.mp4']);
});

test('a rendition that only exists in an ad period is never the best variant (SH-05)', () => {
  const ad4k = [{ id: 'ad4k', width: 3840, height: 2160, bandwidth: 9000000 }];
  const xml = `<MPD type="static">${adLadderPeriod('c0', CONTENT_LADDER)}${adLadderPeriod('ad', ad4k)}${adLadderPeriod('c2', CONTENT_LADDER)}</MPD>`;
  const parsed = parseDashManifest(xml, CHAIN_BASE_URL);
  assert.equal(parsed.variants[0].id, 'v1080');
  assert.deepEqual(coveredPeriods(parsed.variants[0]), [0, 1, 2]);
  const adOnly = parsed.variants.find((variant) => variant.id === 'ad4k');
  assert.ok(adOnly);
  assert.equal(parsed.variants.indexOf(adOnly), parsed.variants.length - 1);
});

test('a chain takes its init segment from its first contributing period, not the template period (SH-11)', () => {
  const lo = (p) => chainRep('video/mp4', 'lo', 1000, HD, `lo-p${p}`);
  const hi = (p) => chainRep('video/mp4', 'hi', 2000, HD, `hi-p${p}`);
  const xml = `<MPD type="static">${chainPeriod(lo(0))}${chainPeriod(lo(1) + hi(1))}</MPD>`;
  const parsed = parseDashManifest(xml, CHAIN_BASE_URL);
  assert.equal(parsed.variants.length, 2);
  for (const variant of parsed.variants) {
    assert.equal(lastName(variant.initSegmentUrl), 'lo-p0-init.mp4');
    assert.equal(variant.initSegmentUrl, variant.periodInits[0].initSegmentUrl);
  }
});

test('a last S with r=-1 counts the repeats from presentationTimeOffset plus the period duration (SH-08)', () => {
  const template = (offset) => `<SegmentTemplate media="t$Time$" timescale="1000" presentationTimeOffset="${offset}"><SegmentTimeline><S t="${offset}" d="2000" r="-1"/></SegmentTimeline></SegmentTemplate>`;
  const mpd = (offset) => singleVideoMpd(template(offset), { mpdAttrs: 'type="static" mediaPresentationDuration="PT10S"' });
  for (const offset of [0, 8000, 3600000]) {
    const variant = parseDashManifest(mpd(offset), DASH_TEST_BASE_URL).variants[0];
    assert.equal(variant.segments.length, 5);
    assert.equal(lastName(variant.segments[4].url), `t${offset + 8000}`);
  }
});

test('Representation ids repeating across groups still give unique variant and audio URLs (NEW-1)', () => {
  const period = (p) => `<Period duration="PT4S">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="${p === 0 ? 'x' : 'y'}" width="1280" height="720" bandwidth="3000000"><SegmentList duration="2"><SegmentURL media="hd-p${p}.m4s"/></SegmentList></Representation>
      <Representation id="${p === 0 ? 'y' : 'x'}" width="640" height="360" bandwidth="800000"><SegmentList duration="2"><SegmentURL media="sd-p${p}.m4s"/></SegmentList></Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="64000"><SegmentList duration="2"><SegmentURL media="en-p${p}.m4s"/></SegmentList></Representation></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="fr"><Representation id="a" bandwidth="64000"><SegmentList duration="2"><SegmentURL media="fr-p${p}.m4s"/></SegmentList></Representation></AdaptationSet>
  </Period>`;
  const parsed = parseDashManifest(`<MPD type="static">${period(0)}${period(1)}</MPD>`, CHAIN_BASE_URL);
  assert.equal(parsed.variants.length, 2);
  assert.equal(new Set(parsed.variants.map((variant) => variant.url)).size, 2);
  assert.equal(new Set(parsed.audioTracks.map((track) => track.url)).size, 2);
  for (const track of [...parsed.variants, ...parsed.audioTracks]) {
    assert.ok(track.url.startsWith(`${CHAIN_BASE_URL}#dash-`));
  }
});
