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
import { pickStreamVariant, resolveStreamPlan } from '../src/shared/stream_planner.js';
import { ANIMATED_FIT_MODES, LIMITS, QUALITY_PREFERENCES } from '../src/config/constants.js';

const VARIANTS = [
  { url: 'https://cdn.example.com/1080.m3u8', width: 1920, height: 1080, bandwidth: 5000000 },
  { url: 'https://cdn.example.com/720.m3u8', width: 1280, height: 720, bandwidth: 2500000 },
  { url: 'https://cdn.example.com/480.m3u8', width: 854, height: 480, bandwidth: 1200000 },
  { url: 'https://cdn.example.com/240.m3u8', width: 426, height: 240, bandwidth: 400000 }
];

test('pickStreamVariant without a target keeps picking the best variant', () => {
  assert.equal(pickStreamVariant(VARIANTS, '', QUALITY_PREFERENCES.BEST).url, VARIANTS[0].url);
  assert.equal(pickStreamVariant(VARIANTS, '', QUALITY_PREFERENCES.LOWEST).url, VARIANTS[3].url);
});

test('pickStreamVariant cover mode picks the smallest variant whose short side reaches targetPx', () => {
  const pick = pickStreamVariant(VARIANTS, '', QUALITY_PREFERENCES.BEST, {
    targetPx: 512,
    fitMode: ANIMATED_FIT_MODES.COVER
  });
  // 854x480 has a 480 px short side (< 512), so the 720p variant is the smallest sufficient one.
  assert.equal(pick.url, VARIANTS[1].url);
});

test('pickStreamVariant contain mode compares the long side against targetPx', () => {
  const pick = pickStreamVariant(VARIANTS, '', QUALITY_PREFERENCES.BEST, {
    targetPx: 480,
    fitMode: ANIMATED_FIT_MODES.CONTAIN
  });
  assert.equal(pick.url, VARIANTS[2].url);
  const small = pickStreamVariant(VARIANTS, '', QUALITY_PREFERENCES.BEST, {
    targetPx: 400,
    fitMode: ANIMATED_FIT_MODES.CONTAIN
  });
  assert.equal(small.url, VARIANTS[3].url);
});

test('pickStreamVariant falls back to BEST for unknown dimensions or an unreachable target', () => {
  const unknown = VARIANTS.map((v) => ({ ...v, width: 0, height: 0 }));
  assert.equal(
    pickStreamVariant(unknown, '', QUALITY_PREFERENCES.BEST, { targetPx: 512, fitMode: 'cover' }).url,
    unknown[0].url
  );
  assert.equal(
    pickStreamVariant(VARIANTS, '', QUALITY_PREFERENCES.BEST, { targetPx: 4000, fitMode: 'contain' }).url,
    VARIANTS[0].url
  );
});

test('pickStreamVariant honours an explicit preferred variant over the size target', () => {
  const pick = pickStreamVariant(VARIANTS, VARIANTS[0].url, QUALITY_PREFERENCES.BEST, {
    targetPx: 256,
    fitMode: 'contain'
  });
  assert.equal(pick.url, VARIANTS[0].url);
});

const LIVE_AST = '2026-01-01T00:00:00Z';
const LIVE_MPD = `<MPD type="dynamic" availabilityStartTime="${LIVE_AST}">
  <Period>
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1" bandwidth="1000000" width="1280" height="720">
        <SegmentTemplate timescale="1" duration="2" media="v-$Number$.m4s" initialization="init.mp4"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

test('resolveStreamPlan forwards nowMs and liveStartMs to the DASH parser', async () => {
  const astMs = Date.parse(LIVE_AST);
  const plan = await resolveStreamPlan({
    masterOrMediaUrl: 'https://cdn.example.com/live/stream.mpd',
    fetchText: async () => LIVE_MPD,
    allowLiveDash: true,
    nowMs: astMs + 120000,
    liveStartMs: astMs + 100000
  });
  // Anchor 70 s -> k 35; elapsed 120 s -> newest k = 56.
  assert.equal(plan.mediaPlaylist.segments.length, 22);
});

test('resolveStreamPlan still reports EMPTY_PLAYLIST for a live template without nowMs', async () => {
  await assert.rejects(
    resolveStreamPlan({
      masterOrMediaUrl: 'https://cdn.example.com/live/stream.mpd',
      fetchText: async () => LIVE_MPD,
      allowLiveDash: true
    }),
    /EMPTY_PLAYLIST/
  );
});

const RANGE_MPD = `<MPD type="static" mediaPresentationDuration="PT4S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="1000000" width="1280" height="720">
        <BaseURL>video.mp4</BaseURL>
        <SegmentList timescale="1" duration="2">
          <Initialization range="0-99"/>
          <SegmentURL mediaRange="100-199"/>
          <SegmentURL mediaRange="200-299"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <Representation id="a1" bandwidth="128000">
        <BaseURL>audio.mp4</BaseURL>
        <SegmentList timescale="1" duration="2">
          <Initialization range="0-49"/>
          <SegmentURL mediaRange="50-149"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

test('resolveStreamPlan passes a parser-provided DASH init byte range through', async () => {
  const plan = await resolveStreamPlan({
    masterOrMediaUrl: 'https://cdn.example.com/vod/stream.mpd',
    fetchText: async () => RANGE_MPD
  });
  assert.deepEqual(plan.mediaPlaylist.initSegmentByteRange, { offset: 0, length: 100 });
  assert.deepEqual(plan.audioPlaylist.initSegmentByteRange, { offset: 0, length: 50 });
  assert.deepEqual(plan.mediaPlaylist.segments[0].byteRange, { offset: 100, length: 100 });
});

test('resolveStreamPlan keeps a null init byte range when the parser gives none', async () => {
  const mpd = RANGE_MPD.replace('<Initialization range="0-99"/>', '').replace('<Initialization range="0-49"/>', '');
  const plan = await resolveStreamPlan({
    masterOrMediaUrl: 'https://cdn.example.com/vod/stream.mpd',
    fetchText: async () => mpd
  });
  assert.equal(plan.mediaPlaylist.initSegmentByteRange, null);
  assert.equal(plan.audioPlaylist.initSegmentByteRange, null);
});

test('resolveStreamPlan keeps segmentsTruncated on the selected DASH variant', async () => {
  const cap = LIMITS.MAX_DASH_TIMELINE_SEGMENTS;
  const mpd = `<MPD type="static" mediaPresentationDuration="PT1S"><Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1" media="s-$Number$.m4s"><SegmentTimeline><S t="0" d="1" r="${cap + 5}"/></SegmentTimeline></SegmentTemplate>
      <Representation id="v1" bandwidth="1000" width="640" height="360"/>
    </AdaptationSet></Period></MPD>`;
  const plan = await resolveStreamPlan({
    masterOrMediaUrl: 'https://cdn.example.com/vod/stream.mpd',
    fetchText: async () => mpd
  });
  assert.equal(plan.mediaPlaylist.segments.length, cap);
  assert.equal(plan.mediaPlaylist.segmentsTruncated, true);
});

test('resolveStreamPlan hands periodInits and per-segment periodIndex to the planned DASH tracks untouched', async () => {
  const period = (init, media) => `<Period duration="PT2S">
    <AdaptationSet mimeType="video/mp4"><Representation id="v" width="640" height="360" bandwidth="1000">
      <SegmentList duration="2"><Initialization sourceURL="${init}"/><SegmentURL media="${media}"/></SegmentList>
    </Representation></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="64000">
      <SegmentList duration="2"><Initialization sourceURL="a-${init}"/><SegmentURL media="a-${media}"/></SegmentList>
    </Representation></AdaptationSet>
  </Period>`;
  const mpd = `<MPD type="static">${period('main.mp4', 'm.m4s')}${period('ad.mp4', 'ad.m4s')}</MPD>`;
  const plan = await resolveStreamPlan({
    masterOrMediaUrl: 'https://cdn.example.com/vod/ads.mpd',
    fetchText: async () => mpd
  });
  assert.deepEqual(plan.mediaPlaylist.periodInits, [
    { periodIndex: 0, initSegmentUrl: 'https://cdn.example.com/vod/main.mp4', initSegmentByteRange: null },
    { periodIndex: 1, initSegmentUrl: 'https://cdn.example.com/vod/ad.mp4', initSegmentByteRange: null }
  ]);
  assert.deepEqual(plan.mediaPlaylist.segments.map((s) => s.periodIndex), [0, 1]);
  assert.deepEqual(plan.audioPlaylist.periodInits.map((entry) => entry.periodIndex), [0, 1]);
  assert.deepEqual(plan.audioPlaylist.segments.map((s) => s.periodIndex), [0, 1]);
});
