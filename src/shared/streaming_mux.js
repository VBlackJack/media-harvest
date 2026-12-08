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
 * Pure streaming muxing core shared by the stream saver and the live recorder.
 * Callers own fetching, cancellation and the output sink: every function here takes bytes in and
 * returns the parts that are ready to be written, so memory stays bounded to one segment pair.
 */

import { LIMITS } from '../config/constants.js';
import {
  looksLikeAdtsAudio,
  transmuxAdtsSegmentsToFmp4Parts
} from './adts_transmuxer.js';
import {
  createTimelineClock,
  prepareTimelineChunk,
  readTrackInfo,
  shiftChunkDecodeTimes,
  ticksFromBase90k
} from './fmp4_timeline.js';
import { transmuxWebmOpusToFmp4Parts } from './mixed_mse_muxer.js';
import {
  hasAudioTrackInInit,
  mergeFmp4InitSegments,
  normalizeFmp4Fragment
} from './fmp4_muxer.js';
import {
  buildDualWebmStreamInit,
  rewriteAudioClusterForMux,
  splitWebmInitAndClusters
} from './webm_muxer.js';

const EMPTY_OUTPUT_ERROR = 'HLS_EMPTY';
const VIDEO_INIT_HAS_AUDIO_ERROR = 'VIDEO_INIT_HAS_AUDIO';
const TRANSMUX_EMPTY_ERROR = 'TRANSMUX_EMPTY';
const WEBM_AUDIO_MIME_TYPE = 'audio/webm';
/** First byte of the EBML magic number (0x1A45DFA3) that starts every WebM init segment. */
const EBML_FIRST_BYTE = 0x1a;
const DEFAULT_FLUSH_WINDOW_SEGMENTS = 1;
/** Owners of the shared timeline clock in the dual muxer. */
const VIDEO_OWNER = 'v';
const AUDIO_OWNER = 'a';
/** Track key under which the converted ADTS/Opus audio reports its end to the clock. */
const CONVERTED_AUDIO_TRACK_ID = 0;
const DEFAULT_TS_OWNER = 'ts';

/**
 * @param {ArrayBuffer | Uint8Array} buf
 * @returns {Uint8Array}
 */
function toUint8(buf) {
  return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
}

/**
 * Wraps a mux.js style Transmuxer so the caller decides when to flush.
 * `push` never flushes on its own (except to close a timeline at a discontinuity); `flush` returns
 * everything emitted since the previous flush.
 *
 * mux.js restarts every track at decode time 0 after a discontinuity, so each timeline runs on its
 * own transmuxer instance and the chunks of a later timeline are shifted (tfdt patched in place) to
 * start after the end of everything the clock has seen for this owner. Track ids are remapped by
 * handler type onto the first init, so a PID change at the break keeps the output consistent.
 * @param {new (options: object) => any} TransmuxerCtor
 * @param {{ clock?: ReturnType<typeof createTimelineClock>, owner?: string | number }} [timeline]
 *   A caller that runs several transmuxers against one output passes a shared clock and its owner id.
 * @returns {{
 *   push: (buf: ArrayBuffer | Uint8Array, options?: { discontinuity?: boolean }) => void,
 *   flush: (options?: { endTimeline?: boolean }) => { initSegment: Uint8Array | null, fragments: Array<Uint8Array> },
 *   closeTimeline: () => void,
 *   startTimeline: (base90k: number) => void
 * }}
 */
export function createIncrementalTsTransmuxer(
  TransmuxerCtor,
  { clock = createTimelineClock(), owner = DEFAULT_TS_OWNER } = {}
) {
  // mux.js builds its pipeline on the first push: flushing or ending a timeline before that throws,
  // so the instance is created lazily and an instance that never received a push is never flushed.
  let transmuxer = null;
  let firstInit = null;
  let timelineBase90k = 0;
  const chunks = [];
  const ensureTransmuxer = () => {
    if (!transmuxer) {
      const instance = { init: null };
      transmuxer = new TransmuxerCtor({ keepOriginalTimestamps: false });
      transmuxer.on('data', (segment) => {
        if (!instance.init && segment && segment.initSegment && segment.initSegment.byteLength > 0) {
          instance.init = new Uint8Array(segment.initSegment);
          firstInit = firstInit || instance.init;
        }
        if (segment && segment.data && segment.data.byteLength > 0) {
          chunks.push(prepareTimelineChunk({
            chunk: new Uint8Array(segment.data),
            instanceInit: instance.init,
            firstInit,
            base90k: timelineBase90k,
            clock,
            owner
          }));
        }
      });
    }
    return transmuxer;
  };
  const closeTimeline = () => {
    if (!transmuxer) {
      return;
    }
    if (typeof transmuxer.endTimeline === 'function') {
      transmuxer.endTimeline();
    }
    transmuxer.flush();
    transmuxer = null;
  };
  const startTimeline = (base90k) => {
    timelineBase90k = base90k;
  };
  return {
    push(buf, options = {}) {
      if (options.discontinuity && transmuxer) {
        closeTimeline();
        startTimeline(clock.base90k([owner]));
      }
      ensureTransmuxer().push(toUint8(buf));
    },
    flush(options = {}) {
      if (transmuxer) {
        transmuxer.flush();
        if (options.endTimeline && typeof transmuxer.endTimeline === 'function') {
          transmuxer.endTimeline();
        }
      }
      return { initSegment: firstInit, fragments: chunks.splice(0, chunks.length) };
    },
    closeTimeline,
    startTimeline
  };
}

/**
 * Builds a per-track TS collector that flushes every `windowSegments` segments and on the last
 * segment. The dual muxer closes and restarts its timelines at discontinuities.
 * @param {new (options: object) => any} TransmuxerCtor
 * @param {number} windowSegments
 * @param {{ clock: ReturnType<typeof createTimelineClock>, owner: string }} timeline
 */
function createWindowedTsCollector(TransmuxerCtor, windowSegments, timeline) {
  const transmuxer = createIncrementalTsTransmuxer(TransmuxerCtor, timeline);
  let sinceFlush = 0;
  let ended = false;
  let initSegment = null;
  const collect = (flushed) => {
    if (!initSegment && flushed.initSegment) {
      initSegment = flushed.initSegment;
    }
    return flushed.fragments;
  };
  return {
    get initSegment() {
      return initSegment;
    },
    /** Flushes what is pushed so far without ending the timeline, so the clock sees it. */
    flushPending() {
      sinceFlush = 0;
      return collect(transmuxer.flush());
    },
    closeTimeline: () => transmuxer.closeTimeline(),
    startTimeline: (base90k) => transmuxer.startTimeline(base90k),
    pushSegment(buf, isLast) {
      transmuxer.push(buf);
      sinceFlush += 1;
      if (isLast || sinceFlush >= windowSegments) {
        sinceFlush = 0;
        ended = Boolean(isLast);
        return collect(transmuxer.flush({ endTimeline: Boolean(isLast) }));
      }
      return [];
    },
    finish() {
      if (ended) {
        return [];
      }
      ended = true;
      sinceFlush = 0;
      return collect(transmuxer.flush({ endTimeline: true }));
    }
  };
}

/**
 * Creates a mixed dual-track fMP4 stream muxer (video + audio, each fMP4-with-init, TS, WebM Opus or ADTS).
 * Pairs are consumed in index order; the merged init header is emitted as soon as both track inits
 * are known and pairs seen before that are held back (bounded by `maxPendingPairs`).
 * @param {{
 *   TransmuxerCtor?: Function,
 *   videoInit?: Uint8Array | null,
 *   audioInit?: Uint8Array | null,
 *   audioMimeType?: string,
 *   videoDiscontinuities?: Set<number>,
 *   audioDiscontinuities?: Set<number>,
 *   videoSegmentCount?: number,
 *   audioSegmentCount?: number,
 *   flushWindowSegments?: number,
 *   maxPendingPairs?: number,
 *   rejectVideoInitWithAudio?: boolean
 * }} options
 *   `videoSegmentCount` / `audioSegmentCount` mark the last segment so the TS timeline is closed
 *   with it; when unknown (live), `finish()` closes it. `flushWindowSegments` is how many TS
 *   segments are pushed per mux.js flush (1 = flush every segment). `rejectVideoInitWithAudio`
 *   (default false) makes the header step throw when the video init already has an audio track.
 * @returns {{
 *   start: () => Array<Uint8Array>,
 *   pushPair: (index: number, videoBytes: ArrayBuffer | Uint8Array | null, audioBytes: ArrayBuffer | Uint8Array | null) => Array<Uint8Array>,
 *   finish: () => Array<Uint8Array>
 * }}
 */
export function createDualFmp4StreamMuxer(options = {}) {
  const {
    TransmuxerCtor,
    audioMimeType = '',
    videoDiscontinuities = new Set(),
    audioDiscontinuities = new Set(),
    videoSegmentCount = Number.POSITIVE_INFINITY,
    audioSegmentCount = Number.POSITIVE_INFINITY,
    flushWindowSegments = DEFAULT_FLUSH_WINDOW_SEGMENTS,
    maxPendingPairs = LIMITS.STREAM_SAVER_MAX_PENDING_DUAL_PAIRS,
    rejectVideoInitWithAudio = false
  } = options;
  const flushWindow = Math.max(DEFAULT_FLUSH_WINDOW_SEGMENTS, Math.floor(flushWindowSegments) || DEFAULT_FLUSH_WINDOW_SEGMENTS);
  const hasVideoInit = Boolean(options.videoInit);
  const hasAudioInit = Boolean(options.audioInit);
  const canTransmux = typeof TransmuxerCtor === 'function';
  const clock = createTimelineClock();
  const videoCollector = !hasVideoInit && canTransmux
    ? createWindowedTsCollector(TransmuxerCtor, flushWindow, { clock, owner: VIDEO_OWNER })
    : null;
  const audioCollector = !hasAudioInit && canTransmux
    ? createWindowedTsCollector(TransmuxerCtor, flushWindow, { clock, owner: AUDIO_OWNER })
    : null;
  const audioInit = options.audioInit ? toUint8(options.audioInit) : null;
  const audioIsWebmOpus = Boolean(
    hasAudioInit && (audioMimeType === WEBM_AUDIO_MIME_TYPE || (audioInit && audioInit[0] === EBML_FIRST_BYTE))
  );

  let videoInitBytes = options.videoInit ? toUint8(options.videoInit) : null;
  const audioInitBytes = audioInit;
  let convertedAudioInit = null;
  let audioDecodeTimeTicks = 0;
  let audioSeqNum = 1;
  const baseByOrdinal = new Map();
  let videoBreakCount = 0;
  let audioBreakCount = 0;
  let pendingAudioBase90k = 0;
  let mergedTrackId = 0;
  let wroteHeader = false;
  let totalBytesProduced = 0;
  const pendingPairs = [];

  const tryWriteHeader = (out) => {
    if (wroteHeader || !videoInitBytes || !(convertedAudioInit || (!audioIsWebmOpus && audioInitBytes))) {
      return;
    }
    if (rejectVideoInitWithAudio && hasAudioTrackInInit(videoInitBytes)) {
      // The video stream already carries its own audio: merging a second audio track would give three tracks.
      throw new Error(VIDEO_INIT_HAS_AUDIO_ERROR);
    }
    const { initParts, audioTrackId } = mergeFmp4InitSegments(videoInitBytes, convertedAudioInit || audioInitBytes);
    mergedTrackId = audioTrackId;
    for (const part of initParts) {
      out.push(part);
      totalBytesProduced += part.byteLength;
    }
    wroteHeader = true;
  };

  const drainPending = (out) => {
    while (pendingPairs.length > 0) {
      const pair = pendingPairs.shift();
      for (const vf of pair.vFrags) {
        const normalized = normalizeFmp4Fragment(vf, 0);
        out.push(normalized);
        totalBytesProduced += normalized.byteLength;
      }
      for (const af of pair.aFrags) {
        const normalized = normalizeFmp4Fragment(af, mergedTrackId);
        out.push(normalized);
        totalBytesProduced += normalized.byteLength;
      }
    }
  };

  const settle = (out) => {
    tryWriteHeader(out);
    if (wroteHeader) {
      drainPending(out);
    } else if (pendingPairs.length > maxPendingPairs) {
      pendingPairs.length = 0;
      throw new Error(EMPTY_OUTPUT_ERROR);
    }
  };

  /**
   * Records where the converted (ADTS or Opus) audio ends so a later timeline starts after it.
   */
  const noteConvertedAudioEnd = () => {
    const info = readTrackInfo(convertedAudioInit);
    const [track] = info.values();
    if (track && track.timescale > 0) {
      clock.noteEnd(AUDIO_OWNER, CONVERTED_AUDIO_TRACK_ID, audioDecodeTimeTicks, track.timescale);
    }
  };

  /**
   * Applies a shared timeline base to the ADTS/Opus converter once its timescale is known.
   * @param {number} base90k
   * @returns {boolean} False when the timescale is not known yet.
   */
  const moveConvertedAudioToBase = (base90k) => {
    const [track] = readTrackInfo(convertedAudioInit).values();
    if (!track || !(track.timescale > 0)) {
      return false;
    }
    audioDecodeTimeTicks = Math.max(audioDecodeTimeTicks, ticksFromBase90k(base90k, track.timescale));
    return true;
  };

  /**
   * Closes the timelines that break at `index` and restarts them on a shared base. Breaks are paired
   * by ordinal (the k-th break of the video with the k-th break of the audio), as the whole-file path
   * does, so the output does not depend on how the two renditions are windowed. The first track to
   * reach ordinal k fixes the base: the latest end of everything emitted by either track once every
   * other TS collector has been flushed (without ending its timeline). A track that reaches k later
   * starts at that base, or at its own end if that is later, so it never goes backward.
   * @returns {{ v: Array<Uint8Array>, a: Array<Uint8Array> }} Fragments of the extra flushes, which
   *   precede everything pushed for this index.
   */
  const handleTimelineBreaks = (index, videoBytes, audioBytes) => {
    const extra = { v: [], a: [] };
    const videoBreak = index > 0 && Boolean(videoBytes) && Boolean(videoCollector) && videoDiscontinuities.has(index);
    const audioBreak = index > 0 && Boolean(audioBytes) && (!hasAudioInit || audioIsWebmOpus) &&
      audioDiscontinuities.has(index);
    if (!videoBreak && !audioBreak) {
      return extra;
    }
    if (videoBreak) {
      videoCollector.closeTimeline();
    }
    if (audioBreak && audioCollector) {
      audioCollector.closeTimeline();
    }
    const baseForOrdinal = (ordinal, owner) => {
      if (!baseByOrdinal.has(ordinal)) {
        if (!videoBreak && videoCollector) {
          extra.v.push(...videoCollector.flushPending());
        }
        if (!audioBreak && audioCollector) {
          extra.a.push(...audioCollector.flushPending());
        }
        baseByOrdinal.set(ordinal, clock.base90k([VIDEO_OWNER, AUDIO_OWNER]));
      }
      return Math.max(baseByOrdinal.get(ordinal), clock.base90k([owner]));
    };
    if (videoBreak) {
      videoBreakCount += 1;
      videoCollector.startTimeline(baseForOrdinal(videoBreakCount, VIDEO_OWNER));
    }
    if (audioBreak) {
      audioBreakCount += 1;
      const base90k = baseForOrdinal(audioBreakCount, AUDIO_OWNER);
      if (audioCollector) {
        audioCollector.startTimeline(base90k);
      }
      if (audioIsWebmOpus || looksLikeAdtsAudio(audioBytes)) {
        // ADTS and Opus carry no timestamps: the converter's running decode time is moved to the base,
        // as soon as its timescale is known when no segment was converted yet.
        if (!moveConvertedAudioToBase(base90k)) {
          pendingAudioBase90k = Math.max(pendingAudioBase90k, base90k);
        }
      }
    }
    return extra;
  };

  /**
   * Applies a base that was recorded before the converter knew its timescale to the chunks that were
   * just converted from decode time `startTicks`, in place.
   * @param {Array<Uint8Array>} chunks
   * @param {number} startTicks
   */
  const applyPendingAudioBase = (chunks, startTicks) => {
    if (pendingAudioBase90k <= 0) {
      return;
    }
    const base90k = pendingAudioBase90k;
    pendingAudioBase90k = 0;
    const [track] = readTrackInfo(convertedAudioInit).values();
    if (!track || !(track.timescale > 0)) {
      return;
    }
    const offset = ticksFromBase90k(base90k, track.timescale) - startTicks;
    if (offset <= 0) {
      return;
    }
    const offsets = new Map([...readTrackInfo(convertedAudioInit).keys()].map((id) => [id, offset]));
    for (const chunk of chunks) {
      shiftChunkDecodeTimes(chunk, offsets);
    }
    audioDecodeTimeTicks += offset;
    noteConvertedAudioEnd();
  };

  const convertAudio = (aBuf, index) => {
    if (audioIsWebmOpus && audioInitBytes) {
      const startTicks = audioDecodeTimeTicks;
      const opusFmp4 = transmuxWebmOpusToFmp4Parts([audioInitBytes, aBuf], {
        baseMediaDecodeTime: audioDecodeTimeTicks,
        startSequenceNumber: audioSeqNum
      });
      if (!convertedAudioInit) {
        convertedAudioInit = opusFmp4.initSegment;
      }
      audioDecodeTimeTicks = opusFmp4.nextMediaDecodeTime;
      audioSeqNum = opusFmp4.nextSequenceNumber;
      noteConvertedAudioEnd();
      applyPendingAudioBase(opusFmp4.dataChunks, startTicks);
      return opusFmp4.dataChunks;
    }
    if (hasAudioInit) {
      return [toUint8(aBuf)];
    }
    if (looksLikeAdtsAudio(aBuf)) {
      let adtsParts;
      const startTicks = audioDecodeTimeTicks;
      try {
        adtsParts = transmuxAdtsSegmentsToFmp4Parts([aBuf], {
          baseMediaDecodeTime: audioDecodeTimeTicks,
          startSequenceNumber: audioSeqNum
        });
      } catch (err) {
        if (err && err.message === TRANSMUX_EMPTY_ERROR) {
          // A segment without a decodable ADTS frame is skipped instead of failing the whole stream.
          return [];
        }
        throw err;
      }
      if (!convertedAudioInit) {
        convertedAudioInit = adtsParts.initSegment;
      }
      audioDecodeTimeTicks = adtsParts.nextMediaDecodeTime;
      audioSeqNum = adtsParts.nextSequenceNumber;
      noteConvertedAudioEnd();
      applyPendingAudioBase(adtsParts.dataChunks, startTicks);
      return adtsParts.dataChunks;
    }
    if (audioCollector) {
      const frags = audioCollector.pushSegment(aBuf, index === audioSegmentCount - 1);
      if (!audioInitBytes && audioCollector.initSegment) {
        convertedAudioInit = audioCollector.initSegment;
      }
      return frags;
    }
    return [];
  };

  return {
    /**
     * Emits the merged init header when both inits are already known (no segment needed).
     * @returns {Array<Uint8Array>}
     */
    start() {
      const out = [];
      tryWriteHeader(out);
      return out;
    },
    pushPair(index, videoBytes, audioBytes) {
      const out = [];
      let vFrags = [];
      let aFrags = [];
      const extra = handleTimelineBreaks(index, videoBytes, audioBytes);
      vFrags = extra.v;
      aFrags = extra.a;
      if (videoBytes) {
        if (hasVideoInit) {
          vFrags = [toUint8(videoBytes)];
        } else if (videoCollector) {
          vFrags = [...vFrags, ...videoCollector.pushSegment(videoBytes, index === videoSegmentCount - 1)];
          if (!videoInitBytes && videoCollector.initSegment) {
            videoInitBytes = videoCollector.initSegment;
          }
        }
      }
      if (audioBytes) {
        aFrags = [...aFrags, ...convertAudio(audioBytes, index)];
      }
      pendingPairs.push({ vFrags, aFrags });
      settle(out);
      return out;
    },
    finish() {
      const out = [];
      let vFrags = [];
      let aFrags = [];
      if (videoCollector) {
        vFrags = videoCollector.finish();
        if (!videoInitBytes && videoCollector.initSegment) {
          videoInitBytes = videoCollector.initSegment;
        }
      }
      if (audioCollector) {
        aFrags = audioCollector.finish();
        if (!audioInitBytes && audioCollector.initSegment) {
          convertedAudioInit = audioCollector.initSegment;
        }
      }
      if (vFrags.length > 0 || aFrags.length > 0) {
        pendingPairs.push({ vFrags, aFrags });
      }
      settle(out);
      if (!wroteHeader || totalBytesProduced === 0) {
        throw new Error(EMPTY_OUTPUT_ERROR);
      }
      return out;
    }
  };
}

/**
 * Creates a dual-track WebM stream muxer: the audio track is merged into the video Tracks element
 * and every audio cluster is rewritten against the merged track number and the video time scale.
 * @param {{
 *   videoInit: ArrayBuffer | Uint8Array,
 *   audioInit: ArrayBuffer | Uint8Array,
 *   emitVideoInitClusters?: boolean,
 *   emitAudioInitClusters?: boolean
 * }} options
 *   The `emit*InitClusters` flags are for DASH inputs without a separate init segment, where the
 *   first fetched file holds the init and the leading clusters together.
 * @returns {{
 *   start: () => Array<Uint8Array>,
 *   pushPair: (index: number, videoBytes: ArrayBuffer | Uint8Array | null, audioBytes: ArrayBuffer | Uint8Array | null) => Array<Uint8Array>,
 *   finish: () => Array<Uint8Array>
 * }}
 */
export function createDualWebmStreamMuxer(options) {
  const { videoInit, audioInit, emitVideoInitClusters = false, emitAudioInitClusters = false } = options;
  const { prefixParts, audioTrackNumber, videoScale, audioScale } = buildDualWebmStreamInit(videoInit, audioInit);
  let started = false;
  /**
   * Emits the merged EBML/Segment/Info/Tracks prefix plus any clusters carried by the inits (once).
   * @returns {Array<Uint8Array>}
   */
  const start = () => {
    if (started) {
      return [];
    }
    started = true;
    const out = [...prefixParts];
    if (emitVideoInitClusters) {
      out.push(...splitWebmInitAndClusters(videoInit).clusters);
    }
    if (emitAudioInitClusters) {
      for (const cluster of splitWebmInitAndClusters(audioInit).clusters) {
        out.push(rewriteAudioClusterForMux(cluster, audioTrackNumber, audioScale, videoScale));
      }
    }
    return out;
  };
  return {
    start,
    pushPair(_index, videoBytes, audioBytes) {
      const out = start();
      if (videoBytes) {
        out.push(toUint8(videoBytes));
      }
      if (audioBytes) {
        out.push(rewriteAudioClusterForMux(audioBytes, audioTrackNumber, audioScale, videoScale));
      }
      return out;
    },
    finish() {
      return start();
    }
  };
}
