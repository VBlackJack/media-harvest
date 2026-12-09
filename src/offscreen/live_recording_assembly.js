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

import { DEFAULT_FILENAMES, LIMITS, LIVE_SPOOL_ROLES } from '../config/constants.js';
import { CANCEL_REASON } from '../shared/fetch_utils.js';
import {
  createDualFmp4StreamMuxer,
  createDualWebmStreamMuxer,
  createIncrementalTsTransmuxer
} from '../shared/streaming_mux.js';
import { createOpfsSpool } from './opfs_spool.js';

const WEBM_EXTENSION = 'webm';
const WEBM_VIDEO_MIME_TYPE = 'video/webm';
const WEBM_AUDIO_MIME_TYPE = 'audio/webm';
const MP4_VIDEO_MIME_TYPE = 'video/mp4';
const TS_VIDEO_MIME_TYPE = 'video/mp2t';
const EMPTY_OUTPUT_ERROR = 'HLS_EMPTY';
const STREAM_TOO_LARGE_ERROR = 'STREAM_TOO_LARGE';
const READER_CONSUMED_ERROR = 'SPOOL_READER_CONSUMED';
const LIMITS_EMPTY_ERROR = 'LIVE_SEGMENT_LIMITS_EMPTY';
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];

/**
 * @param {Uint8Array | null | undefined} bytes
 * @returns {boolean}
 */
function startsWithEbmlMagic(bytes) {
  return Boolean(bytes) && bytes.byteLength >= EBML_MAGIC.length && EBML_MAGIC.every((b, i) => bytes[i] === b);
}

/**
 * @param {AbortSignal | null | undefined} cancelSignal
 */
function throwIfCancelled(cancelSignal) {
  if (cancelSignal && cancelSignal.aborted && cancelSignal.reason === CANCEL_REASON) {
    throw new Error(CANCEL_REASON);
  }
}

/**
 * Decides the output layout with the same predicates the whole-array assembler uses for VOD builds.
 * @param {object} mediaPlaylist
 * @param {object | null} audioPlaylist
 * @param {{ count: number, initSegment: Uint8Array | null }} videoReader
 * @param {{ count: number, initSegment: Uint8Array | null, headBytes: Uint8Array } | null} audioReader
 * @param {Function | undefined} TransmuxerCtor
 * @returns {{
 *   rawExtension: string,
 *   rawMimeType: string,
 *   dual: 'webm' | 'fmp4' | null,
 *   tsVideoOnly: boolean
 * }}
 */
function resolveLayout(mediaPlaylist, audioPlaylist, videoReader, audioReader, TransmuxerCtor) {
  const hasInitVideo = Boolean(mediaPlaylist.initSegmentUrl && videoReader.initSegment && videoReader.count > 0);
  const hasAudio = Boolean(audioPlaylist && audioReader && audioReader.count > 0);
  const videoIsWebm = mediaPlaylist.outputExtension === WEBM_EXTENSION || mediaPlaylist.mimeType === WEBM_VIDEO_MIME_TYPE;

  if (videoIsWebm) {
    const audioLooksWebm = hasAudio && (
      audioPlaylist.mimeType === WEBM_AUDIO_MIME_TYPE
      || audioPlaylist.outputExtension === WEBM_EXTENSION
      || startsWithEbmlMagic(audioReader.headBytes)
    );
    return {
      rawExtension: WEBM_EXTENSION,
      rawMimeType: WEBM_VIDEO_MIME_TYPE,
      dual: audioLooksWebm ? 'webm' : null,
      tsVideoOnly: false
    };
  }

  const rawExtension = mediaPlaylist.outputExtension || DEFAULT_FILENAMES.HLS_TS_EXT;
  const rawMimeType = rawExtension === DEFAULT_FILENAMES.HLS_FMP4_EXT ? MP4_VIDEO_MIME_TYPE : TS_VIDEO_MIME_TYPE;
  if (hasInitVideo) {
    return { rawExtension, rawMimeType, dual: hasAudio ? 'fmp4' : null, tsVideoOnly: false };
  }
  const isTs = !mediaPlaylist.initSegmentUrl && !mediaPlaylist.isProgressive;
  if (isTs && typeof TransmuxerCtor === 'function') {
    return { rawExtension, rawMimeType, dual: hasAudio ? 'fmp4' : null, tsVideoOnly: true };
  }
  return { rawExtension, rawMimeType, dual: null, tsVideoOnly: false };
}

/**
 * An output spool that fell back to memory holds the whole output at once, so it cannot take a
 * recording larger than the memory cap. Throws before anything is read; the attempt loop then falls
 * back to the raw handoff, which does not need the output in memory.
 * @param {{ isDiskBacked: boolean }} spool The output spool.
 * @param {...({ byteLength?: number } | null)} readers The raw readers the output is built from.
 */
function assertOutputFitsSpool(spool, ...readers) {
  if (spool.isDiskBacked) {
    return;
  }
  const inputBytes = readers.reduce(
    (sum, reader) => sum + (reader && Number.isFinite(reader.byteLength) ? reader.byteLength : 0),
    0
  );
  if (inputBytes > LIMITS.MAX_HLS_BUFFER_BYTES) {
    throw new Error(STREAM_TOO_LARGE_ERROR);
  }
}

/**
 * Feeds the segments pair by pair into a stream muxer and writes its output to a fresh spool.
 * Peak memory is one segment pair plus the muxer's own window.
 * @param {object} args
 * @returns {Promise<{ blob: Blob, byteLength: number, cleanup: () => Promise<void> }>}
 */
async function streamPairsToSpool({
  muxer,
  videoReader,
  audioReader,
  videoSkip,
  audioSkip,
  segmentLimits = null,
  mimeType,
  requestId,
  storageApi,
  cancelSignal
}) {
  const spool = await createOpfsSpool(requestId, mimeType, { storageApi, role: LIVE_SPOOL_ROLES.OUTPUT });
  try {
    assertOutputFitsSpool(spool, videoReader, audioReader);
    const writeParts = async (parts) => {
      for (const part of parts) {
        await spool.append(part);
      }
    };
    await writeParts(muxer.start());
    // After a size cap in a segment batch, each track ends at its own limit (the same number of segments
    // were kept from that batch on both tracks). Without limits the longer track sets the pair count.
    const videoEnd = segmentLimits ? Math.min(videoReader.count, segmentLimits.video) : videoReader.count;
    const audioEnd = audioReader && segmentLimits
      ? Math.min(audioReader.count, segmentLimits.audio)
      : (audioReader ? audioReader.count : 0);
    const videoCount = Math.max(0, videoEnd - videoSkip);
    const audioCount = audioReader ? Math.max(0, audioEnd - audioSkip) : 0;
    const pairCount = Math.max(videoCount, audioCount);
    if (segmentLimits && pairCount === 0) {
      // The limits leave no media segment: a file made of the track headers only must not be saved.
      throw new Error(LIMITS_EMPTY_ERROR);
    }
    for (let i = 0; i < pairCount; i += 1) {
      throwIfCancelled(cancelSignal);
      const videoBytes = i < videoCount ? await videoReader.readSegment(i + videoSkip) : null;
      const audioBytes = i < audioCount ? await audioReader.readSegment(i + audioSkip) : null;
      await writeParts(muxer.pushPair(i, videoBytes, audioBytes));
    }
    await writeParts(muxer.finish());
    const finalized = await spool.finalize();
    if (finalized.byteLength === 0) {
      throw new Error(EMPTY_OUTPUT_ERROR);
    }
    return { blob: finalized.blob, byteLength: finalized.byteLength, cleanup: () => spool.dispose() };
  } catch (err) {
    await spool.dispose().catch(() => {});
    throw err;
  }
}

/**
 * Streams a TS video-only recording through an incremental mux.js transmuxer, flushing per window.
 * @param {object} args
 * @returns {Promise<{ blob: Blob, byteLength: number, cleanup: () => Promise<void> }>}
 */
async function streamTsVideoOnlyToSpool({
  TransmuxerCtor,
  videoReader,
  concurrency,
  requestId,
  storageApi,
  cancelSignal
}) {
  const spool = await createOpfsSpool(requestId, MP4_VIDEO_MIME_TYPE, { storageApi, role: LIVE_SPOOL_ROLES.OUTPUT });
  try {
    assertOutputFitsSpool(spool, videoReader);
    const transmuxer = createIncrementalTsTransmuxer(TransmuxerCtor);
    let wroteInit = false;
    const flush = async (options) => {
      const flushed = transmuxer.flush(options);
      if (!wroteInit && flushed.initSegment) {
        wroteInit = true;
        await spool.append(flushed.initSegment);
      }
      for (const fragment of flushed.fragments) {
        await spool.append(fragment);
      }
    };
    const total = videoReader.count;
    let sinceFlush = 0;
    for (let i = 0; i < total; i += 1) {
      throwIfCancelled(cancelSignal);
      const bytes = await videoReader.readSegment(i);
      transmuxer.push(bytes, { discontinuity: i > 0 && videoReader.discontinuityIndices.has(i) });
      sinceFlush += 1;
      if (sinceFlush >= concurrency && i < total - 1) {
        sinceFlush = 0;
        await flush();
      }
    }
    await flush({ endTimeline: true });
    const finalized = await spool.finalize();
    if (finalized.byteLength === 0 || !wroteInit) {
      throw new Error(EMPTY_OUTPUT_ERROR);
    }
    return { blob: finalized.blob, byteLength: finalized.byteLength, cleanup: () => spool.dispose() };
  } catch (err) {
    await spool.dispose().catch(() => {});
    throw err;
  }
}

/**
 * Builds the final recording from the raw per-track spools without ever holding the whole stream
 * in memory. Layout rules match the VOD assembler. Attempts, in order: stream a dual-track mux,
 * stream a video-only transmux (TS), then hand off the raw video bytes as-is.
 *
 * Progressive layouts are not special-cased: they fall back to the video-only raw handoff.
 *
 * The caller keeps ownership of both readers except when `retainedRawVideo` is true: then the raw
 * video reader is the output and its `dispose` is the returned `cleanup`.
 *
 * `segmentLimits` (per-track segment counts to keep after a size cap in a batch) applies to the two-track
 * muxes only. The video-only TS transmux and the raw handoff drop the audio and keep every video segment.
 * @param {{
 *   mediaPlaylist: object,
 *   audioPlaylist: object | null,
 *   videoReader: object,
 *   audioReader: object | null,
 *   requestId: string,
 *   concurrency: number,
 *   cancelSignal: AbortSignal | null,
 *   TransmuxerCtor?: Function,
 *   segmentLimits?: { video: number, audio: number } | null,
 *   storageApi?: object
 * }} args
 * @returns {Promise<{
 *   blob: Blob,
 *   byteLength: number,
 *   outputExtension: string,
 *   cleanup: () => Promise<void>,
 *   retainedRawVideo: boolean
 * }>}
 */
export async function assembleLiveRecording(args) {
  const {
    mediaPlaylist,
    audioPlaylist,
    videoReader,
    audioReader,
    requestId,
    concurrency,
    cancelSignal,
    TransmuxerCtor,
    segmentLimits = null,
    storageApi
  } = args;
  const layout = resolveLayout(mediaPlaylist, audioPlaylist, videoReader, audioReader, TransmuxerCtor);
  const attempts = [];

  if (layout.dual === 'webm') {
    attempts.push(async () => {
      const videoHasInitFile = Boolean(mediaPlaylist.initSegmentUrl);
      const audioHasInitFile = Boolean(audioPlaylist.initSegmentUrl);
      const videoInit = videoHasInitFile ? videoReader.initSegment : await videoReader.readSegment(0);
      const audioInit = audioHasInitFile ? audioReader.initSegment : await audioReader.readSegment(0);
      if (!videoInit || !audioInit) {
        throw new Error(EMPTY_OUTPUT_ERROR);
      }
      const muxer = createDualWebmStreamMuxer({
        videoInit,
        audioInit,
        emitVideoInitClusters: !videoHasInitFile,
        emitAudioInitClusters: !audioHasInitFile
      });
      const output = await streamPairsToSpool({
        muxer,
        videoReader,
        audioReader,
        videoSkip: videoHasInitFile ? 0 : 1,
        audioSkip: audioHasInitFile ? 0 : 1,
        segmentLimits,
        mimeType: WEBM_VIDEO_MIME_TYPE,
        requestId,
        storageApi,
        cancelSignal
      });
      return { ...output, outputExtension: WEBM_EXTENSION };
    });
  } else if (layout.dual === 'fmp4') {
    attempts.push(async () => {
      const muxer = createDualFmp4StreamMuxer({
        TransmuxerCtor,
        videoInit: videoReader.initSegment,
        audioInit: audioReader.initSegment,
        audioMimeType: audioPlaylist.mimeType,
        videoDiscontinuities: videoReader.discontinuityIndices,
        audioDiscontinuities: audioReader.discontinuityIndices,
        flushWindowSegments: concurrency,
        maxPendingPairs: concurrency + LIMITS.STREAM_SAVER_MAX_PENDING_DUAL_PAIRS,
        rejectVideoInitWithAudio: true
      });
      const output = await streamPairsToSpool({
        muxer,
        videoReader,
        audioReader,
        videoSkip: 0,
        audioSkip: 0,
        segmentLimits,
        mimeType: MP4_VIDEO_MIME_TYPE,
        requestId,
        storageApi,
        cancelSignal
      });
      return { ...output, outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT };
    });
  }
  if (layout.tsVideoOnly) {
    attempts.push(async () => {
      const output = await streamTsVideoOnlyToSpool({
        TransmuxerCtor,
        videoReader,
        concurrency,
        requestId,
        storageApi,
        cancelSignal
      });
      return { ...output, outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT };
    });
  }

  let lastError = null;
  for (const attempt of attempts) {
    throwIfCancelled(cancelSignal);
    try {
      const output = await attempt();
      // The output is complete: the raw spools are no longer needed.
      await Promise.all([
        videoReader.dispose().catch(() => {}),
        audioReader ? audioReader.dispose().catch(() => {}) : Promise.resolve()
      ]);
      return { ...output, retainedRawVideo: false };
    } catch (err) {
      if (err && err.message === CANCEL_REASON) {
        throw err;
      }
      if (err && err.message === LIMITS_EMPTY_ERROR) {
        // No raw fallback: it would save a recording that ignores the limits. Fail like a recording that
        // hit the cap before its first segment.
        await Promise.all([
          videoReader.dispose().catch(() => {}),
          audioReader ? audioReader.dispose().catch(() => {}) : Promise.resolve()
        ]);
        throw new Error(STREAM_TOO_LARGE_ERROR);
      }
      throwIfCancelled(cancelSignal);
      if (lastError && err && err.message === READER_CONSUMED_ERROR) {
        // A memory reader was consumed by the failed attempt: surface the original failure.
        throw lastError;
      }
      lastError = err;
    }
  }

  // Last resort (and the zero-copy path): the raw video bytes are already the output.
  let rawBlob;
  try {
    const source = videoReader.blob;
    rawBlob = source.slice(0, source.size, layout.rawMimeType);
  } catch (err) {
    if (lastError && err && err.message === READER_CONSUMED_ERROR) {
      throw lastError;
    }
    throw err;
  }
  if (audioReader) {
    await audioReader.dispose().catch(() => {});
  }
  return {
    blob: rawBlob,
    byteLength: rawBlob.size,
    outputExtension: layout.rawExtension,
    cleanup: () => videoReader.dispose(),
    retainedRawVideo: true
  };
}
