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

/**
 * Decode-time bookkeeping for fragmented MP4 produced from several MPEG-TS timelines.
 *
 * mux.js restarts every track at decode time 0 after an EXT-X-DISCONTINUITY, so a transmux that
 * simply concatenates the timelines overlaps in time. The helpers here read the tfdt/trun timing of
 * emitted fragments, remember where every track ended and patch the tfdt of later timelines in place
 * so the decode times keep increasing across the break. Parsing is tolerant: a box that is missing
 * or truncated is skipped, never an error.
 */

import {
  parseIsoBoxes,
  readHandlerTypeFromTrak,
  readTrackIdFromTrak
} from './fmp4_muxer.js';

/** Clock the MPEG-TS PES timestamps (and the shared timeline base) are expressed on. */
export const TS_TIMELINE_CLOCK_HZ = 90000;
export const TFDT_OVERFLOW_ERROR = 'TFDT_OVERFLOW';

const BOX_HEADER_SIZE = 8;
const FULL_BOX_VERSION_OFFSET = 8;
const FULL_BOX_FLAGS_OFFSET = 9;
const FIELD_BYTES = 4;
const UINT32_MAX = 0xffffffff;
const UINT64_MAX = 0xffffffffffffffffn;
const FLAGS_BYTE_COUNT = 3;
const BITS_PER_BYTE = 8;
const VERSION_ONE = 1;

const MDHD_V0_TIMESCALE_OFFSET = 20;
const MDHD_V1_TIMESCALE_OFFSET = 28;

const TFHD_TRACK_ID_OFFSET = 12;
const TFHD_FIRST_OPTIONAL_OFFSET = 16;
const TFHD_BASE_DATA_OFFSET_FLAG = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_FLAG = 0x000002;
const TFHD_DEFAULT_DURATION_FLAG = 0x000008;
const TFHD_BASE_DATA_OFFSET_BYTES = 8;

const TREX_TRACK_ID_OFFSET = 12;
const TREX_DEFAULT_DURATION_OFFSET = 20;
const TREX_MIN_BYTES = 24;

const TFDT_V0_MIN_BYTES = 16;
const TFDT_V1_MIN_BYTES = 20;
const TFDT_VALUE_OFFSET = 12;

const TRUN_SAMPLE_COUNT_OFFSET = 12;
const TRUN_FIRST_FIELD_OFFSET = 16;
const TRUN_MIN_BYTES = 16;
const TRUN_DATA_OFFSET_FLAG = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS_FLAG = 0x000004;
const TRUN_SAMPLE_DURATION_FLAG = 0x000100;
const TRUN_SAMPLE_SIZE_FLAG = 0x000200;
const TRUN_SAMPLE_FLAGS_FLAG = 0x000400;
const TRUN_SAMPLE_CTS_FLAG = 0x000800;

/**
 * @param {Uint8Array} bytes
 * @returns {DataView}
 */
function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * @param {DataView} view
 * @param {{ start: number }} box
 * @returns {number} The 24-bit flags of a full box.
 */
function readFlags(view, box) {
  let flags = 0;
  for (let i = 0; i < FLAGS_BYTE_COUNT; i += 1) {
    flags = (flags << BITS_PER_BYTE) | view.getUint8(box.start + FULL_BOX_FLAGS_OFFSET + i);
  }
  return flags;
}

/**
 * Calls `visit` for every traf of every top-level moof, with the traf's child boxes.
 * @param {Uint8Array} chunk
 * @param {(children: Array<{ type: string, start: number, end: number }>, view: DataView) => void} visit
 */
function forEachTraf(chunk, visit) {
  const view = viewOf(chunk);
  for (const moof of parseIsoBoxes(chunk)) {
    if (moof.type !== 'moof') {
      continue;
    }
    for (const traf of parseIsoBoxes(chunk, moof.start + BOX_HEADER_SIZE, moof.end)) {
      if (traf.type === 'traf') {
        visit(parseIsoBoxes(chunk, traf.start + BOX_HEADER_SIZE, traf.end), view);
      }
    }
  }
}

/**
 * @param {DataView} view
 * @param {{ start: number, end: number } | undefined} tfhd
 * @returns {{ trackId: number, defaultDuration: number } | null}
 */
function readTfhd(view, tfhd) {
  if (!tfhd || tfhd.end - tfhd.start < TFHD_FIRST_OPTIONAL_OFFSET) {
    return null;
  }
  const flags = readFlags(view, tfhd);
  let cursor = tfhd.start + TFHD_FIRST_OPTIONAL_OFFSET;
  if ((flags & TFHD_BASE_DATA_OFFSET_FLAG) !== 0) {
    cursor += TFHD_BASE_DATA_OFFSET_BYTES;
  }
  if ((flags & TFHD_SAMPLE_DESCRIPTION_FLAG) !== 0) {
    cursor += FIELD_BYTES;
  }
  let defaultDuration = 0;
  if ((flags & TFHD_DEFAULT_DURATION_FLAG) !== 0 && cursor + FIELD_BYTES <= tfhd.end) {
    defaultDuration = view.getUint32(cursor);
  }
  return { trackId: view.getUint32(tfhd.start + TFHD_TRACK_ID_OFFSET), defaultDuration };
}

/**
 * Sums the sample durations of one trun, falling back to the tfhd default duration.
 * @param {DataView} view
 * @param {{ start: number, end: number }} trun
 * @param {number} defaultDuration
 * @returns {number | null} Null when the trun is truncated.
 */
function readTrunDuration(view, trun, defaultDuration) {
  if (trun.end - trun.start < TRUN_MIN_BYTES) {
    return null;
  }
  const flags = readFlags(view, trun);
  const sampleCount = view.getUint32(trun.start + TRUN_SAMPLE_COUNT_OFFSET);
  if ((flags & TRUN_SAMPLE_DURATION_FLAG) === 0) {
    // Without per-sample durations the caller's default applies (tfhd, else trex, else 0).
    return defaultDuration * sampleCount;
  }
  let cursor = trun.start + TRUN_FIRST_FIELD_OFFSET;
  if ((flags & TRUN_DATA_OFFSET_FLAG) !== 0) {
    cursor += FIELD_BYTES;
  }
  if ((flags & TRUN_FIRST_SAMPLE_FLAGS_FLAG) !== 0) {
    cursor += FIELD_BYTES;
  }
  const perSampleFields = 1 +
    ((flags & TRUN_SAMPLE_SIZE_FLAG) !== 0 ? 1 : 0) +
    ((flags & TRUN_SAMPLE_FLAGS_FLAG) !== 0 ? 1 : 0) +
    ((flags & TRUN_SAMPLE_CTS_FLAG) !== 0 ? 1 : 0);
  const stride = perSampleFields * FIELD_BYTES;
  if (cursor + (sampleCount * stride) > trun.end) {
    return null;
  }
  let total = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    total += view.getUint32(cursor + (i * stride));
  }
  return total;
}

/**
 * @param {DataView} view
 * @param {{ start: number, end: number } | undefined} tfdt
 * @returns {{ position: number, version: number } | null} Where the base decode time is stored.
 */
function locateTfdtValue(view, tfdt) {
  if (!tfdt || tfdt.end - tfdt.start < TFDT_V0_MIN_BYTES) {
    return null;
  }
  const version = view.getUint8(tfdt.start + FULL_BOX_VERSION_OFFSET);
  if (version === VERSION_ONE && tfdt.end - tfdt.start < TFDT_V1_MIN_BYTES) {
    return null;
  }
  return { position: tfdt.start + TFDT_VALUE_OFFSET, version };
}

/**
 * Reads the media timescale (mdhd) of a track.
 * @param {Uint8Array} trakBytes
 * @returns {number} 0 when absent.
 */
function readTimescaleFromTrak(trakBytes) {
  const mdia = parseIsoBoxes(trakBytes, BOX_HEADER_SIZE).find((box) => box.type === 'mdia');
  if (!mdia) {
    return 0;
  }
  const mdhd = parseIsoBoxes(trakBytes, mdia.start + BOX_HEADER_SIZE, mdia.end).find((box) => box.type === 'mdhd');
  if (!mdhd) {
    return 0;
  }
  const view = viewOf(mdhd.data);
  const offset = mdhd.data[FULL_BOX_VERSION_OFFSET] === VERSION_ONE ? MDHD_V1_TIMESCALE_OFFSET : MDHD_V0_TIMESCALE_OFFSET;
  return offset + FIELD_BYTES <= mdhd.data.byteLength ? view.getUint32(offset) : 0;
}

const trackInfoCache = new WeakMap();

/**
 * Reads track id, media handler and timescale of every track of an init segment.
 * @param {Uint8Array | null | undefined} init
 * @returns {Map<number, { timescale: number, handler: string }>}
 */
export function readTrackInfo(init) {
  const info = new Map();
  if (!(init instanceof Uint8Array)) {
    return info;
  }
  const cached = trackInfoCache.get(init);
  if (cached) {
    return cached;
  }
  for (const moov of parseIsoBoxes(init)) {
    if (moov.type !== 'moov') {
      continue;
    }
    for (const trak of parseIsoBoxes(init, moov.start + BOX_HEADER_SIZE, moov.end)) {
      if (trak.type !== 'trak') {
        continue;
      }
      info.set(readTrackIdFromTrak(trak.data), {
        timescale: readTimescaleFromTrak(trak.data),
        handler: readHandlerTypeFromTrak(trak.data)
      });
    }
  }
  trackInfoCache.set(init, info);
  return info;
}

/**
 * Reads the base decode time and total duration of every traf of a media chunk. A traf without a
 * tfdt or a trun is skipped. A sample duration comes from the trun, else the tfhd default, else the
 * trex default of `trexDefaults`, else counts as 0.
 * @param {Uint8Array} chunk One or more moof/mdat pairs.
 * @param {Map<number, number>} [trexDefaults] Track id to the default_sample_duration of the init.
 * @returns {Array<{ trackId: number, baseDecodeTime: number, duration: number }>}
 */
export function readTrafTimings(chunk, trexDefaults) {
  const timings = [];
  forEachTraf(chunk, (children, view) => {
    const tfhd = readTfhd(view, children.find((box) => box.type === 'tfhd'));
    const tfdtLocation = locateTfdtValue(view, children.find((box) => box.type === 'tfdt'));
    const truns = children.filter((box) => box.type === 'trun');
    if (!tfhd || !tfdtLocation || truns.length === 0) {
      return;
    }
    const defaultDuration = tfhd.defaultDuration > 0 ? tfhd.defaultDuration : (trexDefaults?.get(tfhd.trackId) ?? 0);
    let duration = 0;
    for (const trun of truns) {
      const trunDuration = readTrunDuration(view, trun, defaultDuration);
      if (trunDuration === null) {
        return;
      }
      duration += trunDuration;
    }
    const baseDecodeTime = tfdtLocation.version === VERSION_ONE
      ? Number(view.getBigUint64(tfdtLocation.position))
      : view.getUint32(tfdtLocation.position);
    timings.push({ trackId: tfhd.trackId, baseDecodeTime, duration });
  });
  return timings;
}

/**
 * Adds a per-track offset (in each track's own timescale ticks) to the tfdt of a chunk, in place.
 * @param {Uint8Array} chunk
 * @param {Map<number, number>} offsetByTrackId
 * @throws {Error} TFDT_OVERFLOW when a version 0 tfdt cannot hold the shifted value.
 */
export function shiftChunkDecodeTimes(chunk, offsetByTrackId) {
  forEachTraf(chunk, (children, view) => {
    const tfhd = readTfhd(view, children.find((box) => box.type === 'tfhd'));
    const location = locateTfdtValue(view, children.find((box) => box.type === 'tfdt'));
    const offset = tfhd ? offsetByTrackId.get(tfhd.trackId) : 0;
    if (!tfhd || !location || !offset) {
      return;
    }
    if (location.version === VERSION_ONE) {
      view.setBigUint64(location.position, view.getBigUint64(location.position) + BigInt(offset));
      return;
    }
    const shifted = view.getUint32(location.position) + offset;
    if (shifted > UINT32_MAX) {
      throw new Error(TFDT_OVERFLOW_ERROR);
    }
    view.setUint32(location.position, shifted);
  });
}

/**
 * Dry run of shiftChunkDecodeTimes: tells whether every tfdt of a chunk can take its offset.
 * Nothing is written.
 * @param {Uint8Array} chunk
 * @param {Map<number, number>} offsetByTrackId
 * @returns {boolean} False on a non-integer offset, a negative result, or a result that does not
 *   fit the tfdt (version 0: 32 bits, version 1: 64 bits).
 */
export function canShiftChunkDecodeTimes(chunk, offsetByTrackId) {
  let ok = true;
  forEachTraf(chunk, (children, view) => {
    const tfhd = readTfhd(view, children.find((box) => box.type === 'tfhd'));
    const location = locateTfdtValue(view, children.find((box) => box.type === 'tfdt'));
    const offset = tfhd ? offsetByTrackId.get(tfhd.trackId) : 0;
    if (!tfhd || !location || !offset) {
      return;
    }
    if (!Number.isSafeInteger(offset)) {
      ok = false;
      return;
    }
    if (location.version === VERSION_ONE) {
      const shifted = view.getBigUint64(location.position) + BigInt(offset);
      if (shifted < 0n || shifted > UINT64_MAX) {
        ok = false;
      }
      return;
    }
    const shifted = view.getUint32(location.position) + offset;
    if (shifted < 0 || shifted > UINT32_MAX) {
      ok = false;
    }
  });
  return ok;
}

/**
 * Reads the default_sample_duration of every trex (moov > mvex > trex) of an init segment. A missing
 * or truncated box means no default for that track.
 * @param {Uint8Array} init
 * @returns {Map<number, number>} Track id to default sample duration.
 */
function readTrexDefaultDurations(init) {
  const defaults = new Map();
  const view = viewOf(init);
  for (const moov of parseIsoBoxes(init)) {
    if (moov.type !== 'moov') {
      continue;
    }
    for (const mvex of parseIsoBoxes(init, moov.start + BOX_HEADER_SIZE, moov.end)) {
      if (mvex.type !== 'mvex') {
        continue;
      }
      for (const trex of parseIsoBoxes(init, mvex.start + BOX_HEADER_SIZE, mvex.end)) {
        if (trex.type === 'trex' && trex.end - trex.start >= TREX_MIN_BYTES) {
          defaults.set(
            view.getUint32(trex.start + TREX_TRACK_ID_OFFSET),
            view.getUint32(trex.start + TREX_DEFAULT_DURATION_OFFSET)
          );
        }
      }
    }
  }
  return defaults;
}

/**
 * @param {Uint8Array} init
 * @returns {{ trackId: number, timescale: number, trexDefaults: Map<number, number> } | null} The only
 *   track of a single-track init; null when the init has several tracks, a zero track id or a zero
 *   timescale.
 */
export function readSingleTrack(init) {
  const info = readTrackInfo(init);
  if (info.size !== 1) {
    return null;
  }
  const [[trackId, track]] = [...info.entries()];
  return trackId > 0 && track.timescale > 0
    ? { trackId, timescale: track.timescale, trexDefaults: readTrexDefaultDurations(init) }
    : null;
}

/**
 * Splits the segments of one track into runs of equal period index and measures each run.
 * @param {{ init: Uint8Array, segments: Uint8Array[], periodIndices: number[] }} track
 * @param {{ trackId: number, trexDefaults: Map<number, number> }} single
 * @returns {Array<{ periodIndex: number, first: number, last: number, start: number, end: number }> | null}
 *   Null when anything is inconsistent.
 */
function measureRuns(track, single) {
  const runs = [];
  for (let i = 0; i < track.segments.length; i += 1) {
    const periodIndex = track.periodIndices[i];
    if (!Number.isSafeInteger(periodIndex) || !(track.segments[i] instanceof Uint8Array)) {
      return null;
    }
    const timings = readTrafTimings(track.segments[i], single.trexDefaults);
    if (timings.length === 0) {
      return null;
    }
    let start = Infinity;
    let end = -Infinity;
    for (const timing of timings) {
      // An unknown duration must never be taken as zero: the run end would be wrong.
      if (timing.trackId !== single.trackId || !Number.isSafeInteger(timing.baseDecodeTime) ||
          !Number.isSafeInteger(timing.duration) || timing.duration <= 0 ||
          !Number.isSafeInteger(timing.baseDecodeTime + timing.duration)) {
        return null;
      }
      start = Math.min(start, timing.baseDecodeTime);
      end = Math.max(end, timing.baseDecodeTime + timing.duration);
    }
    const current = runs[runs.length - 1];
    if (current && current.periodIndex === periodIndex) {
      current.last = i;
      current.end = end;
    } else if (current && periodIndex < current.periodIndex) {
      return null;
    } else {
      runs.push({ periodIndex, first: i, last: i, start, end });
    }
  }
  return runs;
}

/**
 * @param {Uint8Array[]} segments
 * @returns {boolean} True when no two segments share a byte (a shared view would be shifted twice).
 */
function segmentsAreDisjoint(segments) {
  const byBuffer = new Map();
  for (const segment of segments) {
    if (!(segment instanceof Uint8Array)) {
      return false;
    }
    const ranges = byBuffer.get(segment.buffer) ?? [];
    ranges.push([segment.byteOffset, segment.byteOffset + segment.byteLength]);
    byBuffer.set(segment.buffer, ranges);
  }
  for (const ranges of byBuffer.values()) {
    ranges.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i += 1) {
      if (ranges[i][0] < ranges[i - 1][1]) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Closes the decode-time gaps (or overlaps) left between the kept periods of a multi-period DASH
 * stream: every period after the first is shifted so that it starts where the previous one ended.
 * The first track is the primary: its offsets are derived from its own timeline, and every other
 * track gets the same shift in seconds (rounded to its own timescale). Everything is validated and
 * dry-run before the first byte is written: on any doubt nothing is touched.
 * @param {Array<{ init: Uint8Array, segments: Uint8Array[], periodIndices: number[] }>} tracks
 *   Primary track first; segments are patched in place.
 * @returns {{ applied: boolean }} Applied is true only when at least one tfdt was rewritten.
 */
export function closeKeptPeriodGaps(tracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return { applied: false };
  }
  const singles = [];
  const runsByTrack = [];
  const allSegments = [];
  for (const track of tracks) {
    if (!track || !Array.isArray(track.segments) || !Array.isArray(track.periodIndices) ||
        track.segments.length !== track.periodIndices.length || track.segments.length === 0) {
      return { applied: false };
    }
    const single = readSingleTrack(track.init);
    const runs = single ? measureRuns(track, single) : null;
    if (!runs) {
      return { applied: false };
    }
    singles.push(single);
    runsByTrack.push(runs);
    allSegments.push(...track.segments);
  }
  const primaryRuns = runsByTrack[0];
  for (const runs of runsByTrack) {
    if (runs.length !== primaryRuns.length || runs.some((run, i) => run.periodIndex !== primaryRuns[i].periodIndex)) {
      return { applied: false };
    }
  }
  if (primaryRuns.length < 2 || !segmentsAreDisjoint(allSegments)) {
    return { applied: false };
  }
  const offsets = [0];
  for (let r = 1; r < primaryRuns.length; r += 1) {
    const offset = (primaryRuns[r - 1].end + offsets[r - 1]) - primaryRuns[r].start;
    if (!Number.isSafeInteger(offset)) {
      return { applied: false };
    }
    offsets.push(offset);
  }
  // Plan every (segment, offset map) pair, then dry-run them all before writing.
  const plan = [];
  for (let t = 0; t < tracks.length; t += 1) {
    for (let r = 0; r < primaryRuns.length; r += 1) {
      const ticks = t === 0
        ? offsets[r]
        : Math.round((offsets[r] / singles[0].timescale) * singles[t].timescale);
      if (!Number.isSafeInteger(ticks)) {
        return { applied: false };
      }
      if (ticks === 0) {
        continue;
      }
      const map = new Map([[singles[t].trackId, ticks]]);
      for (let i = runsByTrack[t][r].first; i <= runsByTrack[t][r].last; i += 1) {
        plan.push({ segment: tracks[t].segments[i], map });
      }
    }
  }
  if (plan.length === 0 || !plan.every((entry) => canShiftChunkDecodeTimes(entry.segment, entry.map))) {
    return { applied: false };
  }
  for (const entry of plan) {
    shiftChunkDecodeTimes(entry.segment, entry.map);
  }
  return { applied: true };
}

/**
 * Creates the state shared by the re-timers of the tracks of one download (video and audio), so that
 * every track gets the same shift, in seconds, in a given period. It also carries the point from
 * which a stopped re-timer stops its sibling.
 * @returns {{ offsets: Map<number, { ticks: number, timescale: number }>, stoppedFromPeriod: number | null }}
 */
export function createPeriodRetimeGroup() {
  return { offsets: new Map(), stoppedFromPeriod: null };
}

/**
 * Creates a streaming re-timer that keeps the decode times of one single-track fMP4 stream increasing
 * across the periods of a multi-period DASH stream, without seeing the whole stream first. Fragments
 * are fed in order with their period index. The first fragment of a track in a new period gets the
 * offset `end of the previous period - its own start`, and every later fragment of that period gets
 * the same offset, so the period starts where the previous one ended, as closeKeptPeriodGaps does.
 *
 * Tracks of one download share a `group`: the first track to reach a period computes the offset (in
 * its own ticks) and records it with its timescale; the other track converts it to its own timescale,
 * as closeKeptPeriodGaps does for its secondary tracks. One shared offset in seconds per period keeps
 * the original alignment of audio and video, even when one rendition is longer than the other or
 * absent for a while. The track that reaches a period first sets its offset and the other converts it,
 * so the converting track can step back by up to one frame at a boundary (rounding and unequal frame
 * durations). The caller must only use a group for tracks that list the same periods in the
 * same order (this module cannot tell), and only for streams whose init has exactly one track.
 *
 * A fragment that cannot be handled (no measurable duration, a shift that does not fit its tfdt, a
 * period index that goes backwards) stops the re-timer for good: that fragment and every later one
 * is returned untouched, and a sibling track of the group stops at its next fragment of that period
 * or a later one (a sibling that already ran ahead keeps the shifted fragments it wrote). Nothing can be
 * dry-run before the first byte is written, so this is the least bad answer: the download is never
 * aborted and never corrupted, but from that fragment on the decode times fall back to the
 * unshifted timeline of the source, which usually means a backward jump in the middle of the file
 * (inside the period when the stop is mid-period). A shifted fragment is copied first, so the
 * caller's bytes are never modified; a fragment that needs no shift is returned as the same object.
 *
 * The sample durations that the init does not repeat per fragment come from the trex of the init
 * given to the re-timer (the first period's): sameInitSignature does not compare trex defaults, so a
 * later period that changes only a default would be mis-measured. This is accepted; a duration that
 * is unknown stops the re-timer.
 * @param {{ init?: Uint8Array | null, group?: ReturnType<typeof createPeriodRetimeGroup> }} [options]
 * @returns {{
 *   retime: (chunk: Uint8Array, periodIndex: number) => Uint8Array,
 *   useInit: (init: Uint8Array) => void,
 *   readonly stopped: boolean
 * }}
 */
export function createPeriodRetimer(options = {}) {
  const group = options.group || createPeriodRetimeGroup();
  let trexDefaults = new Map();
  let timescale = 0;
  let end = null;
  let currentPeriod = null;
  let currentOffset = 0;
  let stopped = false;

  const useInit = (init) => {
    if (!(init instanceof Uint8Array)) {
      return;
    }
    trexDefaults = readTrexDefaultDurations(init);
    const tracks = [...readTrackInfo(init).values()];
    timescale = tracks.length === 1 ? tracks[0].timescale : 0;
  };
  useInit(options.init);

  const stopFrom = (periodIndex) => {
    stopped = true;
    group.stoppedFromPeriod = group.stoppedFromPeriod === null
      ? periodIndex
      : Math.min(group.stoppedFromPeriod, periodIndex);
  };

  /**
   * @param {number} periodIndex
   * @param {{ trackId: number, baseDecodeTime: number }} first First timing of the fragment.
   * @returns {number | null} Offset in ticks of this track, or null when it cannot be expressed.
   */
  const offsetForPeriod = (periodIndex, first) => {
    const shared = group.offsets.get(periodIndex);
    if (shared) {
      const ticks = shared.timescale > 0 && timescale > 0 && shared.timescale !== timescale
        ? Math.round((shared.ticks * timescale) / shared.timescale)
        : shared.ticks;
      return Number.isSafeInteger(ticks) ? ticks : null;
    }
    if (end === null) {
      return 0;
    }
    const ticks = end - first.baseDecodeTime;
    if (!Number.isSafeInteger(ticks)) {
      return null;
    }
    group.offsets.set(periodIndex, { ticks, timescale });
    return ticks;
  };

  const timingsAreUsable = (timings) => timings.every((timing) => (
    Number.isSafeInteger(timing.baseDecodeTime) && Number.isSafeInteger(timing.duration) &&
    timing.duration > 0 && Number.isSafeInteger(timing.baseDecodeTime + timing.duration)
  ));

  return {
    get stopped() {
      return stopped;
    },
    useInit,
    retime(chunk, periodIndex) {
      if (stopped || !(chunk instanceof Uint8Array) || !Number.isSafeInteger(periodIndex)) {
        return chunk;
      }
      if (group.stoppedFromPeriod !== null && periodIndex >= group.stoppedFromPeriod) {
        stopped = true;
        return chunk;
      }
      const timings = readTrafTimings(chunk, trexDefaults);
      if (timings.length === 0) {
        // An init, a sidx or anything without a measurable fragment is not part of the timeline.
        return chunk;
      }
      if (!timingsAreUsable(timings) || (currentPeriod !== null && periodIndex < currentPeriod)) {
        stopFrom(periodIndex);
        return chunk;
      }
      let offset = currentOffset;
      if (currentPeriod === null || periodIndex > currentPeriod) {
        offset = offsetForPeriod(periodIndex, timings[0]);
        if (offset === null) {
          stopFrom(periodIndex);
          return chunk;
        }
      }
      const offsets = new Map(timings.map((timing) => [timing.trackId, offset]));
      if (!canShiftChunkDecodeTimes(chunk, offsets)) {
        stopFrom(periodIndex);
        return chunk;
      }
      let out = chunk;
      if (offset !== 0) {
        out = chunk.slice();
        try {
          shiftChunkDecodeTimes(out, offsets);
        } catch {
          stopFrom(periodIndex);
          return chunk;
        }
      }
      currentPeriod = periodIndex;
      currentOffset = offset;
      for (const timing of timings) {
        const timingEnd = timing.baseDecodeTime + timing.duration + offset;
        end = Math.max(end ?? timingEnd, timingEnd);
      }
      return out;
    }
  };
}

/**
 * Rewrites the tfhd track_ID of every traf of a chunk, in place.
 * @param {Uint8Array} chunk
 * @param {Map<number, number>} idMap Old track id to new track id.
 */
export function remapChunkTrackIds(chunk, idMap) {
  forEachTraf(chunk, (children, view) => {
    const tfhd = children.find((box) => box.type === 'tfhd');
    if (!tfhd || tfhd.end - tfhd.start < TFHD_FIRST_OPTIONAL_OFFSET) {
      return;
    }
    const newId = idMap.get(view.getUint32(tfhd.start + TFHD_TRACK_ID_OFFSET));
    if (newId !== undefined) {
      view.setUint32(tfhd.start + TFHD_TRACK_ID_OFFSET, newId);
    }
  });
}

/**
 * Converts a time on the 90 kHz MPEG clock to ticks of a track timescale, rounded up so the result
 * never lands before the end of the previous timeline.
 * @param {number} base90k
 * @param {number} timescale
 * @returns {number}
 */
export function ticksFromBase90k(base90k, timescale) {
  return Math.ceil((base90k * timescale) / TS_TIMELINE_CLOCK_HZ);
}

/**
 * Tracks where every track of every owner ended, so a later timeline can start after all of them.
 * An owner is one transmuxer instance chain (one TS rendition); owners that share a clock are asked
 * for a common base together.
 * @returns {{
 *   observe: (owner: string | number, chunk: Uint8Array, trackInfo: Map<number, { timescale: number }>) => void,
 *   noteEnd: (owner: string | number, trackId: number, endTicks: number, timescale: number) => void,
 *   base90k: (owners: Array<string | number>) => number
 * }}
 */
export function createTimelineClock() {
  const ends = new Map();
  const noteEnd = (owner, trackId, endTicks, timescale) => {
    if (!(timescale > 0) || !Number.isFinite(endTicks)) {
      return;
    }
    const key = `${owner}:${trackId}`;
    const known = ends.get(key);
    if (!known || (endTicks * TS_TIMELINE_CLOCK_HZ) / timescale > (known.endTicks * TS_TIMELINE_CLOCK_HZ) / known.timescale) {
      ends.set(key, { owner, endTicks, timescale });
    }
  };
  return {
    observe(owner, chunk, trackInfo) {
      for (const timing of readTrafTimings(chunk)) {
        const info = trackInfo.get(timing.trackId);
        if (info) {
          noteEnd(owner, timing.trackId, timing.baseDecodeTime + timing.duration, info.timescale);
        }
      }
    },
    noteEnd,
    base90k(owners) {
      let base = 0;
      for (const entry of ends.values()) {
        if (owners.includes(entry.owner)) {
          base = Math.max(base, Math.ceil((entry.endTicks * TS_TIMELINE_CLOCK_HZ) / entry.timescale));
        }
      }
      return base;
    }
  };
}

/**
 * Maps the track ids of an instance init to the ids of the first init by handler type.
 * @param {Map<number, { handler: string }>} instanceInfo
 * @param {Map<number, { handler: string }>} firstInfo
 * @returns {Map<number, number>} Only the ids that differ.
 */
function buildIdMap(instanceInfo, firstInfo) {
  const byHandler = new Map();
  for (const [id, info] of firstInfo) {
    if (info.handler && !byHandler.has(info.handler)) {
      byHandler.set(info.handler, id);
    }
  }
  const idMap = new Map();
  for (const [id, info] of instanceInfo) {
    const target = byHandler.get(info.handler);
    if (target !== undefined && target !== id) {
      idMap.set(id, target);
    }
  }
  return idMap;
}

/**
 * Makes one emitted chunk part of the output timeline: remaps its track ids onto the first init,
 * shifts its decode times by the timeline base and records where its tracks end. With base 0 and
 * matching ids the chunk is returned untouched.
 * @param {{
 *   chunk: Uint8Array,
 *   instanceInit: Uint8Array | null,
 *   firstInit: Uint8Array | null,
 *   base90k: number,
 *   clock: ReturnType<typeof createTimelineClock>,
 *   owner: string | number
 * }} args
 * @returns {Uint8Array} The same chunk, patched in place.
 */
export function prepareTimelineChunk({ chunk, instanceInit, firstInit, base90k, clock, owner }) {
  const instanceInfo = readTrackInfo(instanceInit);
  const idMap = instanceInit === firstInit ? new Map() : buildIdMap(instanceInfo, readTrackInfo(firstInit));
  if (base90k > 0) {
    const offsets = new Map();
    for (const [id, info] of instanceInfo) {
      if (info.timescale > 0) {
        offsets.set(id, ticksFromBase90k(base90k, info.timescale));
      }
    }
    shiftChunkDecodeTimes(chunk, offsets);
  }
  if (idMap.size > 0) {
    remapChunkTrackIds(chunk, idMap);
  }
  const outputInfo = new Map();
  for (const [id, info] of instanceInfo) {
    outputInfo.set(idMap.has(id) ? idMap.get(id) : id, info);
  }
  clock.observe(owner, chunk, outputInfo);
  return chunk;
}
