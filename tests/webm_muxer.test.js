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
import {
  buildEbmlElement,
  countTracksInWebmInit,
  mergeWebmVideoAndAudioParts,
  parseEbmlElements,
  rewriteAudioClusterForMux,
  splitWebmInitAndClusters
} from '../src/shared/webm_muxer.js';

function uintBytes(val) {
  if (val === 0) {
    return new Uint8Array([0]);
  }
  const arr = [];
  let rem = val;
  while (rem > 0) {
    arr.unshift(rem & 0xff);
    rem = Math.floor(rem / 256);
  }
  return new Uint8Array(arr);
}

function makeSimpleBlock(trackNum, payloadByte) {
  return buildEbmlElement(0xa3, [new Uint8Array([0x80 | trackNum, 0x00, 0x10, 0x80, payloadByte])]);
}

function makeCluster(timestamp, blocks) {
  return buildEbmlElement(0x1f43b675, [
    buildEbmlElement(0xe7, [uintBytes(timestamp)]),
    ...blocks
  ]);
}

function makeWebmStream({ trackType, timestampScale = 1000000, clusters = [] }) {
  const ebml = buildEbmlElement(0x1a45dfa3, [
    buildEbmlElement(0x4286, [new Uint8Array([1])])
  ]);
  const info = buildEbmlElement(0x1549a966, [
    buildEbmlElement(0x2ad7b1, [uintBytes(timestampScale)])
  ]);
  const trackEntry = buildEbmlElement(0xae, [
    buildEbmlElement(0xd7, [new Uint8Array([1])]),
    buildEbmlElement(0x83, [new Uint8Array([trackType])])
  ]);
  const tracks = buildEbmlElement(0x1654ae6b, [trackEntry]);
  const segment = buildEbmlElement(0x18538067, [info, tracks, ...clusters]);
  return Buffer.concat([ebml, segment]);
}

test('mergeWebmVideoAndAudioParts combines video and audio WebM tracks with remapped audio blocks', () => {
  const videoBuf = makeWebmStream({
    trackType: 1,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0xaa)]),
      makeCluster(2000, [makeSimpleBlock(1, 0xab)])
    ]
  });
  const audioBuf = makeWebmStream({
    trackType: 2,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0xba)]),
      makeCluster(1000, [
        buildEbmlElement(0xa0, [
          buildEbmlElement(0xa1, [new Uint8Array([0x81, 0x00, 0x05, 0x00, 0xbb])])
        ])
      ])
    ]
  });

  const mergedParts = mergeWebmVideoAndAudioParts([videoBuf], [audioBuf]);
  const merged = Buffer.concat(mergedParts);
  assert.equal(countTracksInWebmInit(merged), 2);

  const split = splitWebmInitAndClusters(merged);
  assert.deepEqual(split.trackEntries.map((t) => t.trackNumber), [1, 2]);
  assert.equal(split.clusters.length, 4);

  const clusterTimestamps = split.clusters.map((c) => {
    const [el] = parseEbmlElements(c);
    const tsEl = parseEbmlElements(c, el.dataStart, el.end).find((x) => x.id === 0xe7);
    let val = 0;
    for (const b of tsEl.data) {
      val = (val * 256) + b;
    }
    return val;
  });
  assert.deepEqual(clusterTimestamps, [0, 0, 1000, 2000]);

  // Verify BlockGroup -> Block on the interleaved 1000ms audio cluster has TrackNumber VINT 0x82
  const [c2El] = parseEbmlElements(split.clusters[2]);
  const blockGroup = parseEbmlElements(split.clusters[2], c2El.dataStart, c2El.end).find((x) => x.id === 0xa0);
  const blockEl = parseEbmlElements(blockGroup.data).find((x) => x.id === 0xa1);
  assert.equal(blockEl.data[0], 0x82);
  assert.equal(blockEl.data[4], 0xbb);
});

test('mergeWebmVideoAndAudioParts rescales audio Cluster timestamps when TimestampScale differs', () => {
  const videoBuf = makeWebmStream({
    trackType: 1,
    timestampScale: 1000000,
    clusters: [makeCluster(1500, [makeSimpleBlock(1, 0x11)])]
  });
  const audioBuf = makeWebmStream({
    trackType: 2,
    timestampScale: 500000,
    clusters: [makeCluster(2000, [makeSimpleBlock(1, 0x22)])]
  });

  const merged = Buffer.concat(mergeWebmVideoAndAudioParts(videoBuf, audioBuf));
  const split = splitWebmInitAndClusters(merged);
  assert.equal(split.clusters.length, 2);

  const firstTsEl = parseEbmlElements(
    split.clusters[0],
    parseEbmlElements(split.clusters[0])[0].dataStart,
    parseEbmlElements(split.clusters[0])[0].end
  ).find((x) => x.id === 0xe7);
  const firstTs = (firstTsEl.data[0] << 8) | firstTsEl.data[1];
  // 2000 * 500000 / 1000000 = 1000, sorted before video's 1500
  assert.equal(firstTs, 1000);
});

test('mergeWebmVideoAndAudioParts rejects invalid or empty-cluster WebM inputs', () => {
  assert.throws(
    () => mergeWebmVideoAndAudioParts(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
    /INVALID_WEBM_INIT/
  );
  const emptyVideo = makeWebmStream({ trackType: 1, clusters: [] });
  const nonEmptyAudio = makeWebmStream({
    trackType: 2,
    clusters: [makeCluster(0, [makeSimpleBlock(1, 0x22)])]
  });
  assert.throws(
    () => mergeWebmVideoAndAudioParts(emptyVideo, nonEmptyAudio),
    /EMPTY_WEBM_CLUSTERS/
  );
});

test('mergeWebmVideoAndAudioParts trims misaligned leading clusters when alignAbr is enabled', () => {
  const videoBuf = makeWebmStream({
    trackType: 1,
    timestampScale: 1000000,
    clusters: [
      makeCluster(10000, [makeSimpleBlock(1, 0xaa)]),
      makeCluster(12000, [makeSimpleBlock(1, 0xab)])
    ]
  });
  const audioBuf = makeWebmStream({
    trackType: 2,
    timestampScale: 1000000,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0xba)]),
      makeCluster(5000, [makeSimpleBlock(1, 0xbb)]),
      makeCluster(10000, [makeSimpleBlock(1, 0xbc)]),
      makeCluster(12000, [makeSimpleBlock(1, 0xbd)])
    ]
  });

  const merged = Buffer.concat(mergeWebmVideoAndAudioParts(videoBuf, audioBuf, { alignAbr: true }));
  const split = splitWebmInitAndClusters(merged);
  assert.equal(split.clusters.length, 4);
  const firstTsEl = parseEbmlElements(
    split.clusters[0],
    parseEbmlElements(split.clusters[0])[0].dataStart,
    parseEbmlElements(split.clusters[0])[0].end
  ).find((x) => x.id === 0xe7);
  let ts = 0;
  for (const b of firstTsEl.data) {
    ts = (ts * 256) + b;
  }
  assert.equal(ts, 10000);
});

test('splitWebmInitAndClusters keeps a truncated Segment and rebuilds a truncated trailing Cluster', () => {
  const videoFull = makeWebmStream({
    trackType: 1,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0x01)]),
      makeCluster(2000, [makeSimpleBlock(1, 0x02), makeSimpleBlock(1, 0x03), makeSimpleBlock(1, 0x04)])
    ]
  });
  // Cut inside the last SimpleBlock: Segment and second Cluster now declare more bytes than exist.
  const truncated = videoFull.subarray(0, videoFull.byteLength - 2);

  const split = splitWebmInitAndClusters(truncated);
  assert.equal(split.clusters.length, 2);

  const lastCluster = split.clusters[1];
  const [clusterEl] = parseEbmlElements(lastCluster);
  assert.equal(clusterEl.end, lastCluster.byteLength, 'rebuilt cluster header matches its real size');
  const children = parseEbmlElements(lastCluster, clusterEl.dataStart, clusterEl.end);
  assert.equal(children.filter((c) => c.id === 0xa3).length, 2, 'only complete blocks survive');
});

test('splitWebmInitAndClusters drops a truncated Cluster that holds no complete media block', () => {
  const videoFull = makeWebmStream({
    trackType: 1,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0x01)]),
      makeCluster(2000, [makeSimpleBlock(1, 0x02)])
    ]
  });
  // Cut inside the only block of the second cluster.
  const truncated = videoFull.subarray(0, videoFull.byteLength - 2);
  const split = splitWebmInitAndClusters(truncated);
  assert.equal(split.clusters.length, 1);
});

test('mergeWebmVideoAndAudioParts keeps audio when the video capture is truncated', () => {
  const videoFull = makeWebmStream({
    trackType: 1,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0xaa)]),
      makeCluster(2000, [makeSimpleBlock(1, 0xab), makeSimpleBlock(1, 0xac)])
    ]
  });
  const audioBuf = makeWebmStream({
    trackType: 2,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0xba)]),
      makeCluster(1000, [makeSimpleBlock(1, 0xbb)])
    ]
  });
  const truncatedVideo = videoFull.subarray(0, videoFull.byteLength - 2);

  const merged = Buffer.concat(mergeWebmVideoAndAudioParts([truncatedVideo], [audioBuf]));
  assert.equal(countTracksInWebmInit(merged), 2);
  const split = splitWebmInitAndClusters(merged);
  // 2 video clusters (second one rebuilt) + 2 audio clusters; audio blocks are remapped to track 2.
  assert.equal(split.clusters.length, 4);
  const audioBlockTracks = [];
  for (const cluster of split.clusters) {
    const [el] = parseEbmlElements(cluster);
    for (const child of parseEbmlElements(cluster, el.dataStart, el.end)) {
      if (child.id === 0xa3 && child.data[4] >= 0xb0) {
        audioBlockTracks.push(child.data[0]);
      }
    }
  }
  assert.deepEqual(audioBlockTracks, [0x82, 0x82]);
});

test('parseEbmlElements still rejects non-container elements that run past the buffer', () => {
  const block = makeSimpleBlock(1, 0x01);
  const cut = block.subarray(0, block.byteLength - 1);
  assert.equal(parseEbmlElements(cut).length, 0);
});

const CLUSTER_ID = 0x1f43b675;
const SIMPLE_BLOCK_ID = 0xa3;
const CLUSTER_TIMESTAMP_ID = 0xe7;
const VOID_ID = 0xec;
const AUDIO_TARGET_TRACK = 2;

function readClusters(bytes) {
  return parseEbmlElements(bytes).map((el) => {
    const children = parseEbmlElements(bytes, el.dataStart, el.end);
    const ts = children.find((c) => c.id === CLUSTER_TIMESTAMP_ID);
    return {
      id: el.id,
      timestamp: ts ? [...ts.data].reduce((acc, b) => acc * 256 + b, 0) : null,
      blocks: children.filter((c) => c.id === SIMPLE_BLOCK_ID).map((c) => c.data)
    };
  });
}

test('rewriteAudioClusterForMux rewrites every Cluster of a multi-cluster audio segment in order', () => {
  const segment = Buffer.concat([
    makeCluster(0, [makeSimpleBlock(1, 0x01), makeSimpleBlock(1, 0x02)]),
    makeCluster(1000, [makeSimpleBlock(1, 0x03)]),
    makeCluster(2000, [makeSimpleBlock(1, 0x04)])
  ]);
  const out = readClusters(rewriteAudioClusterForMux(segment, AUDIO_TARGET_TRACK, 1000000, 1000000));
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((c) => c.timestamp), [0, 1000, 2000]);
  assert.deepEqual(out.map((c) => c.blocks.length), [2, 1, 1]);
  assert.deepEqual(out.map((c) => c.blocks.map((b) => b[b.length - 1])), [[1, 2], [3], [4]]);
  for (const cluster of out) {
    assert.equal(cluster.id, CLUSTER_ID);
    for (const block of cluster.blocks) {
      assert.equal(block[0], 0x80 | AUDIO_TARGET_TRACK);
    }
  }
});

test('rewriteAudioClusterForMux rescales the timestamp of every Cluster when scales differ', () => {
  const segment = Buffer.concat([
    makeCluster(10, [makeSimpleBlock(1, 0x01)]),
    makeCluster(20, [makeSimpleBlock(1, 0x02)])
  ]);
  const out = readClusters(rewriteAudioClusterForMux(segment, AUDIO_TARGET_TRACK, 2000000, 1000000));
  assert.deepEqual(out.map((c) => c.timestamp), [20, 40]);
});

test('rewriteAudioClusterForMux keeps single-cluster behaviour and drops non-Cluster elements', () => {
  const single = makeCluster(5, [makeSimpleBlock(1, 0x09)]);
  const out = readClusters(rewriteAudioClusterForMux(single, AUDIO_TARGET_TRACK, 1000000, 1000000));
  assert.equal(out.length, 1);
  assert.equal(out[0].blocks[0][0], 0x80 | AUDIO_TARGET_TRACK);
  const withVoid = Buffer.concat([buildEbmlElement(VOID_ID, [new Uint8Array(4)]), single]);
  const voidOut = readClusters(rewriteAudioClusterForMux(withVoid, AUDIO_TARGET_TRACK, 1000000, 1000000));
  assert.equal(voidOut.length, 1);
  assert.equal(voidOut[0].id, CLUSTER_ID);
  assert.equal(voidOut[0].blocks.length, 1);
  assert.equal(voidOut[0].blocks[0][0], 0x80 | AUDIO_TARGET_TRACK);
});

test('rewriteAudioClusterForMux returns an empty array for empty, unparsable or Cluster-less input', () => {
  const garbage = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00]);
  const clusterLess = buildEbmlElement(VOID_ID, [new Uint8Array(4)]);
  for (const input of [new Uint8Array(0), garbage, clusterLess]) {
    assert.equal(rewriteAudioClusterForMux(input, AUDIO_TARGET_TRACK, 1, 1).byteLength, 0);
  }
});

test('rewriteAudioClusterForMux rewrites Clusters of a self-initializing audio segment', () => {
  const stream = makeWebmStream({
    trackType: 2,
    clusters: [
      makeCluster(0, [makeSimpleBlock(1, 0x01)]),
      makeCluster(1000, [makeSimpleBlock(1, 0x02)])
    ]
  });
  const out = rewriteAudioClusterForMux(stream, AUDIO_TARGET_TRACK, 1000000, 1000000);
  const clusters = readClusters(out);
  assert.equal(clusters.length, 2);
  for (const cluster of clusters) {
    assert.equal(cluster.id, CLUSTER_ID);
    assert.equal(cluster.blocks[0][0], 0x80 | AUDIO_TARGET_TRACK);
  }
});

const UNKNOWN_SIZE_VINT = Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const CUES_ID = 0x1c53bb6b;
const SEGMENT_ID = 0x18538067;
const UNKNOWN_SIZE_BULK_CLUSTERS = 20000;

function unknownSizeElement(id, children) {
  const idBytes = buildEbmlElement(id, []).subarray(0, id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1);
  return Buffer.concat([idBytes, UNKNOWN_SIZE_VINT, ...children]);
}

function unknownSizeCluster(timestamp, payload) {
  return unknownSizeElement(CLUSTER_ID, [
    buildEbmlElement(CLUSTER_TIMESTAMP_ID, [uintBytes(timestamp)]),
    makeSimpleBlock(1, payload)
  ]);
}

test('rewriteAudioClusterForMux splits consecutive unknown-size Clusters into known-size Clusters', () => {
  const segment = Buffer.concat([unknownSizeCluster(0, 0x01), unknownSizeCluster(1000, 0x02)]);
  const out = readClusters(rewriteAudioClusterForMux(segment, AUDIO_TARGET_TRACK, 1000000, 1000000));
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((c) => c.timestamp), [0, 1000]);
  for (const cluster of out) {
    assert.equal(cluster.blocks.length, 1);
    assert.equal(cluster.blocks[0][0], 0x80 | AUDIO_TARGET_TRACK);
  }
});

test('rewriteAudioClusterForMux ends an unknown-size Cluster at a following Cues element', () => {
  const cues = buildEbmlElement(CUES_ID, [new Uint8Array(3)]);
  const segment = Buffer.concat([
    unknownSizeCluster(0, 0x01),
    cues,
    makeCluster(1000, [makeSimpleBlock(1, 0x02)])
  ]);
  const bytes = rewriteAudioClusterForMux(segment, AUDIO_TARGET_TRACK, 1000000, 1000000);
  const out = readClusters(bytes);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((c) => c.timestamp), [0, 1000]);
  for (const cluster of out) {
    assert.equal(cluster.id, CLUSTER_ID);
    assert.equal(cluster.blocks.length, 1);
    assert.equal(cluster.blocks[0][0], 0x80 | AUDIO_TARGET_TRACK);
  }
  const firstChildren = parseEbmlElements(bytes, parseEbmlElements(bytes)[0].dataStart, parseEbmlElements(bytes)[0].end);
  assert.ok(firstChildren.every((c) => c.id !== CUES_ID));
});

test('rewriteAudioClusterForMux handles many consecutive unknown-size Clusters without overflowing the stack', () => {
  const minimal = unknownSizeElement(CLUSTER_ID, [makeSimpleBlock(1, 0x01)]);
  const segment = Buffer.concat(Array.from({ length: UNKNOWN_SIZE_BULK_CLUSTERS }, () => minimal));
  const out = rewriteAudioClusterForMux(segment, AUDIO_TARGET_TRACK, 1000000, 1000000);
  assert.equal(parseEbmlElements(out).length, UNKNOWN_SIZE_BULK_CLUSTERS);
});

test('rewriteAudioClusterForMux handles an unknown-size Segment holding unknown-size Clusters', () => {
  const stream = unknownSizeElement(SEGMENT_ID, [unknownSizeCluster(0, 0x01), unknownSizeCluster(1000, 0x02)]);
  const out = readClusters(rewriteAudioClusterForMux(stream, AUDIO_TARGET_TRACK, 1000000, 1000000));
  assert.equal(out.length, 2);
  for (const cluster of out) {
    assert.equal(cluster.blocks[0][0], 0x80 | AUDIO_TARGET_TRACK);
  }
});

function makeWebmStreamWithRawClusters(rawClusters) {
  const full = makeWebmStream({ trackType: 2, clusters: [] });
  const top = parseEbmlElements(full);
  const segment = top.find((el) => el.id === SEGMENT_ID);
  const prefix = full.subarray(0, segment.start);
  const children = parseEbmlElements(full, segment.dataStart, segment.end).map((el) => full.subarray(el.start, el.end));
  return Buffer.concat([prefix, buildEbmlElement(SEGMENT_ID, [...children, ...rawClusters])]);
}

test('splitWebmInitAndClusters returns every unknown-size Cluster with all of its blocks', () => {
  const stream = makeWebmStreamWithRawClusters([
    unknownSizeCluster(0, 0x01),
    unknownSizeCluster(1000, 0x02),
    unknownSizeCluster(2000, 0x03)
  ]);
  const split = splitWebmInitAndClusters(stream);
  assert.equal(split.clusters.length, 3);
  const read = split.clusters.map((bytes) => readClusters(bytes)[0]);
  assert.deepEqual(read.map((c) => c.timestamp), [0, 1000, 2000]);
  assert.deepEqual(read.map((c) => c.blocks.length), [1, 1, 1]);
  assert.deepEqual(read.map((c) => c.blocks[0][c.blocks[0].length - 1]), [0x01, 0x02, 0x03]);
});

test('mergeWebmVideoAndAudioParts keeps every audio packet of an unknown-size Cluster capture', () => {
  const video = makeWebmStream({ trackType: 1, clusters: [makeCluster(0, [makeSimpleBlock(1, 0xa1)]), makeCluster(1000, [makeSimpleBlock(1, 0xa2)]), makeCluster(2000, [makeSimpleBlock(1, 0xa3)])] });
  const audio = makeWebmStreamWithRawClusters([
    unknownSizeCluster(0, 0x01),
    unknownSizeCluster(1000, 0x02),
    unknownSizeCluster(2000, 0x03)
  ]);
  const merged = Buffer.concat(mergeWebmVideoAndAudioParts(video, audio));
  for (const payload of [0x01, 0x02, 0x03]) {
    const needle = Buffer.from([0x82, 0x00, 0x10, 0x80, payload]);
    assert.ok(merged.includes(needle), `audio packet ${payload} missing`);
  }
});
