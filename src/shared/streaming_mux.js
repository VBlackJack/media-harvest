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
 * @param {new (options: object) => any} TransmuxerCtor
 * @returns {{
 *   push: (buf: ArrayBuffer | Uint8Array, options?: { discontinuity?: boolean }) => void,
 *   flush: (options?: { endTimeline?: boolean }) => { initSegment: Uint8Array | null, fragments: Array<Uint8Array> }
 * }}
 */
export function createIncrementalTsTransmuxer(TransmuxerCtor) {
  // mux.js builds its pipeline on the first push: flushing or ending a timeline before that throws,
  // so the instance is created lazily and an instance that never received a push is never flushed.
  let transmuxer = null;
  const initHolder = { initSegment: null };
  const chunks = [];
  const ensureTransmuxer = () => {
    if (!transmuxer) {
      transmuxer = new TransmuxerCtor({ keepOriginalTimestamps: false });
      transmuxer.on('data', (segment) => {
        if (!initHolder.initSegment && segment && segment.initSegment && segment.initSegment.byteLength > 0) {
          initHolder.initSegment = new Uint8Array(segment.initSegment);
        }
        if (segment && segment.data && segment.data.byteLength > 0) {
          chunks.push(new Uint8Array(segment.data));
        }
      });
    }
    return transmuxer;
  };
  return {
    push(buf, options = {}) {
      if (options.discontinuity && transmuxer && typeof transmuxer.endTimeline === 'function') {
        transmuxer.endTimeline();
        transmuxer.flush();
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
      return { initSegment: initHolder.initSegment, fragments: chunks.splice(0, chunks.length) };
    }
  };
}

/**
 * Builds a per-track TS collector that flushes every `windowSegments` segments, at
 * discontinuities and on the last segment.
 * @param {new (options: object) => any} TransmuxerCtor
 * @param {number} windowSegments
 */
function createWindowedTsCollector(TransmuxerCtor, windowSegments) {
  const transmuxer = createIncrementalTsTransmuxer(TransmuxerCtor);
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
    pushSegment(buf, isDiscontinuity, isLast) {
      // A discontinuity closes the previous timeline inside the transmuxer; its output is
      // returned by the next flush.
      transmuxer.push(buf, { discontinuity: Boolean(isDiscontinuity) });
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
  const videoCollector = !hasVideoInit && canTransmux ? createWindowedTsCollector(TransmuxerCtor, flushWindow) : null;
  const audioCollector = !hasAudioInit && canTransmux ? createWindowedTsCollector(TransmuxerCtor, flushWindow) : null;
  const audioInit = options.audioInit ? toUint8(options.audioInit) : null;
  const audioIsWebmOpus = Boolean(
    hasAudioInit && (audioMimeType === WEBM_AUDIO_MIME_TYPE || (audioInit && audioInit[0] === EBML_FIRST_BYTE))
  );

  let videoInitBytes = options.videoInit ? toUint8(options.videoInit) : null;
  const audioInitBytes = audioInit;
  let convertedAudioInit = null;
  let audioDecodeTimeTicks = 0;
  let audioSeqNum = 1;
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

  const convertAudio = (aBuf, index) => {
    if (audioIsWebmOpus && audioInitBytes) {
      const opusFmp4 = transmuxWebmOpusToFmp4Parts([audioInitBytes, aBuf], {
        baseMediaDecodeTime: audioDecodeTimeTicks,
        startSequenceNumber: audioSeqNum
      });
      if (!convertedAudioInit) {
        convertedAudioInit = opusFmp4.initSegment;
      }
      audioDecodeTimeTicks = opusFmp4.nextMediaDecodeTime;
      audioSeqNum = opusFmp4.nextSequenceNumber;
      return opusFmp4.dataChunks;
    }
    if (hasAudioInit) {
      return [toUint8(aBuf)];
    }
    if (looksLikeAdtsAudio(aBuf)) {
      let adtsParts;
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
      return adtsParts.dataChunks;
    }
    if (audioCollector) {
      const frags = audioCollector.pushSegment(
        aBuf,
        index > 0 && audioDiscontinuities.has(index),
        index === audioSegmentCount - 1
      );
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
      if (videoBytes) {
        if (hasVideoInit) {
          vFrags = [toUint8(videoBytes)];
        } else if (videoCollector) {
          vFrags = videoCollector.pushSegment(
            videoBytes,
            index > 0 && videoDiscontinuities.has(index),
            index === videoSegmentCount - 1
          );
          if (!videoInitBytes && videoCollector.initSegment) {
            videoInitBytes = videoCollector.initSegment;
          }
        }
      }
      if (audioBytes) {
        aFrags = convertAudio(audioBytes, index);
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
