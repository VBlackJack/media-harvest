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
import { buildIsoBox, parseIsoBoxes } from '../src/shared/fmp4_muxer.js';
import { buildEbmlElement, encodeEbmlId, parseEbmlElements, readUintPayload } from '../src/shared/webm_muxer.js';
import { buildMseAnimatedSource, extractVideoCodecMime } from '../src/shared/mse_animated_source.js';

const UNAVAILABLE = { message: 'ANIMATED_SOURCE_UNAVAILABLE' };
const DRM = { message: 'DRM_PROTECTED' };
const KEY_FLAGS = 0x02000000;
const NON_SYNC_FLAGS = 0x00010000;
const EPSILON = 1e-9;

/* ------------------------------------------------------------ byte helpers */

function u32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function u64(value) {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(value / 0x100000000), false);
  view.setUint32(4, value % 0x100000000, false);
  return out;
}

function ascii(text) {
  return new Uint8Array([...text].map((ch) => ch.charCodeAt(0)));
}

function zeros(length) {
  return new Uint8Array(length);
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

function fullBox(type, version, flags, fields) {
  const header = new Uint8Array([version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return buildIsoBox(type, [header, ...fields]);
}

function assertValidResult(result) {
  assert.ok(Number.isFinite(result.spanSec) && result.spanSec > 0, `spanSec ${result.spanSec}`);
  assert.ok(Number.isFinite(result.startOffsetSec) && result.startOffsetSec >= 0, `startOffsetSec ${result.startOffsetSec}`);
  assert.ok(result.parts.length > 0);
  for (const part of result.parts) {
    assert.ok(part instanceof Uint8Array);
  }
}

function splitAt(bytes, offsets) {
  const chunks = [];
  let previous = 0;
  for (const offset of offsets) {
    chunks.push(bytes.slice(previous, offset));
    previous = offset;
  }
  chunks.push(bytes.slice(previous));
  return chunks;
}

/* ------------------------------------------------------------ fMP4 fixtures */

function makeFtyp() {
  return buildIsoBox('ftyp', [ascii('isom'), u32(0), ascii('isomiso6')]);
}

function makeMvhd(version) {
  return version === 1
    ? fullBox('mvhd', 1, 0, [u64(1), u64(2), u32(1000), u64(600000), zeros(80)])
    : fullBox('mvhd', 0, 0, [u32(1), u32(2), u32(1000), u32(600000), zeros(80)]);
}

function makeTrak({ trackId, handler, timescale = 1000, entryType, withSinf = false, version = 0, withEdts = true }) {
  const tkhd = version === 1
    ? fullBox('tkhd', 1, 3, [u64(1), u64(2), u32(trackId), u32(0), u64(600000), zeros(60)])
    : fullBox('tkhd', 0, 3, [u32(1), u32(2), u32(trackId), u32(0), u32(600000), zeros(60)]);
  const mdhd = version === 1
    ? fullBox('mdhd', 1, 0, [u64(1), u64(2), u32(timescale), u64(600000), u32(0)])
    : fullBox('mdhd', 0, 0, [u32(1), u32(2), u32(timescale), u32(600000), u32(0)]);
  const hdlr = fullBox('hdlr', 0, 0, [u32(0), ascii(handler), zeros(12), new Uint8Array([0])]);
  const entryFixed = handler === 'vide' ? zeros(78) : zeros(28);
  const sinf = withSinf ? [buildIsoBox('sinf', [buildIsoBox('frma', [ascii('avc1')])])] : [];
  const sampleEntry = buildIsoBox(entryType, [entryFixed, ...sinf]);
  const stsd = fullBox('stsd', 0, 0, [u32(1), sampleEntry]);
  const minf = buildIsoBox('minf', [buildIsoBox('stbl', [stsd])]);
  const mdia = buildIsoBox('mdia', [mdhd, hdlr, minf]);
  const edts = buildIsoBox('edts', [fullBox('elst', 0, 0, [u32(1), u32(600000), u32(0), u32(0x00010000)])]);
  return buildIsoBox('trak', withEdts ? [tkhd, edts, mdia] : [tkhd, mdia]);
}

function makeTrex(trackId, defaultDuration = 0, defaultFlags = 0) {
  return fullBox('trex', 0, 0, [u32(trackId), u32(1), u32(defaultDuration), u32(0), u32(defaultFlags)]);
}

const VIDEO_TRACK = { trackId: 1, handler: 'vide', entryType: 'avc1' };
const AUDIO_TRACK = { trackId: 2, handler: 'soun', entryType: 'mp4a', timescale: 48000 };

function makeInit({ tracks = [VIDEO_TRACK], version = 0, trexDefaults = {} } = {}) {
  const moov = buildIsoBox('moov', [
    makeMvhd(version),
    ...tracks.map((track) => makeTrak({ version, ...track })),
    buildIsoBox('mvex', [
      fullBox('mehd', 0, 0, [u32(600000)]),
      ...tracks.map((track) => makeTrex(
        track.trackId,
        trexDefaults.duration ?? 0,
        trexDefaults.flags ?? 0
      ))
    ])
  ]);
  return concat([makeFtyp(), moov]);
}

/**
 * Builds a traf. durationMode: 'trun' (per-sample durations), 'tfhd' (tfhd default), 'trex' or 'none'.
 */
function makeTraf({
  trackId = 1,
  tfdt,
  tfdtVersion = 1,
  keyframe = true,
  sampleDurations = [500, 500],
  durationMode = 'trun',
  baseDataOffset = false,
  syncMode = 'first'
}) {
  let tfhdFlags = 0x020000;
  const tfhdFields = [u32(trackId)];
  if (baseDataOffset) {
    tfhdFlags = 0x000001;
    tfhdFields.push(u64(0));
  }
  if (durationMode === 'tfhd') {
    tfhdFlags |= 0x000008;
    tfhdFields.push(u32(sampleDurations[0]));
  }
  if (syncMode === 'tfhd') {
    tfhdFlags |= 0x000020;
    tfhdFields.push(u32(keyframe ? KEY_FLAGS : NON_SYNC_FLAGS));
  }
  const tfhd = fullBox('tfhd', 0, tfhdFlags, tfhdFields);
  const children = [tfhd];
  if (tfdt !== null && tfdt !== undefined) {
    children.push(fullBox('tfdt', tfdtVersion, 0, [tfdtVersion === 1 ? u64(tfdt) : u32(tfdt)]));
  }
  let trunFlags = 0x000001 | 0x000200;
  const sampleFlag = keyframe ? KEY_FLAGS : NON_SYNC_FLAGS;
  if (syncMode === 'first') {
    trunFlags |= 0x000004;
  }
  if (syncMode === 'sample') {
    trunFlags |= 0x000400;
  }
  if (durationMode === 'trun') {
    trunFlags |= 0x000100;
  }
  const trunFields = [u32(sampleDurations.length), u32(0)];
  if (syncMode === 'first') {
    trunFields.push(u32(sampleFlag));
  }
  sampleDurations.forEach((duration, index) => {
    if (durationMode === 'trun') {
      trunFields.push(u32(duration));
    }
    trunFields.push(u32(16));
    if (syncMode === 'sample') {
      trunFields.push(u32(index === 0 ? sampleFlag : NON_SYNC_FLAGS));
    }
  });
  children.push(fullBox('trun', 0, trunFlags, trunFields));
  return buildIsoBox('traf', children);
}

function makeFragment(trafOptions, marker = 0xaa, sequence = 1) {
  const list = Array.isArray(trafOptions) ? trafOptions : [trafOptions];
  const moof = buildIsoBox('moof', [fullBox('mfhd', 0, 0, [u32(sequence)]), ...list.map(makeTraf)]);
  const mdat = buildIsoBox('mdat', [new Uint8Array(16).fill(marker)]);
  return concat([moof, mdat]);
}

const BASE_TFDT = 120000;

function makeFmp4Stream({ keyframes = [true, true, true, true, true, true], init, trafOverrides = {} } = {}) {
  const fragments = keyframes.map((keyframe, index) => makeFragment({
    tfdt: BASE_TFDT + (index * 1000),
    keyframe,
    ...trafOverrides
  }, index, index + 1));
  return concat([init ?? makeInit(), ...fragments]);
}

function readFullBoxVersion(box) {
  return box.data[8];
}

function readDurationField(box, v0Offset, v1Offset) {
  const view = new DataView(box.data.buffer, box.data.byteOffset, box.data.byteLength);
  return readFullBoxVersion(box) === 1
    ? (view.getUint32(v1Offset) * 0x100000000) + view.getUint32(v1Offset + 4)
    : view.getUint32(v0Offset);
}

function childrenOf(box) {
  return parseIsoBoxes(box.data, 8);
}

/** Re-parses an fMP4 output into its moov and one { tfdts: Map<trackId, tfdt>, marker } per fragment. */
function parseFmp4Output(parts) {
  const bytes = concat(parts);
  const top = parseIsoBoxes(bytes);
  assert.equal(top.at(-1).end, bytes.byteLength, 'top-level boxes cover the whole output');
  const moov = top.find((box) => box.type === 'moov');
  const fragments = [];
  for (let i = 0; i < top.length; i += 1) {
    if (top[i].type !== 'moof') {
      continue;
    }
    const tfdts = new Map();
    for (const traf of childrenOf(top[i]).filter((box) => box.type === 'traf')) {
      const trafChildren = childrenOf(traf);
      const tfhd = trafChildren.find((box) => box.type === 'tfhd');
      const tfdt = trafChildren.find((box) => box.type === 'tfdt');
      const view = new DataView(tfdt.data.buffer, tfdt.data.byteOffset, tfdt.data.byteLength);
      const value = readFullBoxVersion(tfdt) === 1
        ? (view.getUint32(12) * 0x100000000) + view.getUint32(16)
        : view.getUint32(12);
      tfdts.set(new DataView(tfhd.data.buffer, tfhd.data.byteOffset).getUint32(12), value);
    }
    assert.equal(top[i + 1].type, 'mdat');
    fragments.push({ tfdts, marker: top[i + 1].data[8] });
  }
  return { top, moov, fragments };
}

/* ------------------------------------------------------------ fMP4 tests */

test('fMP4: trims to the window and rebases tfdt to zero', () => {
  const result = buildMseAnimatedSource(makeFmp4Stream(), { startSec: 0, windowSec: 2.5 });
  assertValidResult(result);
  assert.equal(result.mimeType, 'video/mp4');
  assert.equal(result.container, 'fmp4');
  const { top, fragments } = parseFmp4Output(result.parts);
  assert.deepEqual(top.slice(0, 2).map((box) => box.type), ['ftyp', 'moov']);
  assert.deepEqual(fragments.map((fragment) => fragment.tfdts.get(1)), [0, 1000, 2000]);
  assert.deepEqual(fragments.map((fragment) => fragment.marker), [0, 1, 2]);
  assert.equal(result.startOffsetSec, 0);
  assert.ok(Math.abs(result.spanSec - 3) < EPSILON);
});

test('fMP4: init drops edts and mehd and zeroes mvhd/tkhd/mdhd durations with consistent sizes', () => {
  for (const version of [0, 1]) {
    const stream = makeFmp4Stream({ init: makeInit({ version }) });
    const result = buildMseAnimatedSource(stream, { windowSec: 10 });
    assertValidResult(result);
    const { moov } = parseFmp4Output(result.parts);
    const moovChildren = childrenOf(moov);
    assert.equal(moovChildren.at(-1).end, moov.data.byteLength, 'moov children fill moov exactly');
    const mvhd = moovChildren.find((box) => box.type === 'mvhd');
    assert.equal(readDurationField(mvhd, 24, 32), 0);
    const trak = moovChildren.find((box) => box.type === 'trak');
    const trakChildren = childrenOf(trak);
    assert.deepEqual(trakChildren.map((box) => box.type), ['tkhd', 'mdia']);
    assert.equal(readDurationField(trakChildren[0], 28, 36), 0);
    const mdhd = childrenOf(trakChildren[1]).find((box) => box.type === 'mdhd');
    assert.equal(readDurationField(mdhd, 24, 32), 0);
    const mdhdView = new DataView(mdhd.data.buffer, mdhd.data.byteOffset, mdhd.data.byteLength);
    assert.equal(mdhdView.getUint32(version === 1 ? 28 : 20), 1000, 'timescale kept');
    const mvex = moovChildren.find((box) => box.type === 'mvex');
    assert.deepEqual(childrenOf(mvex).map((box) => box.type), ['trex']);
    const hdlr = childrenOf(trakChildren[1]).find((box) => box.type === 'hdlr');
    assert.equal(String.fromCharCode(...hdlr.data.subarray(16, 20)), 'vide');
  }
});

test('fMP4: startSec inside a fragment gives the offset from the kept start', () => {
  const result = buildMseAnimatedSource(makeFmp4Stream(), { startSec: 2.4, windowSec: 2 });
  assertValidResult(result);
  const { fragments } = parseFmp4Output(result.parts);
  assert.deepEqual(fragments.map((fragment) => fragment.marker), [2, 3, 4]);
  assert.deepEqual(fragments.map((fragment) => fragment.tfdts.get(1)), [0, 1000, 2000]);
  assert.ok(Math.abs(result.startOffsetSec - 0.4) < EPSILON);
  assert.ok(Math.abs(result.spanSec - 3) < EPSILON);
});

test('fMP4: walks back to the nearest fragment starting on a sync sample', () => {
  const keyframes = [true, false, true, false, false, true];
  const result = buildMseAnimatedSource(makeFmp4Stream({ keyframes }), { startSec: 4.2, windowSec: 1 });
  assertValidResult(result);
  const { fragments } = parseFmp4Output(result.parts);
  assert.deepEqual(fragments.map((fragment) => fragment.marker), [2, 3, 4, 5]);
  assert.equal(fragments[0].tfdts.get(1), 0);
  assert.ok(Math.abs(result.startOffsetSec - 2.2) < EPSILON);
  assert.ok(Math.abs(result.spanSec - 4) < EPSILON);
});

test('fMP4: sync state is read from per-sample flags, tfhd defaults and trex defaults', () => {
  const keyframes = [true, false, true, false, false, true];
  for (const syncMode of ['sample', 'tfhd']) {
    const stream = makeFmp4Stream({ keyframes, trafOverrides: { syncMode } });
    const { fragments } = parseFmp4Output(buildMseAnimatedSource(stream, { startSec: 4.2, windowSec: 1 }).parts);
    assert.equal(fragments[0].marker, 2, syncMode);
  }
  const trexNonSync = makeFmp4Stream({
    init: makeInit({ trexDefaults: { flags: NON_SYNC_FLAGS } }),
    trafOverrides: { syncMode: 'none' }
  });
  const result = buildMseAnimatedSource(trexNonSync, { startSec: 4.2, windowSec: 1 });
  assertValidResult(result);
  const { fragments } = parseFmp4Output(result.parts);
  assert.equal(fragments[0].marker, 0, 'no sync fragment at all: keep from the earliest');
  assert.ok(Math.abs(result.startOffsetSec - 4.2) < EPSILON);
});

test('fMP4: sorts out-of-order fragments and drops exact duplicates (first copy wins)', () => {
  const order = [0, 2, 1, 1, 3, 5, 4];
  const fragments = order.map((index, position) => makeFragment(
    { tfdt: BASE_TFDT + (index * 1000) },
    position === 3 ? 0xee : index
  ));
  const result = buildMseAnimatedSource(concat([makeInit(), ...fragments]), { windowSec: 10 });
  assertValidResult(result);
  const parsed = parseFmp4Output(result.parts);
  assert.deepEqual(parsed.fragments.map((fragment) => fragment.tfdts.get(1)), [0, 1000, 2000, 3000, 4000, 5000]);
  assert.deepEqual(parsed.fragments.map((fragment) => fragment.marker), [0, 1, 2, 3, 4, 5]);
  assert.ok(Math.abs(result.spanSec - 6) < EPSILON);
});

test('fMP4: an ABR re-init (new ftyp/moov) ends the kept media', () => {
  const first = makeFmp4Stream({ keyframes: [true, true, true] });
  const second = concat([
    makeInit({ version: 1 }),
    ...[3, 4, 5].map((index) => makeFragment({ tfdt: BASE_TFDT + (index * 1000) }, index, index + 1))
  ]);
  const result = buildMseAnimatedSource(concat([first, second]), { windowSec: 10 });
  assertValidResult(result);
  const { top, fragments } = parseFmp4Output(result.parts);
  assert.equal(top.filter((box) => box.type === 'moov').length, 1);
  assert.equal(fragments.length, 3);
  assert.ok(Math.abs(result.spanSec - 3) < EPSILON);
});

test('fMP4: a byte-identical init re-append before the first fragment is skipped', () => {
  const init = makeInit();
  const fragments = [0, 1, 2].map((index) => makeFragment({ tfdt: BASE_TFDT + (index * 1000) }, index, index + 1));
  const result = buildMseAnimatedSource(concat([init, init, ...fragments]), { windowSec: 10 });
  assertValidResult(result);
  const { top, fragments: parsed } = parseFmp4Output(result.parts);
  assert.equal(top.filter((box) => box.type === 'moov').length, 1);
  assert.equal(top.filter((box) => box.type === 'ftyp').length, 1);
  assert.deepEqual(parsed.map((fragment) => fragment.marker), [0, 1, 2]);
  assert.ok(Math.abs(result.spanSec - 3) < EPSILON);
});

test('fMP4: a byte-identical init re-append between fragments keeps the run going', () => {
  const init = makeInit();
  const fragments = [0, 1, 2, 3, 4, 5].map((index) => makeFragment(
    { tfdt: BASE_TFDT + (index * 1000) },
    index,
    index + 1
  ));
  const stream = concat([init, ...fragments.slice(0, 2), init, ...fragments.slice(2, 4), init, ...fragments.slice(4)]);
  const result = buildMseAnimatedSource(stream, { windowSec: 10 });
  assertValidResult(result);
  const { top, fragments: parsed } = parseFmp4Output(result.parts);
  assert.equal(top.filter((box) => box.type === 'moov').length, 1);
  assert.deepEqual(parsed.map((fragment) => fragment.marker), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(parsed.map((fragment) => fragment.tfdts.get(1)), [0, 1000, 2000, 3000, 4000, 5000]);
  assert.ok(Math.abs(result.spanSec - 6) < EPSILON);

  const withSwitch = concat([init, ...fragments.slice(0, 2), init, fragments[2], makeInit({ version: 1 }), ...fragments.slice(3)]);
  const cut = buildMseAnimatedSource(withSwitch, { windowSec: 10 });
  assert.deepEqual(parseFmp4Output(cut.parts).fragments.map((fragment) => fragment.marker), [0, 1, 2], 'a different moov still cuts');
});

test('fMP4: input split across chunks at arbitrary offsets gives the same output', () => {
  const stream = makeFmp4Stream();
  const whole = concat(buildMseAnimatedSource(stream, { startSec: 1.5, windowSec: 2 }).parts);
  const offsets = [1, 7, 13, 100, 101, 333, stream.byteLength - 3];
  const chunks = splitAt(stream, offsets).map((chunk, index) => (index % 2 === 0 ? chunk.buffer : chunk));
  const split = buildMseAnimatedSource(chunks, { startSec: 1.5, windowSec: 2 });
  assertValidResult(split);
  assert.deepEqual(concat(split.parts), whole);
  const single = buildMseAnimatedSource(stream.buffer, { startSec: 1.5, windowSec: 2 });
  assert.deepEqual(concat(single.parts), whole);
});

test('fMP4: muxed init keeps every track and rebases each traf on its own track', () => {
  const init = makeInit({ tracks: [VIDEO_TRACK, AUDIO_TRACK] });
  const fragments = [0, 1, 2, 3].map((index) => makeFragment([
    { trackId: 1, tfdt: BASE_TFDT + (index * 1000) },
    { trackId: 2, tfdt: 5760000 + (index * 48000), sampleDurations: [48000] }
  ], index));
  const result = buildMseAnimatedSource(concat([init, ...fragments]), { startSec: 2, windowSec: 1 });
  assertValidResult(result);
  const parsed = parseFmp4Output(result.parts);
  assert.equal(childrenOf(parsed.moov).filter((box) => box.type === 'trak').length, 2);
  assert.equal(parsed.fragments.length, 1);
  assert.equal(parsed.fragments[0].marker, 2);
  assert.equal(parsed.fragments[0].tfdts.get(1), 0);
  assert.equal(parsed.fragments[0].tfdts.get(2), 0);
  assert.equal(result.startOffsetSec, 0);
  assert.ok(Math.abs(result.spanSec - 1) < EPSILON);
});

test('fMP4: durations from tfhd and trex defaults, tfdt version 0', () => {
  const tfhdStream = makeFmp4Stream({ trafOverrides: { durationMode: 'tfhd', tfdtVersion: 0 } });
  const tfhdResult = buildMseAnimatedSource(tfhdStream, { windowSec: 10 });
  assertValidResult(tfhdResult);
  assert.deepEqual(parseFmp4Output(tfhdResult.parts).fragments.map((f) => f.tfdts.get(1)), [0, 1000, 2000, 3000, 4000, 5000]);
  assert.ok(Math.abs(tfhdResult.spanSec - 6) < EPSILON);

  const trexStream = makeFmp4Stream({
    init: makeInit({ trexDefaults: { duration: 500 } }),
    trafOverrides: { durationMode: 'trex' }
  });
  const trexResult = buildMseAnimatedSource(trexStream, { startSec: 5.5, windowSec: 10 });
  assertValidResult(trexResult);
  assert.ok(Math.abs(trexResult.spanSec - 1) < EPSILON);
  assert.ok(Math.abs(trexResult.startOffsetSec - 0.5) < EPSILON);
});

test('fMP4: unknown durations fall back to the spacing between fragments', () => {
  const stream = makeFmp4Stream({ trafOverrides: { durationMode: 'none' } });
  const result = buildMseAnimatedSource(stream, { windowSec: 10 });
  assertValidResult(result);
  assert.ok(Math.abs(result.spanSec - 6) < EPSILON);
});

test('fMP4: a missing tfdt keeps every fragment as-is', () => {
  const init = makeInit();
  const missingTfdt = [0, 1, 2].map((index) => makeFragment({
    tfdt: index === 1 ? null : BASE_TFDT + (index * 1000)
  }, index));
  const result = buildMseAnimatedSource(concat([init, ...missingTfdt]), { startSec: 2, windowSec: 1 });
  assertValidResult(result);
  assert.equal(result.parts.length, 2 + missingTfdt.length);
  missingTfdt.forEach((fragment, index) => assert.deepEqual(result.parts[2 + index], fragment));
  assert.ok(Math.abs(result.spanSec - 3) < EPSILON);
  assert.equal(result.startOffsetSec, 2);
  const outTop = parseIsoBoxes(concat(result.parts));
  assert.deepEqual(outTop.map((box) => box.type), ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat']);
  assert.ok(!childrenOf(outTop[1]).some((box) => box.type === 'mvex' && childrenOf(box).some((c) => c.type === 'mehd')));

  const noDurations = [0, 1].map((index) => makeFragment({ tfdt: null, durationMode: 'none' }, index));
  const fallback = buildMseAnimatedSource(concat([init, ...noDurations]), { windowSec: 4 });
  assertValidResult(fallback);
  assert.deepEqual(fallback.parts.slice(2), noDurations);
  assert.equal(fallback.spanSec, 4, 'no durations: spanSec is the window');
});

test('fMP4: a base-data-offset is ANIMATED_SOURCE_UNAVAILABLE (absolute offsets cannot survive the rebuild)', () => {
  const init = makeInit();
  const baseOffset = [0, 1].map((index) => makeFragment({
    tfdt: BASE_TFDT + (index * 1000),
    baseDataOffset: true,
    durationMode: 'none'
  }, index));
  assert.throws(() => buildMseAnimatedSource(concat([init, ...baseOffset]), { windowSec: 4 }), UNAVAILABLE);
  const missingTfdt = [0, 1].map((index) => makeFragment({ tfdt: null, baseDataOffset: true }, index));
  assert.throws(() => buildMseAnimatedSource(concat([init, ...missingTfdt]), { windowSec: 4 }), UNAVAILABLE);
  const oneTraf = [
    makeFragment({ tfdt: BASE_TFDT }, 0),
    makeFragment({ tfdt: BASE_TFDT + 1000, baseDataOffset: true }, 1)
  ];
  assert.throws(() => buildMseAnimatedSource(concat([init, ...oneTraf]), { windowSec: 4 }), UNAVAILABLE);
});

test('fMP4: a truncated trailing fragment is dropped, complete ones are kept', () => {
  const stream = makeFmp4Stream({ keyframes: [true, true, true] });
  const result = buildMseAnimatedSource(stream.subarray(0, stream.byteLength - 5), { windowSec: 10 });
  assertValidResult(result);
  assert.equal(parseFmp4Output(result.parts).fragments.length, 2);
  assert.ok(Math.abs(result.spanSec - 2) < EPSILON);
});

test('fMP4: audio-only, malformed and out-of-range inputs are ANIMATED_SOURCE_UNAVAILABLE', () => {
  const audioOnly = concat([
    makeInit({ tracks: [AUDIO_TRACK] }),
    makeFragment({ trackId: 2, tfdt: 0, sampleDurations: [48000] })
  ]);
  assert.throws(() => buildMseAnimatedSource(audioOnly, { windowSec: 5 }), UNAVAILABLE);

  const stream = makeFmp4Stream();
  const init = makeInit();
  const size0 = concat([u32(0), ascii('moov'), init]);
  const size1 = concat([u32(1), ascii('moov'), u64(init.byteLength + 16), init]);
  const cases = [
    new ArrayBuffer(0),
    new Uint8Array(0),
    [],
    [new Uint8Array(0), new ArrayBuffer(0)],
    new Uint8Array(64).fill(0x41),
    new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    stream.subarray(0, init.byteLength - 10),
    init,
    size0,
    size1,
    'not bytes',
    null,
    [42]
  ];
  for (const input of cases) {
    assert.throws(() => buildMseAnimatedSource(input, { windowSec: 5 }), UNAVAILABLE);
  }
  assert.throws(() => buildMseAnimatedSource(stream, { startSec: 6, windowSec: 5 }), UNAVAILABLE);
  assert.throws(() => buildMseAnimatedSource(stream, { startSec: 60, windowSec: 5 }), UNAVAILABLE);
});

test('fMP4: an encrypted video track is DRM_PROTECTED', () => {
  const encv = makeFmp4Stream({ init: makeInit({ tracks: [{ ...VIDEO_TRACK, entryType: 'encv', withSinf: true }] }) });
  assert.throws(() => buildMseAnimatedSource(encv, { windowSec: 5 }), DRM);
  const encvNoSinf = makeFmp4Stream({ init: makeInit({ tracks: [{ ...VIDEO_TRACK, entryType: 'encv' }] }) });
  assert.throws(() => buildMseAnimatedSource(encvNoSinf, { windowSec: 5 }), DRM);
  const sinf = makeFmp4Stream({ init: makeInit({ tracks: [{ ...VIDEO_TRACK, withSinf: true }] }) });
  assert.throws(() => buildMseAnimatedSource(sinf, { windowSec: 5 }), DRM);
});

test('fMP4: a missing or invalid window keeps everything from the start with a finite span', () => {
  for (const options of [{}, { windowSec: 0 }, { windowSec: -1 }, { windowSec: Number.NaN }, { startSec: -3 }]) {
    const result = buildMseAnimatedSource(makeFmp4Stream(), options);
    assertValidResult(result);
    assert.equal(parseFmp4Output(result.parts).fragments.length, 6);
    assert.ok(Math.abs(result.spanSec - 6) < EPSILON);
  }
});

/* ------------------------------------------------------------ WebM fixtures */

const UNKNOWN_SIZE_8 = new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const UNKNOWN_SIZE_1 = new Uint8Array([0xff]);

function uintBytes(value) {
  if (value === 0) {
    return new Uint8Array([0]);
  }
  const out = [];
  let rem = value;
  while (rem > 0) {
    out.unshift(rem % 256);
    rem = Math.floor(rem / 256);
  }
  return new Uint8Array(out);
}

function float64(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value, false);
  return out;
}

function unknownSizeElement(id, sizeBytes, children) {
  return concat([encodeEbmlId(id), sizeBytes, ...children]);
}

function makeSimpleBlock(track, relative, keyframe, payload = 0x11) {
  const header = new Uint8Array(4);
  header[0] = 0x80 | track;
  new DataView(header.buffer).setInt16(1, relative, false);
  header[3] = keyframe ? 0x80 : 0x00;
  return buildEbmlElement(0xa3, [header, new Uint8Array([payload, payload])]);
}

function makeBlockGroup(track, relative, withReference, payload = 0x22) {
  const header = new Uint8Array(4);
  header[0] = 0x80 | track;
  new DataView(header.buffer).setInt16(1, relative, false);
  const children = [buildEbmlElement(0xa1, [header, new Uint8Array([payload])])];
  if (withReference) {
    children.push(buildEbmlElement(0xfb, [new Uint8Array([0xfe])]));
  }
  return buildEbmlElement(0xa0, children);
}

const BLOCK_RELATIVES = [0, 250, 500, 750];

function makeClusterChildren(timestamp, { keyframe = true, payload = 0x11, firstBlock, unitsPerMs = 1 } = {}) {
  const blocks = BLOCK_RELATIVES.map((relative, index) => (
    index === 0 && firstBlock
      ? firstBlock
      : makeSimpleBlock(1, relative * unitsPerMs, index === 0 && keyframe, payload)
  ));
  return [buildEbmlElement(0xe7, [uintBytes(timestamp)]), ...blocks];
}

function makeCluster(timestamp, options = {}) {
  const children = makeClusterChildren(timestamp, options);
  return options.unknownSize
    ? unknownSizeElement(0x1f43b675, UNKNOWN_SIZE_1, children)
    : buildEbmlElement(0x1f43b675, children);
}

function makeEbmlHeader() {
  return buildEbmlElement(0x1a45dfa3, [
    buildEbmlElement(0x4286, [new Uint8Array([1])]),
    buildEbmlElement(0x4282, [ascii('webm')])
  ]);
}

function makeTracks({ trackType = 1, encrypted = false, codec } = {}) {
  const fields = [
    buildEbmlElement(0xd7, [new Uint8Array([1])]),
    buildEbmlElement(0x83, [new Uint8Array([trackType])]),
    buildEbmlElement(0x86, [ascii(codec ?? (trackType === 1 ? 'V_VP8' : 'A_OPUS'))])
  ];
  if (encrypted) {
    fields.push(buildEbmlElement(0x6d80, [buildEbmlElement(0x6240, [buildEbmlElement(0x5031, [new Uint8Array([0])])])]));
  }
  return buildEbmlElement(0x1654ae6b, [buildEbmlElement(0xae, fields)]);
}

const WEBM_BASE_TIMESTAMP = 5000;

/**
 * Builds a WebM capture. clusterOptions[i] feeds makeCluster for cluster i (1 s apart from 5000 ms).
 */
function makeWebmStream({
  clusterOptions = [{}, {}, {}, {}, {}, {}],
  unknownSegment = false,
  unknownClusters = false,
  timestampScale = 1000000,
  tracks = makeTracks(),
  extraHead = [],
  extraTail = [],
  clusters
} = {}) {
  const unitsPerSecond = 1e9 / timestampScale;
  const info = buildEbmlElement(0x1549a966, [
    buildEbmlElement(0x2ad7b1, [uintBytes(timestampScale)]),
    buildEbmlElement(0x4489, [float64(600000)]),
    buildEbmlElement(0x4d80, [ascii('test')])
  ]);
  const builtClusters = clusters ?? clusterOptions.map((options, index) => makeCluster(
    (WEBM_BASE_TIMESTAMP * unitsPerSecond / 1000) + (index * unitsPerSecond),
    { unknownSize: unknownClusters, payload: index, unitsPerMs: unitsPerSecond / 1000, ...options }
  ));
  const seekHead = buildEbmlElement(0x114d9b74, [buildEbmlElement(0x4dbb, [buildEbmlElement(0x53ab, [ascii('x')])])]);
  const segmentChildren = [seekHead, ...extraHead, info, tracks, ...builtClusters, ...extraTail];
  const segment = unknownSegment
    ? unknownSizeElement(0x18538067, UNKNOWN_SIZE_8, segmentChildren)
    : buildEbmlElement(0x18538067, segmentChildren);
  return concat([makeEbmlHeader(), segment]);
}

function makeCues() {
  return buildEbmlElement(0x1c53bb6b, [buildEbmlElement(0xbb, [buildEbmlElement(0xb3, [uintBytes(0)])])]);
}

function makeTags() {
  return buildEbmlElement(0x1254c367, [buildEbmlElement(0x7373, [])]);
}

/** Re-parses a WebM output: asserts known sizes everywhere and returns its clusters. */
function parseWebmOutput(parts) {
  const bytes = concat(parts);
  const top = parseEbmlElements(bytes);
  assert.deepEqual(top.map((el) => el.id), [0x1a45dfa3, 0x18538067]);
  const segment = top[1];
  assert.equal(segment.unknownSize, false);
  assert.equal(segment.truncated, false);
  assert.equal(segment.end, bytes.byteLength);
  const children = parseEbmlElements(bytes, segment.dataStart, segment.end);
  assert.equal(children.at(-1).end, segment.end, 'segment children fill the segment');
  const info = children.find((el) => el.id === 0x1549a966);
  const infoChildren = parseEbmlElements(bytes, info.dataStart, info.end);
  const durationEls = infoChildren.filter((el) => el.id === 0x4489);
  assert.equal(durationEls.length, 1);
  const duration = new DataView(durationEls[0].data.buffer, durationEls[0].data.byteOffset, 8).getFloat64(0, false);
  const clusters = children.filter((el) => el.id === 0x1f43b675).map((el) => {
    assert.equal(el.unknownSize, false);
    assert.equal(el.truncated, false);
    const clusterChildren = parseEbmlElements(bytes, el.dataStart, el.end);
    assert.equal(clusterChildren[0].id, 0xe7, 'Timestamp first');
    return {
      timestamp: readUintPayload(clusterChildren[0].data, 0, clusterChildren[0].data.byteLength),
      blocks: clusterChildren.filter((c) => c.id === 0xa3 || c.id === 0xa0).length,
      childCount: clusterChildren.length,
      payload: clusterChildren.find((c) => c.id === 0xa3)?.data.at(-1)
    };
  });
  return { ids: children.map((el) => el.id), duration, clusters, infoChildren };
}

/* ------------------------------------------------------------ WebM tests */

test('WebM: trims to the window, rebases Timestamps and rewrites Duration', () => {
  const result = buildMseAnimatedSource(makeWebmStream(), { startSec: 0, windowSec: 2.5 });
  assertValidResult(result);
  assert.equal(result.mimeType, 'video/webm');
  assert.equal(result.container, 'webm');
  const parsed = parseWebmOutput(result.parts);
  assert.deepEqual(parsed.ids, [0x1549a966, 0x1654ae6b, 0x1f43b675, 0x1f43b675, 0x1f43b675]);
  assert.deepEqual(parsed.clusters.map((c) => c.timestamp), [0, 1000, 2000]);
  assert.deepEqual(parsed.clusters.map((c) => c.payload), [0, 1, 2]);
  assert.ok(Math.abs(result.spanSec - 3) < EPSILON);
  assert.ok(Math.abs(parsed.duration - 3000) < 1e-6);
  assert.equal(result.startOffsetSec, 0);
  assert.ok(parsed.infoChildren.some((el) => el.id === 0x4d80), 'other Info children kept');
});

test('WebM: drops SeekHead, Cues, Tags and Void', () => {
  const stream = makeWebmStream({
    extraHead: [buildEbmlElement(0xec, [zeros(4)])],
    extraTail: [makeCues(), makeTags()]
  });
  const result = buildMseAnimatedSource(stream, { windowSec: 10 });
  assertValidResult(result);
  const parsed = parseWebmOutput(result.parts);
  assert.deepEqual(parsed.ids.slice(0, 2), [0x1549a966, 0x1654ae6b]);
  assert.equal(parsed.ids.length, 8);
  assert.ok(parsed.ids.slice(2).every((id) => id === 0x1f43b675));
  assert.ok(Math.abs(result.spanSec - 6) < EPSILON);
});

test('WebM: startSec inside a cluster gives the offset from the kept start', () => {
  const result = buildMseAnimatedSource(makeWebmStream(), { startSec: 2.4, windowSec: 2 });
  assertValidResult(result);
  const parsed = parseWebmOutput(result.parts);
  assert.deepEqual(parsed.clusters.map((c) => c.payload), [2, 3, 4]);
  assert.deepEqual(parsed.clusters.map((c) => c.timestamp), [0, 1000, 2000]);
  assert.ok(Math.abs(result.startOffsetSec - 0.4) < EPSILON);
  assert.ok(Math.abs(result.spanSec - 3) < EPSILON);
});

test('WebM: walks back to the nearest cluster starting on a keyframe (SimpleBlock or BlockGroup)', () => {
  const clusterOptions = [
    {},
    { keyframe: false },
    { firstBlock: makeBlockGroup(1, 0, false) },
    { firstBlock: makeBlockGroup(1, 0, true) },
    { keyframe: false },
    {}
  ];
  const result = buildMseAnimatedSource(makeWebmStream({ clusterOptions }), { startSec: 4.2, windowSec: 1 });
  assertValidResult(result);
  const parsed = parseWebmOutput(result.parts);
  assert.deepEqual(parsed.clusters.map((c) => c.timestamp), [0, 1000, 2000, 3000]);
  assert.ok(Math.abs(result.startOffsetSec - 2.2) < EPSILON);
  assert.ok(Math.abs(result.spanSec - 4) < EPSILON);

  const noKey = makeWebmStream({ clusterOptions: clusterOptions.map(() => ({ keyframe: false })) });
  const earliest = buildMseAnimatedSource(noKey, { startSec: 4.2, windowSec: 1 });
  assert.equal(parseWebmOutput(earliest.parts).clusters.length, 6);
  assert.ok(Math.abs(earliest.startOffsetSec - 4.2) < EPSILON);
});

test('WebM: sorts out-of-order clusters and drops exact duplicates (first copy wins)', () => {
  const order = [0, 2, 1, 1, 3, 5, 4];
  const clusters = order.map((index, position) => makeCluster(
    WEBM_BASE_TIMESTAMP + (index * 1000),
    { payload: position === 3 ? 0xee : index }
  ));
  const result = buildMseAnimatedSource(makeWebmStream({ clusters }), { windowSec: 10 });
  assertValidResult(result);
  const parsed = parseWebmOutput(result.parts);
  assert.deepEqual(parsed.clusters.map((c) => c.timestamp), [0, 1000, 2000, 3000, 4000, 5000]);
  assert.deepEqual(parsed.clusters.map((c) => c.payload), [0, 1, 2, 3, 4, 5]);
});

test('WebM: unknown-size Segment and Clusters are split per Cluster and rebuilt with known sizes', () => {
  const stream = makeWebmStream({ unknownSegment: true, unknownClusters: true, extraTail: [makeCues()] });
  const result = buildMseAnimatedSource(stream, { windowSec: 10 });
  assertValidResult(result);
  const parsed = parseWebmOutput(result.parts);
  assert.equal(parsed.clusters.length, 6);
  assert.deepEqual(parsed.clusters.map((c) => c.blocks), [4, 4, 4, 4, 4, 4]);
  assert.deepEqual(parsed.clusters.map((c) => c.childCount), [5, 5, 5, 5, 5, 5], 'Cues not swallowed by the last Cluster');
  assert.deepEqual(parsed.clusters.map((c) => c.timestamp), [0, 1000, 2000, 3000, 4000, 5000]);
  assert.ok(!parsed.ids.includes(0x1c53bb6b), 'Cues dropped');
  assert.ok(Math.abs(result.spanSec - 6) < EPSILON);

  const trimmed = buildMseAnimatedSource(stream, { startSec: 3, windowSec: 1.5 });
  assertValidResult(trimmed);
  const trimmedParsed = parseWebmOutput(trimmed.parts);
  assert.deepEqual(trimmedParsed.clusters.map((c) => c.payload), [3, 4]);
  assert.ok(Math.abs(trimmed.spanSec - 2) < EPSILON);
});

test('WebM: a truncated unknown-size last Cluster keeps only its complete blocks', () => {
  const stream = makeWebmStream({ unknownSegment: true, unknownClusters: true, clusterOptions: [{}, {}, {}] });
  const cut = stream.subarray(0, stream.byteLength - 3);
  const result = buildMseAnimatedSource(cut, { windowSec: 10 });
  assertValidResult(result);
  const parsed = parseWebmOutput(result.parts);
  assert.deepEqual(parsed.clusters.map((c) => c.blocks), [4, 4, 3]);
  assert.ok(Math.abs(result.spanSec - 2.75) < EPSILON);

  const knownCut = makeWebmStream({ clusterOptions: [{}, {}, {}] });
  const knownResult = buildMseAnimatedSource(knownCut.subarray(0, knownCut.byteLength - 3), { windowSec: 10 });
  assert.deepEqual(parseWebmOutput(knownResult.parts).clusters.map((c) => c.blocks), [4, 4, 3]);
});

test('WebM: a second EBML header (ABR re-init) ends the kept media', () => {
  for (const unknownSegment of [true, false]) {
    const first = makeWebmStream({ unknownSegment, unknownClusters: unknownSegment, clusterOptions: [{}, {}, {}] });
    const second = makeWebmStream({
      unknownSegment,
      tracks: makeTracks({ codec: 'V_VP9' }),
      clusters: [3, 4, 5, 6].map((index) => makeCluster(WEBM_BASE_TIMESTAMP + (index * 1000), { payload: index }))
    });
    const result = buildMseAnimatedSource(concat([first, second]), { windowSec: 10 });
    assertValidResult(result);
    assert.equal(parseWebmOutput(result.parts).clusters.length, 3, `unknownSegment=${unknownSegment}`);
  }
  const first = makeWebmStream({ clusterOptions: [{}, {}, {}] });
  const otherScale = makeWebmStream({ timestampScale: 100000, clusterOptions: [{}, {}, {}, {}] });
  const result = buildMseAnimatedSource(concat([first, otherScale]), { windowSec: 10 });
  assert.equal(parseWebmOutput(result.parts).clusters.length, 3, 'a different TimestampScale cuts too');
});

test('WebM: a byte-identical init re-append (same Tracks) keeps the run going', () => {
  const clustersFor = (indexes, unknownSize) => indexes.map((index) => makeCluster(
    WEBM_BASE_TIMESTAMP + (index * 1000),
    { payload: index, unknownSize }
  ));
  for (const unknownSegment of [true, false]) {
    const label = `unknownSegment=${unknownSegment}`;
    const run = (indexes) => makeWebmStream({ unknownSegment, clusters: clustersFor(indexes, unknownSegment) });

    const beforeFirst = buildMseAnimatedSource(concat([run([]), run([0, 1, 2])]), { windowSec: 10 });
    assertValidResult(beforeFirst);
    const beforeParsed = parseWebmOutput(beforeFirst.parts);
    assert.deepEqual(beforeParsed.clusters.map((c) => c.payload), [0, 1, 2], label);
    assert.ok(Math.abs(beforeFirst.spanSec - 3) < EPSILON, label);

    const between = buildMseAnimatedSource(concat([run([0, 1]), run([2, 3]), run([4, 5])]), { windowSec: 10 });
    assertValidResult(between);
    const betweenParsed = parseWebmOutput(between.parts);
    assert.deepEqual(betweenParsed.clusters.map((c) => c.payload), [0, 1, 2, 3, 4, 5], label);
    assert.deepEqual(betweenParsed.clusters.map((c) => c.timestamp), [0, 1000, 2000, 3000, 4000, 5000], label);
    assert.ok(Math.abs(between.spanSec - 6) < EPSILON, label);

    const switched = makeWebmStream({
      unknownSegment,
      tracks: makeTracks({ codec: 'V_VP9' }),
      clusters: clustersFor([4, 5], unknownSegment)
    });
    const cut = buildMseAnimatedSource(concat([run([0, 1]), run([2, 3]), switched]), { windowSec: 10 });
    assert.deepEqual(parseWebmOutput(cut.parts).clusters.map((c) => c.payload), [0, 1, 2, 3], `${label}: different Tracks cut`);
  }
});

test('WebM: input split across chunks at arbitrary offsets gives the same output', () => {
  const stream = makeWebmStream({ unknownSegment: true, unknownClusters: true });
  const whole = concat(buildMseAnimatedSource(stream, { startSec: 1.5, windowSec: 2 }).parts);
  const chunks = splitAt(stream, [2, 5, 31, 64, 65, 200, stream.byteLength - 1]);
  const split = buildMseAnimatedSource(chunks, { startSec: 1.5, windowSec: 2 });
  assertValidResult(split);
  assert.deepEqual(concat(split.parts), whole);
});

test('WebM: Duration and span follow a non-default TimestampScale', () => {
  const result = buildMseAnimatedSource(makeWebmStream({ timestampScale: 100000 }), { startSec: 1, windowSec: 2 });
  assertValidResult(result);
  const parsed = parseWebmOutput(result.parts);
  assert.deepEqual(parsed.clusters.map((c) => c.timestamp), [0, 10000]);
  assert.ok(Math.abs(result.spanSec - 2) < EPSILON);
  assert.ok(Math.abs(parsed.duration - 20000) < 1e-6);
});

test('WebM: a single-block cluster uses the fallback frame duration', () => {
  const clusters = [buildEbmlElement(0x1f43b675, [
    buildEbmlElement(0xe7, [uintBytes(WEBM_BASE_TIMESTAMP)]),
    makeSimpleBlock(1, 0, true)
  ])];
  const result = buildMseAnimatedSource(makeWebmStream({ clusters }), { windowSec: 5 });
  assertValidResult(result);
  assert.ok(Math.abs(result.spanSec - LIMITS.MSE_ANIMATED_FALLBACK_FRAME_SEC) < EPSILON);
});

test('WebM: audio-only, malformed and out-of-range inputs are ANIMATED_SOURCE_UNAVAILABLE', () => {
  const audioOnly = makeWebmStream({ tracks: makeTracks({ trackType: 2 }) });
  assert.throws(() => buildMseAnimatedSource(audioOnly, { windowSec: 5 }), UNAVAILABLE);

  const ebml = makeEbmlHeader();
  const cases = [
    concat([encodeEbmlId(0x1a45dfa3), new Uint8Array([0x00, 0x00, 0x00])]),
    concat([ebml, new Uint8Array(32)]),
    concat([ebml, new Uint8Array(32).fill(0x41)]),
    ebml,
    makeWebmStream({ clusters: [] }),
    makeWebmStream().subarray(0, 60)
  ];
  for (const input of cases) {
    assert.throws(() => buildMseAnimatedSource(input, { windowSec: 5 }), UNAVAILABLE);
  }
  assert.throws(() => buildMseAnimatedSource(makeWebmStream(), { startSec: 6, windowSec: 5 }), UNAVAILABLE);
});

test('WebM: ContentEncodings on the video track is DRM_PROTECTED', () => {
  const encrypted = makeWebmStream({ tracks: makeTracks({ encrypted: true }) });
  assert.throws(() => buildMseAnimatedSource(encrypted, { windowSec: 5 }), DRM);
});

/* ------------------------------------------------------------ output ownership and scale */

test('no output part is a view into the input buffer', () => {
  const inputs = [
    makeFmp4Stream(),
    concat([makeInit(), ...[0, 1, 2].map((index) => makeFragment({ tfdt: index === 1 ? null : BASE_TFDT + (index * 1000) }, index))]),
    makeWebmStream(),
    makeWebmStream({ unknownSegment: true, unknownClusters: true })
  ];
  for (const input of inputs) {
    const result = buildMseAnimatedSource(input, { windowSec: 10 });
    assertValidResult(result);
    for (const part of result.parts) {
      assert.notEqual(part.buffer, input.buffer);
    }
  }
});

test('WebM: a capture with more blocks and clusters than the call-argument limit', () => {
  const blockCount = 200000;
  const blocks = new Array(blockCount);
  for (let i = 0; i < blockCount; i += 1) {
    blocks[i] = makeSimpleBlock(1, i % 0x8000, i === 0);
  }
  const bigCluster = buildEbmlElement(0x1f43b675, [buildEbmlElement(0xe7, [uintBytes(WEBM_BASE_TIMESTAMP)]), ...blocks]);
  const oneBig = buildMseAnimatedSource(makeWebmStream({ clusters: [bigCluster] }), { windowSec: 100 });
  assertValidResult(oneBig);
  assert.ok(Math.abs(oneBig.spanSec - 32.768) < EPSILON);

  const clusterCount = 150000;
  const clusters = new Array(clusterCount);
  for (let i = 0; i < clusterCount; i += 1) {
    clusters[i] = buildEbmlElement(0x1f43b675, [buildEbmlElement(0xe7, [uintBytes(i)]), makeSimpleBlock(1, 0, true)]);
  }
  const many = buildMseAnimatedSource(makeWebmStream({ clusters }), { windowSec: 1000 });
  assertValidResult(many);
  assert.equal(many.parts.length, 4 + clusterCount, 'EBML header, Segment header, Info, Tracks, then every Cluster');
  assert.ok(Math.abs(many.spanSec - (clusterCount / 1000)) < EPSILON, 'clusters 1 ms apart');
});

/* ------------------------------------------------------------ extractVideoCodecMime */

test('extractVideoCodecMime keeps only the video codecs', () => {
  const cases = [
    ['video/mp4; codecs="avc1.64001f,mp4a.40.2"', 'video/mp4; codecs="avc1.64001f"'],
    ['video/webm; codecs="vp9, opus"', 'video/webm; codecs="vp9"'],
    ['video/webm;codecs=vp8', 'video/webm; codecs="vp8"'],
    ['video/webm; codecs="vp09.00.10.08,opus"', 'video/webm; codecs="vp09.00.10.08"'],
    ['video/mp4; codecs="AV01.0.05M.08"', 'video/mp4; codecs="AV01.0.05M.08"'],
    ['video/mp4; CODECS="hvc1.1.6.L93.B0,ec-3"', 'video/mp4; codecs="hvc1.1.6.L93.B0"'],
    ['video/mp4; codecs="hev1.1.6.L93.B0"', 'video/mp4; codecs="hev1.1.6.L93.B0"'],
    ['video/mp4; codecs="avc3.640028"', 'video/mp4; codecs="avc3.640028"'],
    ['video/ogg; codecs="theora, vorbis"', 'video/ogg; codecs="theora"'],
    ['video/webm; codecs="vp08.00.41.08"', 'video/webm; codecs="vp08.00.41.08"'],
    ['video/mp4', 'video/mp4'],
    ['  video/webm  ', 'video/webm'],
    ['audio/webm', ''],
    ['audio/mp4; codecs="mp4a.40.2"', ''],
    ['video/mp4; codecs="mp4a.40.2"', ''],
    ['video/mp4; codecs=""', ''],
    ['', ''],
    ['   ', '']
  ];
  for (const [input, expected] of cases) {
    assert.equal(extractVideoCodecMime(input), expected, input);
  }
  for (const input of [null, undefined, 42, {}, ['video/mp4']]) {
    assert.equal(extractVideoCodecMime(input), '');
  }
});
