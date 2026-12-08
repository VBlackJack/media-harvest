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

import { createTimelineClock, prepareTimelineChunk } from './fmp4_timeline.js';

/**
 * Transmuxes MPEG-TS or ADTS segments into fragmented MP4 parts without allocating a single
 * contiguous output buffer.
 * mux.js restarts decode times at 0 after a discontinuity, so every timeline gets its own
 * transmuxer instance and later timelines are shifted to start after the previous one (see
 * `rebaseTimelinesTogether`).
 * @param {Array<ArrayBuffer | Uint8Array>} tsSegments
 * @param {new (opts?: object) => object} [TransmuxerCtor]
 * @param {{
 *   flushPerSegment?: boolean,
 *   discontinuityIndices?: Iterable<number> | null,
 *   deferTimelineRebase?: boolean
 * }} [options] `deferTimelineRebase` leaves the timelines unshifted so the caller can rebase this
 *   result together with a second one (video and audio sharing one clock).
 * @returns {{
 *   initSegment: Uint8Array | null,
 *   dataChunks: Array<Uint8Array>,
 *   parts: Array<Uint8Array>,
 *   timelines: Array<{ start: number, init: Uint8Array | null }>,
 *   timelineRebased: boolean
 * }}
 */
export function transmuxTsSegmentsToMp4Parts(
  tsSegments,
  TransmuxerCtor,
  { flushPerSegment = false, discontinuityIndices = null, deferTimelineRebase = false } = {}
) {
  const Ctor = TransmuxerCtor || (globalThis.muxjs && globalThis.muxjs.Transmuxer);
  if (typeof Ctor !== 'function') {
    throw new Error('TRANSMUXER_UNAVAILABLE');
  }

  if (tsSegments.length === 0) {
    // mux.js builds its pipeline on the first push, so flushing an untouched instance would throw a TypeError.
    throw new Error('TRANSMUX_EMPTY');
  }

  const discontinuitySet = discontinuityIndices instanceof Set
    ? discontinuityIndices
    : new Set(Array.isArray(discontinuityIndices) ? discontinuityIndices : []);

  let initSegment = null;
  const dataChunks = [];
  const parts = [];
  const timelines = [];
  let transmuxer = null;

  const startTransmuxer = () => {
    const timeline = { start: dataChunks.length, init: null };
    timelines.push(timeline);
    const instance = new Ctor({ keepOriginalTimestamps: false });
    instance.on('data', (segment) => {
      if (segment.initSegment && segment.initSegment.byteLength > 0) {
        if (!timeline.init) {
          timeline.init = new Uint8Array(segment.initSegment);
        }
        if (!initSegment) {
          initSegment = timeline.init;
          parts.push(initSegment);
        }
      }
      if (segment.data && segment.data.byteLength > 0) {
        const dataPart = new Uint8Array(segment.data);
        dataChunks.push(dataPart);
        parts.push(dataPart);
      }
    });
    return instance;
  };

  for (let i = 0; i < tsSegments.length; i += 1) {
    if (i > 0 && discontinuitySet.has(i) && transmuxer) {
      if (typeof transmuxer.endTimeline === 'function') {
        transmuxer.endTimeline();
      }
      transmuxer.flush();
      transmuxer = null;
    }
    if (!transmuxer) {
      transmuxer = startTransmuxer();
    }
    const chunk = tsSegments[i];
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    transmuxer.push(bytes);
    if (flushPerSegment) {
      transmuxer.flush();
    }
  }
  if (!flushPerSegment) {
    transmuxer.flush();
  }

  if (parts.length === 0) {
    throw new Error('TRANSMUX_EMPTY');
  }

  const result = { initSegment, dataChunks, parts, timelines, timelineRebased: false };
  if (!deferTimelineRebase) {
    rebaseTimelinesTogether([result]);
  }
  return result;
}

/**
 * Shifts the decode times of every timeline after the first so they start where the previous one
 * ended, in place. Results passed together share one clock: the k-th timeline (the k-th
 * discontinuity) of each result starts at the same time, after the latest end of any of them.
 * Results that carry no timelines, or were rebased already, are skipped.
 * @param {Array<{
 *   initSegment: Uint8Array | null,
 *   dataChunks: Array<Uint8Array>,
 *   timelines?: Array<{ start: number, init: Uint8Array | null }>,
 *   timelineRebased?: boolean
 * } | null | undefined>} results
 */
export function rebaseTimelinesTogether(results) {
  const clock = createTimelineClock();
  const active = [];
  results.forEach((result, owner) => {
    if (!result || !Array.isArray(result.timelines) || result.timelineRebased) {
      return;
    }
    result.timelineRebased = true;
    active.push({ result, owner });
  });
  const prepareTimeline = ({ result, owner }, index, base90k) => {
    const timeline = result.timelines[index];
    const next = result.timelines[index + 1];
    const end = next ? next.start : result.dataChunks.length;
    for (let c = timeline.start; c < end; c += 1) {
      prepareTimelineChunk({
        chunk: result.dataChunks[c],
        instanceInit: timeline.init,
        firstInit: result.initSegment,
        base90k,
        clock,
        owner
      });
    }
  };
  const longest = active.reduce((max, { result }) => Math.max(max, result.timelines.length), 0);
  for (let k = 0; k < longest; k += 1) {
    const participants = active.filter(({ result }) => result.timelines.length > k);
    const base90k = k === 0 ? 0 : clock.base90k(participants.map(({ owner }) => owner));
    for (const participant of participants) {
      prepareTimeline(participant, k, base90k);
    }
  }
}

/**
 * Transmuxes MPEG-TS segments into a single fragmented MP4 byte buffer.
 * Accepts an optional Transmuxer constructor for testability; defaults to global muxjs.
 * @param {Array<ArrayBuffer | Uint8Array>} tsSegments
 * @param {new (opts?: object) => object} [TransmuxerCtor]
 * @returns {Uint8Array}
 */
export function transmuxTsSegmentsToMp4(tsSegments, TransmuxerCtor) {
  const { parts } = transmuxTsSegmentsToMp4Parts(tsSegments, TransmuxerCtor);
  const totalBytes = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}
