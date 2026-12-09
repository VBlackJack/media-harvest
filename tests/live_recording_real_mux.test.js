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
 * Runs assembleLiveRecording on real media fixtures with the real vendored mux.js, over readers
 * built by the real live segment spool. Every other test of the assembly uses a fake transmuxer;
 * only the last test here does too, on purpose, to force a failed transmux.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../src/config/constants.js';
import { assembleLiveRecording } from '../src/offscreen/live_recording_assembly.js';
import { transmuxAdtsSegmentsToFmp4Parts } from '../src/shared/adts_transmuxer.js';
import { describeWebm, WEBM_TRACK_TYPE_AUDIO, WEBM_TRACK_TYPE_VIDEO } from '../scripts/e2e/containers.mjs';
import {
  AAC_SAMPLES_PER_FRAME,
  buildAdtsSegments,
  buildReader,
  buildTsVideoSegments,
  buildWebmCluster,
  buildWebmInit,
  concatBytes,
  createMemoryStorage,
  describeFmp4,
  loadMuxjs,
  readWebmClusters,
  totalSamples
} from './live_media_fixtures.js';

const { Transmuxer } = loadMuxjs();

const SEGMENT_COUNT = 5;
const FRAMES_PER_SEGMENT = 6;
const AUDIO_FRAMES_PER_SEGMENT = 9;
const FLUSH_WINDOW = 2;
const WEBM_SEGMENT_COUNT = 4;
const WEBM_VIDEO_CLUSTERS_PER_SEGMENT = 2;
const WEBM_VIDEO_BLOCKS_PER_CLUSTER = 3;
const WEBM_AUDIO_BLOCKS_PER_CLUSTER = 4;
const WEBM_CLUSTER_SPACING_MS = 100;
const WEBM_MERGED_AUDIO_TRACK_NUMBER = 2;
/** Audio ticks are half as long as the 1 ms video ticks, so raw audio timestamps are doubled. */
const WEBM_AUDIO_TIMESTAMP_SCALE = 500000;
const WEBM_AUDIO_TICKS_PER_VIDEO_TICK = 2;
const DISCONTINUITY_INDEX = 3;
const DISCONTINUITY_FLUSH_WINDOWS = [1, 2, SEGMENT_COUNT];
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];
const MP4_MIME = 'video/mp4';
const TS_MIME = 'video/mp2t';
const WEBM_MIME = 'video/webm';
const AUDIO_WEBM_MIME = 'audio/webm';
const AUDIO_MP4_MIME = 'audio/mp4';
const AUDIO_AAC_MIME = 'audio/aac';
const EXTENSION_MP4 = 'mp4';
const EXTENSION_WEBM = 'webm';
const READER_DISPOSED_PATTERN = /SPOOL_READER_DISPOSED/;
const EMPTY_OUTPUT_ERROR = 'HLS_EMPTY';

/**
 * @param {{ blob: Blob }} result
 * @returns {Promise<Uint8Array>}
 */
async function outputBytes(result) {
  return new Uint8Array(await result.blob.arrayBuffer());
}

/**
 * Calls assembleLiveRecording with the real mux.js and a fresh in-memory OPFS.
 * @param {object} args
 * @returns {Promise<object>}
 */
function assemble(args) {
  return assembleLiveRecording({
    requestId: 'live-real-mux',
    concurrency: FLUSH_WINDOW,
    cancelSignal: null,
    TransmuxerCtor: Transmuxer,
    audioPlaylist: null,
    audioReader: null,
    ...args
  });
}

/**
 * Asserts the layout of a fragmented MP4: ftyp, moov, then only moof/mdat pairs.
 * @param {Uint8Array} bytes
 * @returns {ReturnType<typeof describeFmp4>}
 */
function assertFragmentedLayout(bytes) {
  const description = describeFmp4(bytes);
  const [first, second, ...rest] = description.topLevelTypes;
  assert.equal(first, 'ftyp');
  assert.equal(second, 'moov');
  assert.ok(rest.length >= 2, 'at least one moof/mdat pair follows the init segment');
  assert.equal(rest.length % 2, 0, 'boxes after moov come in pairs');
  rest.forEach((type, i) => assert.equal(type, i % 2 === 0 ? 'moof' : 'mdat'));
  return description;
}

/**
 * @param {Array<{ baseDecodeTime: number }>} fragments
 * @returns {boolean}
 */
function isStrictlyIncreasing(fragments) {
  return fragments.every((fragment, i) => i === 0 || fragment.baseDecodeTime > fragments[i - 1].baseDecodeTime);
}

/**
 * Asserts the raw spools are gone (only the output file remains) and cleanup removes the last one.
 * @param {ReturnType<typeof createMemoryStorage>} rig
 * @param {Array<{ readSegment: (i: number) => Promise<Uint8Array> }>} readers
 * @param {{ cleanup: () => Promise<void> }} result
 */
async function assertRawReadersDisposed(rig, readers, result) {
  for (const reader of readers) {
    await assert.rejects(reader.readSegment(0), READER_DISPOSED_PATTERN);
  }
  assert.equal(rig.files.size, 1, 'only the output file is left');
  await result.cleanup();
  assert.equal(rig.files.size, 0, 'cleanup removes the output file');
}

test('real TS video only becomes an fMP4 with one video track and every frame', async () => {
  const rig = createMemoryStorage();
  const segments = buildTsVideoSegments({ segmentCount: SEGMENT_COUNT, framesPerSegment: FRAMES_PER_SEGMENT });
  const videoReader = await buildReader({
    storageApi: rig.storage, requestId: 'ts-video', role: 'v', mimeType: TS_MIME, segments
  });
  const result = await assemble({
    mediaPlaylist: { outputExtension: 'ts' },
    videoReader,
    storageApi: rig.storage
  });

  assert.equal(result.outputExtension, EXTENSION_MP4);
  assert.equal(result.retainedRawVideo, false);
  assert.equal(result.blob.type, MP4_MIME);
  assert.equal(result.byteLength, result.blob.size);

  const description = assertFragmentedLayout(await outputBytes(result));
  assert.deepEqual(description.tracks.map((track) => track.handler), ['vide']);
  const [{ trackId }] = description.tracks;
  assert.ok(description.fragments.every((fragment) => fragment.trackId === trackId));
  assert.equal(totalSamples(description, trackId), SEGMENT_COUNT * FRAMES_PER_SEGMENT);
  assert.ok(isStrictlyIncreasing(description.fragments), 'tfdt decode times strictly increase');
  assert.ok(
    description.fragments.length > 1,
    'a flush window smaller than the segment count yields several fragments'
  );
  await assertRawReadersDisposed(rig, [videoReader], result);
});

test('real TS video plus fMP4 audio with an init segment merges into two tracks', async () => {
  const rig = createMemoryStorage();
  const videoSegments = buildTsVideoSegments({ segmentCount: SEGMENT_COUNT, framesPerSegment: FRAMES_PER_SEGMENT });
  // The audio rendition is an fMP4 with its own init: derive it from the ADTS fixture, one fragment per segment.
  const adtsSegments = buildAdtsSegments({ segmentCount: SEGMENT_COUNT, framesPerSegment: AUDIO_FRAMES_PER_SEGMENT });
  let audioInit = null;
  let decodeTime = 0;
  let sequence = 1;
  const audioFragments = [];
  for (const adts of adtsSegments) {
    const parts = transmuxAdtsSegmentsToFmp4Parts([adts], {
      baseMediaDecodeTime: decodeTime,
      startSequenceNumber: sequence
    });
    audioInit = audioInit || parts.initSegment;
    audioFragments.push(...parts.dataChunks);
    decodeTime = parts.nextMediaDecodeTime;
    sequence = parts.nextSequenceNumber;
  }
  const videoReader = await buildReader({
    storageApi: rig.storage, requestId: 'ts-fmp4-audio', role: 'v', mimeType: TS_MIME, segments: videoSegments
  });
  const audioReader = await buildReader({
    storageApi: rig.storage,
    requestId: 'ts-fmp4-audio',
    role: 'a',
    mimeType: AUDIO_MP4_MIME,
    init: audioInit,
    segments: audioFragments
  });
  const result = await assemble({
    mediaPlaylist: { outputExtension: 'ts' },
    audioPlaylist: { mimeType: AUDIO_MP4_MIME, initSegmentUrl: 'https://cdn.example.com/audio/init.mp4' },
    videoReader,
    audioReader,
    storageApi: rig.storage
  });

  assert.equal(result.outputExtension, EXTENSION_MP4);
  assert.equal(result.retainedRawVideo, false);
  const description = assertFragmentedLayout(await outputBytes(result));
  assert.deepEqual(description.tracks.map((track) => track.handler), ['vide', 'soun']);
  const [video, audio] = description.tracks;
  assert.notEqual(video.trackId, audio.trackId);
  assert.equal(audio.trackId, video.trackId + 1, 'the audio track takes the next free id');
  const videoFragments = description.fragments.filter((fragment) => fragment.trackId === video.trackId);
  const audioTrackFragments = description.fragments.filter((fragment) => fragment.trackId === audio.trackId);
  assert.equal(videoFragments.length + audioTrackFragments.length, description.fragments.length);
  assert.equal(totalSamples(description, video.trackId), SEGMENT_COUNT * FRAMES_PER_SEGMENT);
  assert.equal(totalSamples(description, audio.trackId), SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
  assert.ok(isStrictlyIncreasing(videoFragments));
  assert.ok(isStrictlyIncreasing(audioTrackFragments));
  // Each audio fragment starts where the previous one ended: one AAC frame is 1024 ticks.
  let expectedStart = 0;
  for (const fragment of audioTrackFragments) {
    assert.equal(fragment.baseDecodeTime, expectedStart);
    expectedStart += fragment.sampleCount * AAC_SAMPLES_PER_FRAME;
  }
  await assertRawReadersDisposed(rig, [videoReader, audioReader], result);
});

test('real TS video + packed ADTS audio gives two tracks', async () => {
  const rig = createMemoryStorage();
  const videoSegments = buildTsVideoSegments({ segmentCount: SEGMENT_COUNT, framesPerSegment: FRAMES_PER_SEGMENT });
  const adtsSegments = buildAdtsSegments({ segmentCount: SEGMENT_COUNT, framesPerSegment: AUDIO_FRAMES_PER_SEGMENT });
  const videoReader = await buildReader({
    storageApi: rig.storage, requestId: 'ts-adts-audio', role: 'v', mimeType: TS_MIME, segments: videoSegments
  });
  const audioReader = await buildReader({
    storageApi: rig.storage, requestId: 'ts-adts-audio', role: 'a', mimeType: AUDIO_AAC_MIME, segments: adtsSegments
  });
  const result = await assemble({
    mediaPlaylist: { outputExtension: 'ts' },
    audioPlaylist: { mimeType: AUDIO_AAC_MIME },
    videoReader,
    audioReader,
    storageApi: rig.storage
  });

  assert.equal(result.outputExtension, EXTENSION_MP4);
  assert.equal(result.retainedRawVideo, false);
  const description = assertFragmentedLayout(await outputBytes(result));
  assert.deepEqual(description.tracks.map((track) => track.handler), ['vide', 'soun']);
  const [video, audio] = description.tracks;
  assert.equal(totalSamples(description, video.trackId), SEGMENT_COUNT * FRAMES_PER_SEGMENT);
  assert.equal(totalSamples(description, audio.trackId), SEGMENT_COUNT * AUDIO_FRAMES_PER_SEGMENT);
  await assertRawReadersDisposed(rig, [videoReader, audioReader], result);
});

for (const concurrency of DISCONTINUITY_FLUSH_WINDOWS) {
  test(`real TS video across a discontinuity keeps every frame (flush window ${concurrency})`, async () => {
    const rig = createMemoryStorage();
    // The second part comes from an encoder restart: its timestamps start over from the first frame.
    const beforeBreak = buildTsVideoSegments({ segmentCount: DISCONTINUITY_INDEX, framesPerSegment: FRAMES_PER_SEGMENT });
    const afterBreak = buildTsVideoSegments({
      segmentCount: SEGMENT_COUNT - DISCONTINUITY_INDEX,
      framesPerSegment: FRAMES_PER_SEGMENT,
      firstFrameIndex: DISCONTINUITY_INDEX * FRAMES_PER_SEGMENT
    });
    const videoReader = await buildReader({
      storageApi: rig.storage,
      requestId: 'ts-discontinuity',
      role: 'v',
      mimeType: TS_MIME,
      segments: [...beforeBreak, ...afterBreak],
      discontinuities: [DISCONTINUITY_INDEX]
    });
    assert.deepEqual([...videoReader.discontinuityIndices], [DISCONTINUITY_INDEX]);
    const result = await assemble({
      mediaPlaylist: { outputExtension: 'ts' },
      videoReader,
      concurrency,
      storageApi: rig.storage
    });

    assert.equal(result.outputExtension, EXTENSION_MP4);
    assert.equal(result.retainedRawVideo, false);
    const description = assertFragmentedLayout(await outputBytes(result));
    assert.equal(description.tracks.length, 1);
    assert.equal(totalSamples(description, description.tracks[0].trackId), SEGMENT_COUNT * FRAMES_PER_SEGMENT);
    await assertRawReadersDisposed(rig, [videoReader], result);
  });
}

test('real dual WebM keeps every video and audio block on its own track', async () => {
  const rig = createMemoryStorage();
  const videoInit = buildWebmInit({ trackType: WEBM_TRACK_TYPE_VIDEO, codec: 'V_VP8' });
  const audioInit = buildWebmInit({
    trackType: WEBM_TRACK_TYPE_AUDIO,
    codec: 'A_OPUS',
    timestampScale: WEBM_AUDIO_TIMESTAMP_SCALE
  });
  const videoSegments = Array.from({ length: WEBM_SEGMENT_COUNT }, (_, s) => concatBytes(
    Array.from({ length: WEBM_VIDEO_CLUSTERS_PER_SEGMENT }, (__, c) => buildWebmCluster({
      timestamp: ((s * WEBM_VIDEO_CLUSTERS_PER_SEGMENT) + c) * WEBM_CLUSTER_SPACING_MS,
      blockCount: WEBM_VIDEO_BLOCKS_PER_CLUSTER
    }))
  ));
  // Exactly one cluster per audio segment.
  const audioSegments = Array.from({ length: WEBM_SEGMENT_COUNT }, (_, s) => buildWebmCluster({
    timestamp: s * WEBM_VIDEO_CLUSTERS_PER_SEGMENT * WEBM_CLUSTER_SPACING_MS * WEBM_AUDIO_TICKS_PER_VIDEO_TICK,
    blockCount: WEBM_AUDIO_BLOCKS_PER_CLUSTER
  }));
  const videoReader = await buildReader({
    storageApi: rig.storage, requestId: 'webm-dual', role: 'v', mimeType: WEBM_MIME, init: videoInit, segments: videoSegments
  });
  const audioReader = await buildReader({
    storageApi: rig.storage, requestId: 'webm-dual', role: 'a', mimeType: AUDIO_WEBM_MIME, init: audioInit, segments: audioSegments
  });
  const result = await assemble({
    mediaPlaylist: { initSegmentUrl: 'https://cdn.example.com/video/init.webm', outputExtension: EXTENSION_WEBM, mimeType: WEBM_MIME },
    audioPlaylist: { initSegmentUrl: 'https://cdn.example.com/audio/init.webm', outputExtension: EXTENSION_WEBM, mimeType: AUDIO_WEBM_MIME },
    videoReader,
    audioReader,
    storageApi: rig.storage
  });

  assert.equal(result.outputExtension, EXTENSION_WEBM);
  assert.equal(result.retainedRawVideo, false);
  assert.equal(result.blob.type, WEBM_MIME);
  const bytes = await outputBytes(result);
  assert.deepEqual([...bytes.subarray(0, EBML_MAGIC.length)], EBML_MAGIC);
  const description = describeWebm(bytes);
  assert.deepEqual(description.trackTypes, [WEBM_TRACK_TYPE_VIDEO, WEBM_TRACK_TYPE_AUDIO]);
  assert.equal(description.tracks[1].number, WEBM_MERGED_AUDIO_TRACK_NUMBER);
  assert.equal(
    description.tracks[0].blockCount,
    WEBM_SEGMENT_COUNT * WEBM_VIDEO_CLUSTERS_PER_SEGMENT * WEBM_VIDEO_BLOCKS_PER_CLUSTER
  );
  assert.equal(description.tracks[1].blockCount, WEBM_SEGMENT_COUNT * WEBM_AUDIO_BLOCKS_PER_CLUSTER);
  assert.equal(description.clusterCount, WEBM_SEGMENT_COUNT * (WEBM_VIDEO_CLUSTERS_PER_SEGMENT + 1));
  // Audio clusters are rewritten against the video time scale: raw ticks of 0.5 ms become 1 ms ticks.
  const audioClusters = readWebmClusters(bytes).filter((cluster) => cluster.trackNumber === WEBM_MERGED_AUDIO_TRACK_NUMBER);
  assert.deepEqual(
    audioClusters.map((cluster) => cluster.timestamp),
    Array.from({ length: WEBM_SEGMENT_COUNT }, (_, s) => s * WEBM_VIDEO_CLUSTERS_PER_SEGMENT * WEBM_CLUSTER_SPACING_MS)
  );
  await assertRawReadersDisposed(rig, [videoReader, audioReader], result);
});

/**
 * Builds a WebM audio rendition without a separate init file: the first fetched file holds the
 * init and a leading cluster, the others are bare clusters.
 * @param {number} segmentCount Number of bare clusters after the first file.
 * @returns {Array<Uint8Array>}
 */
function buildInlineInitAudioSegments(segmentCount) {
  const first = buildWebmInit({
    trackType: WEBM_TRACK_TYPE_AUDIO,
    codec: 'A_OPUS',
    clusters: [buildWebmCluster({ timestamp: 0, blockCount: WEBM_AUDIO_BLOCKS_PER_CLUSTER })]
  });
  const rest = Array.from({ length: segmentCount }, (_, s) => buildWebmCluster({
    timestamp: (s + 1) * WEBM_CLUSTER_SPACING_MS,
    blockCount: WEBM_AUDIO_BLOCKS_PER_CLUSTER
  }));
  return [first, ...rest];
}

test('audio is detected as WebM from the EBML magic in its head bytes alone', async () => {
  const rig = createMemoryStorage();
  const videoInit = buildWebmInit({ trackType: WEBM_TRACK_TYPE_VIDEO, codec: 'V_VP8' });
  const videoSegments = Array.from({ length: WEBM_SEGMENT_COUNT }, (_, s) => buildWebmCluster({
    timestamp: s * WEBM_CLUSTER_SPACING_MS,
    blockCount: WEBM_VIDEO_BLOCKS_PER_CLUSTER
  }));
  const audioSegments = buildInlineInitAudioSegments(WEBM_SEGMENT_COUNT);
  const videoReader = await buildReader({
    storageApi: rig.storage, requestId: 'webm-magic', role: 'v', mimeType: WEBM_MIME, init: videoInit, segments: videoSegments
  });
  const audioReader = await buildReader({
    storageApi: rig.storage, requestId: 'webm-magic', role: 'a', mimeType: 'application/octet-stream', segments: audioSegments
  });
  assert.deepEqual([...audioReader.headBytes.subarray(0, EBML_MAGIC.length)], EBML_MAGIC);
  const result = await assemble({
    mediaPlaylist: { initSegmentUrl: 'https://cdn.example.com/video/init.webm', outputExtension: EXTENSION_WEBM, mimeType: WEBM_MIME },
    // No mime type, no extension and no init URL: only the bytes say that the audio is WebM.
    audioPlaylist: {},
    videoReader,
    audioReader,
    storageApi: rig.storage
  });

  assert.equal(result.outputExtension, EXTENSION_WEBM);
  assert.equal(result.retainedRawVideo, false);
  const description = describeWebm(await outputBytes(result));
  assert.deepEqual(description.trackTypes, [WEBM_TRACK_TYPE_VIDEO, WEBM_TRACK_TYPE_AUDIO]);
  assert.equal(description.tracks[1].number, WEBM_MERGED_AUDIO_TRACK_NUMBER);
  assert.equal(description.tracks[0].blockCount, WEBM_SEGMENT_COUNT * WEBM_VIDEO_BLOCKS_PER_CLUSTER);
  assert.equal(
    description.tracks[1].blockCount,
    (WEBM_SEGMENT_COUNT + 1) * WEBM_AUDIO_BLOCKS_PER_CLUSTER,
    'the cluster carried by the first audio file is kept'
  );
  await assertRawReadersDisposed(rig, [videoReader, audioReader], result);
});

test('audio without a WebM hint and without the EBML magic leaves the raw WebM video as the output', async () => {
  const rig = createMemoryStorage();
  const videoInit = buildWebmInit({ trackType: WEBM_TRACK_TYPE_VIDEO, codec: 'V_VP8' });
  const videoSegments = Array.from({ length: WEBM_SEGMENT_COUNT }, (_, s) => buildWebmCluster({
    timestamp: s * WEBM_CLUSTER_SPACING_MS,
    blockCount: WEBM_VIDEO_BLOCKS_PER_CLUSTER
  }));
  const videoReader = await buildReader({
    storageApi: rig.storage, requestId: 'webm-control', role: 'v', mimeType: WEBM_MIME, init: videoInit, segments: videoSegments
  });
  const audioReader = await buildReader({
    storageApi: rig.storage,
    requestId: 'webm-control',
    role: 'a',
    mimeType: 'application/octet-stream',
    segments: buildAdtsSegments({ segmentCount: WEBM_SEGMENT_COUNT, framesPerSegment: AUDIO_FRAMES_PER_SEGMENT })
  });
  const result = await assemble({
    mediaPlaylist: { initSegmentUrl: 'https://cdn.example.com/video/init.webm', outputExtension: EXTENSION_WEBM, mimeType: WEBM_MIME },
    audioPlaylist: {},
    videoReader,
    audioReader,
    storageApi: rig.storage
  });

  assert.equal(result.retainedRawVideo, true);
  assert.equal(result.outputExtension, EXTENSION_WEBM);
  assert.deepEqual(describeWebm(await outputBytes(result)).trackTypes, [WEBM_TRACK_TYPE_VIDEO]);
  await result.cleanup();
});

test('a consumed memory reader after a failed video-only transmux surfaces the transmux error', async () => {
  // Without OPFS the readers hold the segments in memory and release each one as it is read.
  const memoryStorage = {};
  class SilentTransmuxer {
    on() {}
    push() {}
    flush() {}
    endTimeline() {}
  }
  const videoReader = await buildReader({
    storageApi: memoryStorage,
    requestId: 'memory-consumed',
    role: 'v',
    mimeType: TS_MIME,
    segments: buildTsVideoSegments({ segmentCount: SEGMENT_COUNT, framesPerSegment: FRAMES_PER_SEGMENT })
  });
  assert.equal(videoReader.count, SEGMENT_COUNT);
  await assert.rejects(
    assemble({
      mediaPlaylist: { outputExtension: 'ts' },
      videoReader,
      TransmuxerCtor: SilentTransmuxer,
      storageApi: memoryStorage
    }),
    { message: EMPTY_OUTPUT_ERROR }
  );
});

/**
 * A reader that claims a byte length without holding any bytes, so the size guard can be checked
 * without allocating the recording. `reads` counts the segments the assembly asked for.
 * @param {{ byteLength: number, initSegment?: Uint8Array | null, segment?: Uint8Array, count?: number }} options
 * @returns {{ state: { reads: number, disposed: boolean }, reader: object }}
 */
function buildFakeSizedReader({ byteLength, initSegment = null, segment = new Uint8Array([0, 0, 0, 0]), count = 2 }) {
  const state = { reads: 0, disposed: false };
  return {
    state,
    reader: {
      byteLength,
      count,
      initSegment,
      headBytes: initSegment ? initSegment.slice(0, EBML_MAGIC.length) : new Uint8Array(0),
      discontinuityIndices: new Set(),
      blob: new Blob([new Uint8Array([1, 2, 3])]),
      async readSegment() {
        state.reads += 1;
        return segment;
      },
      async dispose() {
        state.disposed = true;
      }
    }
  };
}

/**
 * Fake sized WebM video and audio readers with valid inits, so a muxer that is allowed to run reads them.
 * @param {number} videoBytes
 * @param {number} audioBytes
 * @returns {{ video: ReturnType<typeof buildFakeSizedReader>, audio: ReturnType<typeof buildFakeSizedReader>, playlists: object }}
 */
function buildSizedWebmPair(videoBytes, audioBytes) {
  const video = buildFakeSizedReader({
    byteLength: videoBytes,
    initSegment: buildWebmInit({ trackType: WEBM_TRACK_TYPE_VIDEO, codec: 'V_VP8' }),
    segment: buildWebmCluster({ timestamp: 0, blockCount: 2 })
  });
  const audio = buildFakeSizedReader({
    byteLength: audioBytes,
    initSegment: buildWebmInit({ trackType: WEBM_TRACK_TYPE_AUDIO, codec: 'A_OPUS' }),
    segment: buildWebmCluster({ timestamp: 0, blockCount: 2 })
  });
  return {
    video,
    audio,
    playlists: {
      mediaPlaylist: { outputExtension: EXTENSION_WEBM, initSegmentUrl: 'https://cdn.example.com/v_init.webm' },
      audioPlaylist: { mimeType: AUDIO_WEBM_MIME, initSegmentUrl: 'https://cdn.example.com/a_init.webm' }
    }
  };
}

test('an in-memory output spool refuses a dual recording above the memory cap and hands off the raw video', async () => {
  const half = LIMITS.MAX_HLS_BUFFER_BYTES / 2 + 1;
  const { video, audio, playlists } = buildSizedWebmPair(half, half);
  const result = await assemble({
    ...playlists,
    videoReader: video.reader,
    audioReader: audio.reader,
    storageApi: {}
  });
  assert.equal(video.state.reads, 0, 'nothing is read before the guard refuses');
  assert.equal(audio.state.reads, 0);
  assert.equal(result.retainedRawVideo, true);
  assert.equal(result.outputExtension, EXTENSION_WEBM);
  assert.equal(audio.state.disposed, true);
  assert.equal(video.state.disposed, false, 'the raw video reader is the output');
});

test('an in-memory output spool refuses a video-only transmux above the memory cap and hands off the raw video', async () => {
  const video = buildFakeSizedReader({ byteLength: LIMITS.MAX_HLS_BUFFER_BYTES + 1 });
  const result = await assemble({
    mediaPlaylist: { outputExtension: 'ts' },
    videoReader: video.reader,
    storageApi: {}
  });
  assert.equal(video.state.reads, 0);
  assert.equal(result.retainedRawVideo, true);
  assert.equal(result.outputExtension, 'ts');
});

test('an in-memory output spool accepts a recording that fits the memory cap', async () => {
  const { video, audio, playlists } = buildSizedWebmPair(1024, 1024);
  const result = await assemble({
    ...playlists,
    videoReader: video.reader,
    audioReader: audio.reader,
    storageApi: {}
  });
  assert.ok(video.state.reads > 0, 'the attempt reads the segments when the size fits');
  assert.equal(result.retainedRawVideo, false);
});

test('a disk output spool streams a recording above the memory cap without the size guard', async () => {
  const rig = createMemoryStorage();
  const half = LIMITS.MAX_HLS_BUFFER_BYTES / 2 + 1;
  const { video, audio, playlists } = buildSizedWebmPair(half, half);
  const result = await assemble({
    ...playlists,
    videoReader: video.reader,
    audioReader: audio.reader,
    storageApi: rig.storage
  });
  assert.ok(video.state.reads > 0, 'the muxer is fed from the disk readers');
  assert.equal(result.retainedRawVideo, false);
});

/**
 * Builds a dual WebM recording whose segments are spooled in full, with init files on both tracks.
 * @param {ReturnType<typeof createMemoryStorage>} rig
 * @param {string} requestId
 */
async function buildDualWebmReaders(rig, requestId) {
  const videoInit = buildWebmInit({ trackType: WEBM_TRACK_TYPE_VIDEO, codec: 'V_VP8' });
  const audioInit = buildWebmInit({
    trackType: WEBM_TRACK_TYPE_AUDIO,
    codec: 'A_OPUS',
    timestampScale: WEBM_AUDIO_TIMESTAMP_SCALE
  });
  const videoSegments = Array.from({ length: WEBM_SEGMENT_COUNT }, (_, s) => buildWebmCluster({
    timestamp: s * WEBM_CLUSTER_SPACING_MS,
    blockCount: WEBM_VIDEO_BLOCKS_PER_CLUSTER
  }));
  const audioSegments = Array.from({ length: WEBM_SEGMENT_COUNT }, (_, s) => buildWebmCluster({
    timestamp: s * WEBM_CLUSTER_SPACING_MS * WEBM_AUDIO_TICKS_PER_VIDEO_TICK,
    blockCount: WEBM_AUDIO_BLOCKS_PER_CLUSTER
  }));
  return {
    videoReader: await buildReader({
      storageApi: rig.storage, requestId, role: 'v', mimeType: WEBM_MIME, init: videoInit, segments: videoSegments
    }),
    audioReader: await buildReader({
      storageApi: rig.storage, requestId, role: 'a', mimeType: AUDIO_WEBM_MIME, init: audioInit, segments: audioSegments
    })
  };
}

const WEBM_DUAL_PLAYLISTS = {
  mediaPlaylist: { initSegmentUrl: 'https://cdn.example.com/video/init.webm', outputExtension: EXTENSION_WEBM, mimeType: WEBM_MIME },
  audioPlaylist: { initSegmentUrl: 'https://cdn.example.com/audio/init.webm', outputExtension: EXTENSION_WEBM, mimeType: AUDIO_WEBM_MIME }
};

test('segment limits end each track of a dual WebM at its own count', async () => {
  const rig = createMemoryStorage();
  const readers = await buildDualWebmReaders(rig, 'webm-limits');
  const result = await assemble({
    ...WEBM_DUAL_PLAYLISTS,
    ...readers,
    segmentLimits: { video: WEBM_SEGMENT_COUNT, audio: 2 },
    storageApi: rig.storage
  });
  const description = describeWebm(await outputBytes(result));
  assert.equal(description.tracks[0].blockCount, WEBM_SEGMENT_COUNT * WEBM_VIDEO_BLOCKS_PER_CLUSTER);
  assert.equal(description.tracks[1].blockCount, 2 * WEBM_AUDIO_BLOCKS_PER_CLUSTER, 'the audio limit is applied');
});

test('without segment limits the longer track of a dual WebM keeps its tail', async () => {
  const rig = createMemoryStorage();
  const readers = await buildDualWebmReaders(rig, 'webm-no-limits');
  await readers.audioReader.dispose();
  const audioReader = await buildReader({
    storageApi: rig.storage,
    requestId: 'webm-no-limits-short',
    role: 'a',
    mimeType: AUDIO_WEBM_MIME,
    init: buildWebmInit({ trackType: WEBM_TRACK_TYPE_AUDIO, codec: 'A_OPUS', timestampScale: WEBM_AUDIO_TIMESTAMP_SCALE }),
    segments: [buildWebmCluster({ timestamp: 0, blockCount: WEBM_AUDIO_BLOCKS_PER_CLUSTER })]
  });
  const result = await assemble({ ...WEBM_DUAL_PLAYLISTS, videoReader: readers.videoReader, audioReader, storageApi: rig.storage });
  const description = describeWebm(await outputBytes(result));
  assert.equal(description.tracks[0].blockCount, WEBM_SEGMENT_COUNT * WEBM_VIDEO_BLOCKS_PER_CLUSTER);
  assert.equal(description.tracks[1].blockCount, WEBM_AUDIO_BLOCKS_PER_CLUSTER);
});

test('segment limits that leave only the inline init cluster of a dual WebM fail instead of saving a header-only file', async () => {
  const rig = createMemoryStorage();
  // No init file on either track: the first spooled file of each is the init, so a limit of 1 keeps no media.
  const videoReader = await buildReader({
    storageApi: rig.storage,
    requestId: 'webm-header-only',
    role: 'v',
    mimeType: WEBM_MIME,
    segments: [
      buildWebmInit({
        trackType: WEBM_TRACK_TYPE_VIDEO,
        codec: 'V_VP8',
        clusters: [buildWebmCluster({ timestamp: 0, blockCount: WEBM_VIDEO_BLOCKS_PER_CLUSTER })]
      }),
      buildWebmCluster({ timestamp: WEBM_CLUSTER_SPACING_MS, blockCount: WEBM_VIDEO_BLOCKS_PER_CLUSTER })
    ]
  });
  const audioReader = await buildReader({
    storageApi: rig.storage,
    requestId: 'webm-header-only',
    role: 'a',
    mimeType: 'application/octet-stream',
    segments: buildInlineInitAudioSegments(1)
  });
  await assert.rejects(
    assemble({
      mediaPlaylist: { outputExtension: EXTENSION_WEBM, mimeType: WEBM_MIME },
      audioPlaylist: {},
      videoReader,
      audioReader,
      segmentLimits: { video: 1, audio: 1 },
      storageApi: rig.storage
    }),
    /STREAM_TOO_LARGE/
  );
});
