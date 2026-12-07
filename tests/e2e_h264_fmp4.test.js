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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countDistinctGifFrames, describeGif, describeGifFrames } from '../scripts/e2e/containers.mjs';
import {
  H264_CLIP_DEFAULTS,
  buildH264Fmp4Clip,
  insertEmulationPrevention
} from '../scripts/e2e/h264_fmp4.mjs';
import { boxPayload, parseTopLevelBoxes } from '../scripts/e2e/mp4_boxes.mjs';
import { encodeGif } from '../src/shared/animated_encoders.js';
import { parseIsoBoxes } from '../src/shared/fmp4_muxer.js';
import { buildMseAnimatedSource } from '../src/shared/mse_animated_source.js';

// Independent oracle: these values restate the H.264 and ISO BMFF layout instead of importing it.
const MB = 16;
const CHROMA_MB = 8;
const NAL_TYPE_IDR = 5;
const NAL_TYPE_SPS = 7;
const NAL_TYPE_PPS = 8;
const NAL_TYPE_MASK = 0x1f;
const MB_TYPE_I_PCM = 25;
const MEDIA_TIMESCALE = 15360;
const SAMPLE_FLAGS_SYNC = 0x02000000;
const TFHD_DEFAULT_BASE_IS_MOOF = 0x020000;
const TRUN_FLAGS = 0x000701;
const VISUAL_SAMPLE_ENTRY_CHILDREN_OFFSET = 86;
const STSD_ENTRIES_OFFSET = 16;
const BOX_HEADER = 8;
const SAMPLE_MIN = 16;
const SAMPLE_MAX = 235;
const EPSILON = 1e-9;

/* ------------------------------------------------------------ helpers */

/** Big-endian reads on a Uint8Array view. */
function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function children(boxData, offset = BOX_HEADER) {
  return parseIsoBoxes(boxData, offset);
}

function child(boxData, type, offset = BOX_HEADER) {
  const found = children(boxData, offset).find((entry) => entry.type === type);
  assert.ok(found, `missing "${type}" box`);
  return found.data;
}

function path(boxData, types) {
  return types.reduce((current, type) => child(current, type), boxData);
}

function fullBoxFlags(boxData) {
  return view(boxData).getUint32(BOX_HEADER) & 0xffffff;
}

/** Removes the emulation prevention bytes of a NAL payload (the bytes after the header byte). */
function toRbsp(ebsp) {
  const out = [];
  let zeros = 0;
  for (const byte of ebsp) {
    if (zeros >= 2 && byte === 0x03) {
      zeros = 0;
      continue;
    }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }

  bit() {
    const byte = this.bytes[this.pos >> 3];
    assert.ok(byte !== undefined, 'read past the end of the RBSP');
    const value = (byte >> (7 - (this.pos & 7))) & 1;
    this.pos += 1;
    return value;
  }

  u(count) {
    let value = 0;
    for (let i = 0; i < count; i += 1) {
      value = (value * 2) + this.bit();
    }
    return value;
  }

  ue() {
    let leadingZeros = 0;
    while (this.bit() === 0) {
      leadingZeros += 1;
    }
    return (2 ** leadingZeros) - 1 + this.u(leadingZeros);
  }

  se() {
    const k = this.ue();
    // 0 - x, not -x: se(v) of codeNum 0 must read as +0 for deepStrictEqual.
    return k % 2 === 1 ? (k + 1) / 2 : 0 - (k / 2);
  }

  aligned() {
    return (this.pos & 7) === 0;
  }

  byte() {
    assert.ok(this.aligned());
    const value = this.bytes[this.pos >> 3];
    this.pos += 8;
    return value;
  }

  /** Asserts rbsp_trailing_bits() and that nothing follows them. */
  assertTrailing() {
    assert.equal(this.bit(), 1, 'rbsp_stop_one_bit');
    while (!this.aligned()) {
      assert.equal(this.bit(), 0, 'rbsp_alignment_zero_bit');
    }
    assert.equal(this.pos >> 3, this.bytes.length, 'bytes after rbsp_trailing_bits');
  }
}

function parseSps(nal) {
  assert.equal(nal[0] & NAL_TYPE_MASK, NAL_TYPE_SPS);
  const r = new BitReader(toRbsp(nal.subarray(1)));
  const sps = {
    profileIdc: r.u(8),
    constraintFlags: r.u(8),
    levelIdc: r.u(8),
    spsId: r.ue(),
    log2MaxFrameNumMinus4: r.ue(),
    picOrderCntType: r.ue(),
    maxNumRefFrames: r.ue(),
    gapsAllowed: r.u(1),
    widthMbsMinus1: r.ue(),
    heightMapUnitsMinus1: r.ue(),
    frameMbsOnly: r.u(1),
    direct8x8: r.u(1),
    frameCropping: r.u(1),
    vuiPresent: r.u(1)
  };
  // VUI, Annex E.1.1 order.
  sps.vuiFlags = Array.from({ length: 8 }, () => r.u(1));
  sps.bitstreamRestriction = r.u(1);
  sps.restriction = {
    mvOverPicBoundaries: r.u(1),
    maxBytesPerPicDenom: r.ue(),
    maxBitsPerMbDenom: r.ue(),
    log2MaxMvLengthH: r.ue(),
    log2MaxMvLengthV: r.ue(),
    maxNumReorderFrames: r.ue(),
    maxDecFrameBuffering: r.ue()
  };
  r.assertTrailing();
  return sps;
}

function parsePps(nal) {
  assert.equal(nal[0] & NAL_TYPE_MASK, NAL_TYPE_PPS);
  const r = new BitReader(toRbsp(nal.subarray(1)));
  const pps = {
    ppsId: r.ue(),
    spsId: r.ue(),
    entropyCodingMode: r.u(1),
    bottomFieldPicOrder: r.u(1),
    numSliceGroupsMinus1: r.ue(),
    numRefIdxL0Minus1: r.ue(),
    numRefIdxL1Minus1: r.ue(),
    weightedPred: r.u(1),
    weightedBipredIdc: r.u(2),
    picInitQpMinus26: r.se(),
    picInitQsMinus26: r.se(),
    chromaQpIndexOffset: r.se(),
    deblockingControlPresent: r.u(1),
    constrainedIntraPred: r.u(1),
    redundantPicCntPresent: r.u(1)
  };
  r.assertTrailing();
  return pps;
}

/** Decodes an I_PCM IDR slice back into its planes. */
function decodeSlice(nal, width, height) {
  assert.equal(nal[0], 0x65, 'nal_ref_idc 3, nal_unit_type 5');
  const r = new BitReader(toRbsp(nal.subarray(1)));
  const header = {
    firstMb: r.ue(),
    sliceType: r.ue(),
    ppsId: r.ue(),
    frameNum: r.u(4),
    idrPicId: r.ue(),
    noOutputOfPriorPics: r.u(1),
    longTermReference: r.u(1),
    sliceQpDelta: r.se(),
    disableDeblocking: r.ue()
  };
  const luma = new Uint8Array(width * height);
  const cb = new Uint8Array((width / 2) * (height / 2));
  const cr = new Uint8Array(cb.length);
  for (let mbY = 0; mbY < height / MB; mbY += 1) {
    for (let mbX = 0; mbX < width / MB; mbX += 1) {
      assert.equal(r.ue(), MB_TYPE_I_PCM);
      while (!r.aligned()) {
        assert.equal(r.bit(), 0, 'pcm_alignment_zero_bit');
      }
      for (let i = 0; i < MB * MB; i += 1) {
        luma[(((mbY * MB) + Math.floor(i / MB)) * width) + (mbX * MB) + (i % MB)] = r.byte();
      }
      for (const plane of [cb, cr]) {
        for (let i = 0; i < CHROMA_MB * CHROMA_MB; i += 1) {
          const y = (mbY * CHROMA_MB) + Math.floor(i / CHROMA_MB);
          plane[(y * (width / 2)) + (mbX * CHROMA_MB) + (i % CHROMA_MB)] = r.byte();
        }
      }
    }
  }
  r.assertTrailing();
  return { header, luma, cb, cr };
}

/** Splits a length-prefixed sample into its NAL units. */
function splitSample(sample) {
  const nals = [];
  let offset = 0;
  while (offset < sample.length) {
    const length = view(sample).getUint32(offset);
    nals.push(sample.subarray(offset + 4, offset + 4 + length));
    offset += 4 + length;
  }
  assert.equal(offset, sample.length, 'sample ends on a NAL boundary');
  return nals;
}

function readAvcC(init) {
  const moov = parseTopLevelBoxes(init).find((entry) => entry.type === 'moov');
  assert.ok(moov, 'init has a moov');
  const moovBox = init.subarray(moov.offset, moov.offset + moov.size);
  const stsd = path(moovBox, ['trak', 'mdia', 'minf', 'stbl', 'stsd']);
  const entries = children(stsd, STSD_ENTRIES_OFFSET);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, 'avc1');
  const avcC = child(entries[0].data, 'avcC', VISUAL_SAMPLE_ENTRY_CHILDREN_OFFSET);
  const body = avcC.subarray(BOX_HEADER);
  const spsLength = view(body).getUint16(6);
  const sps = body.subarray(8, 8 + spsLength);
  const ppsCount = body[8 + spsLength];
  const ppsLength = view(body).getUint16(9 + spsLength);
  const pps = body.subarray(11 + spsLength, 11 + spsLength + ppsLength);
  assert.equal(11 + spsLength + ppsLength, body.length, 'avcC has no trailing bytes');
  return { body, sps, pps, ppsCount, avc1: entries[0].data, moovBox };
}

/** Parses every fragment: moof fields, trun table and the samples of the mdat. */
function readFragments(bytes) {
  const top = parseTopLevelBoxes(bytes);
  const out = [];
  for (let i = 0; i < top.length; i += 1) {
    if (top[i].type !== 'moof') {
      continue;
    }
    const moof = bytes.subarray(top[i].offset, top[i].offset + top[i].size);
    const mdat = top[i + 1];
    assert.equal(mdat.type, 'mdat');
    const traf = child(moof, 'traf');
    const tfhd = child(traf, 'tfhd');
    const tfdt = child(traf, 'tfdt');
    const trun = child(traf, 'trun');
    const trunView = view(trun);
    const count = trunView.getUint32(12);
    const samples = [];
    for (let s = 0; s < count; s += 1) {
      const base = 20 + (s * 12);
      samples.push({
        duration: trunView.getUint32(base),
        size: trunView.getUint32(base + 4),
        flags: trunView.getUint32(base + 8)
      });
    }
    assert.equal(trun.length, 20 + (count * 12));
    const tfdtView = view(tfdt);
    out.push({
      moofOffset: top[i].offset,
      moofSize: top[i].size,
      mdatOffset: mdat.offset,
      mdatPayload: boxPayload(bytes, mdat),
      sequence: view(child(moof, 'mfhd')).getUint32(12),
      tfhdFlags: fullBoxFlags(tfhd),
      tfhdLength: tfhd.length,
      trackId: view(tfhd).getUint32(12),
      tfdtVersion: tfdt[8],
      baseDecodeTime: (tfdtView.getUint32(12) * 0x100000000) + tfdtView.getUint32(16),
      trunVersion: trun[8],
      trunFlags: fullBoxFlags(trun),
      dataOffset: trunView.getInt32(16),
      samples
    });
  }
  return out;
}

/** Asserts the NAL emulation constraints of H.264 7.4.1 on a NAL unit. */
function assertNoStartCodeEmulation(nal, label) {
  for (let i = 0; i + 2 < nal.length; i += 1) {
    if (nal[i] !== 0 || nal[i + 1] !== 0) {
      continue;
    }
    assert.ok(nal[i + 2] >= 0x03, `${label}: 00 00 0${nal[i + 2]} at ${i}`);
    if (nal[i + 2] === 0x03 && i + 3 < nal.length) {
      assert.ok(nal[i + 3] <= 0x03, `${label}: 00 00 03 ${nal[i + 3]} at ${i}`);
    }
  }
  assert.notEqual(nal[nal.length - 1], 0, `${label}: ends with a zero byte`);
}

function decodeAll(clip) {
  return readFragments(clip.bytes).flatMap((fragment) => {
    let offset = 0;
    return fragment.samples.map((sample) => {
      const bytes = fragment.mdatPayload.subarray(offset, offset + sample.size);
      offset += sample.size;
      return bytes;
    });
  });
}

/* ------------------------------------------------------------ H.264 bitstream */

describe('buildH264Fmp4Clip bitstream', () => {
  const clip = buildH264Fmp4Clip();

  it('keeps the documented defaults', () => {
    assert.deepEqual({ ...H264_CLIP_DEFAULTS }, { width: 64, height: 64, fps: 15, frameCount: 30, framesPerFragment: 5 });
    assert.ok(Object.isFrozen(H264_CLIP_DEFAULTS));
    assert.equal(clip.width, 64);
    assert.equal(clip.height, 64);
    assert.equal(clip.fps, 15);
    assert.equal(clip.frameCount, 30);
  });

  it('writes a Constrained Baseline level 3.0 SPS whose size matches the options', () => {
    for (const [width, height] of [[64, 64], [96, 48]]) {
      const { sps } = readAvcC(buildH264Fmp4Clip({ width, height, frameCount: 2 }).init);
      const parsed = parseSps(sps);
      assert.equal(parsed.profileIdc, 66);
      assert.equal(parsed.constraintFlags, 0xe0);
      assert.equal(parsed.levelIdc, 30);
      assert.equal(parsed.spsId, 0);
      assert.equal(parsed.log2MaxFrameNumMinus4, 0);
      assert.equal(parsed.picOrderCntType, 2);
      assert.equal(parsed.maxNumRefFrames, 1);
      assert.equal(parsed.gapsAllowed, 0);
      assert.equal((parsed.widthMbsMinus1 + 1) * MB, width);
      assert.equal((parsed.heightMapUnitsMinus1 + 1) * MB, height);
      assert.equal(parsed.frameMbsOnly, 1);
      assert.equal(parsed.direct8x8, 1);
      assert.equal(parsed.frameCropping, 0);
      assert.equal(parsed.vuiPresent, 1);
      assert.deepEqual(parsed.vuiFlags, [0, 0, 0, 0, 0, 0, 0, 0]);
      assert.equal(parsed.bitstreamRestriction, 1);
      assert.deepEqual(parsed.restriction, {
        mvOverPicBoundaries: 1,
        maxBytesPerPicDenom: 0,
        maxBitsPerMbDenom: 0,
        log2MaxMvLengthH: 16,
        log2MaxMvLengthV: 16,
        maxNumReorderFrames: 0,
        maxDecFrameBuffering: 1
      });
    }
  });

  it('writes a CAVLC PPS with deblocking control present', () => {
    const { pps } = readAvcC(clip.init);
    assert.deepEqual(parsePps(pps), {
      ppsId: 0,
      spsId: 0,
      entropyCodingMode: 0,
      bottomFieldPicOrder: 0,
      numSliceGroupsMinus1: 0,
      numRefIdxL0Minus1: 0,
      numRefIdxL1Minus1: 0,
      weightedPred: 0,
      weightedBipredIdc: 0,
      picInitQpMinus26: 0,
      picInitQsMinus26: 0,
      chromaQpIndexOffset: 0,
      deblockingControlPresent: 1,
      constrainedIntraPred: 0,
      redundantPicCntPresent: 0
    });
  });

  it('puts SPS and PPS only in avcC and one IDR slice in every sample', () => {
    const { body, sps, pps, ppsCount } = readAvcC(clip.init);
    assert.deepEqual([...body.subarray(0, 6)], [0x01, 0x42, 0xe0, 0x1e, 0xff, 0xe1]);
    assert.deepEqual([...body.subarray(1, 4)], [...sps.subarray(1, 4)], 'avcC profile bytes copy the SPS');
    assert.equal(ppsCount, 1);
    assert.equal(sps[0] & NAL_TYPE_MASK, NAL_TYPE_SPS);
    assert.equal(pps[0] & NAL_TYPE_MASK, NAL_TYPE_PPS);
    const samples = decodeAll(clip);
    assert.equal(samples.length, clip.frameCount);
    for (const sample of samples) {
      const nals = splitSample(sample);
      assert.equal(nals.length, 1);
      assert.equal(nals[0][0] & NAL_TYPE_MASK, NAL_TYPE_IDR);
    }
  });

  it('leaves no start code emulation inside any NAL unit', () => {
    const { sps, pps } = readAvcC(clip.init);
    assertNoStartCodeEmulation(sps, 'SPS');
    assertNoStartCodeEmulation(pps, 'PPS');
    decodeAll(clip).forEach((sample, index) => {
      for (const nal of splitSample(sample)) {
        assertNoStartCodeEmulation(nal, `frame ${index}`);
      }
    });
  });

  it('escapes 00 00 followed by 00..03 and nothing else', () => {
    const escape = (bytes) => [...insertEmulationPrevention(Uint8Array.from(bytes))];
    assert.deepEqual(escape([0, 0, 1]), [0, 0, 3, 1]);
    assert.deepEqual(escape([0, 0, 3]), [0, 0, 3, 3]);
    assert.deepEqual(escape([0, 0, 0, 0]), [0, 0, 3, 0, 0]);
    assert.deepEqual(escape([0, 0, 0, 0, 0, 2]), [0, 0, 3, 0, 0, 3, 0, 2]);
    assert.deepEqual(escape([0, 0, 4, 0, 0]), [0, 0, 4, 0, 0]);
    assert.deepEqual(escape([0, 1, 0, 2]), [0, 1, 0, 2]);
    for (const bytes of [[0, 0, 0, 1, 0, 0, 2, 0, 0, 3]]) {
      assert.deepEqual([...toRbsp(insertEmulationPrevention(Uint8Array.from(bytes)))], bytes);
    }
  });

  it('codes every frame as an IDR I_PCM picture with in-range, pairwise distinct samples', () => {
    const frames = decodeAll(clip).map((sample, index) => {
      const decoded = decodeSlice(splitSample(sample)[0], clip.width, clip.height);
      assert.deepEqual(decoded.header, {
        firstMb: 0,
        sliceType: 7,
        ppsId: 0,
        frameNum: 0,
        idrPicId: index % 2,
        noOutputOfPriorPics: 0,
        longTermReference: 0,
        sliceQpDelta: 0,
        disableDeblocking: 1
      });
      for (const plane of [decoded.luma, decoded.cb, decoded.cr]) {
        for (const value of plane) {
          assert.ok(value >= SAMPLE_MIN && value <= SAMPLE_MAX, `frame ${index}: sample ${value}`);
        }
      }
      return decoded;
    });
    const keys = frames.map((frame) => Buffer.concat([frame.luma, frame.cb, frame.cr]).toString('base64'));
    assert.equal(new Set(keys).size, frames.length, 'frames are pairwise distinct');
    // The bright bar moves: the brightest column of frame 1 is right of the one of frame 0.
    const barLeft = (frame) => [...frame.luma.subarray(0, clip.width)].indexOf(SAMPLE_MAX);
    assert.equal(barLeft(frames[0]), 0);
    assert.ok(barLeft(frames[1]) > barLeft(frames[0]));
    assert.notEqual(frames[0].cb[0], frames[1].cb[0], 'the chroma tint changes per frame');
  });

  it('reports the codec derived from the SPS and the matching MIME type', () => {
    assert.equal(clip.codec, 'avc1.42E01E');
    assert.equal(clip.mime, 'video/mp4; codecs="avc1.42E01E"');
  });

  it('is deterministic', () => {
    assert.deepEqual(buildH264Fmp4Clip().bytes, clip.bytes);
  });

  it('rejects invalid options', () => {
    const invalid = [
      { width: 0 },
      { width: 70 },
      { height: -16 },
      { height: 8 },
      { fps: 0 },
      { fps: 1.5 },
      { fps: 7 },
      { frameCount: 0 },
      { frameCount: '30' },
      { framesPerFragment: 0 },
      { framesPerFragment: 2.5 },
      { width: 16, frameCount: 21 }
    ];
    for (const options of invalid) {
      assert.throws(() => buildH264Fmp4Clip(options), RangeError, JSON.stringify(options));
    }
    assert.doesNotThrow(() => buildH264Fmp4Clip({ width: 16, height: 16, frameCount: 20 }));
  });
});

/* ------------------------------------------------------------ fragmented MP4 */

describe('buildH264Fmp4Clip container', () => {
  const clip = buildH264Fmp4Clip();

  it('lays out ftyp, moov, then moof and mdat pairs', () => {
    const types = parseTopLevelBoxes(clip.bytes).map((entry) => entry.type);
    assert.deepEqual(types, ['ftyp', 'moov', ...Array.from({ length: 6 }, () => ['moof', 'mdat']).flat()]);
    assert.deepEqual(parseTopLevelBoxes(clip.init).map((entry) => entry.type), ['ftyp', 'moov']);
    assert.equal(clip.fragments.length, 6);
    for (const fragment of clip.fragments) {
      assert.deepEqual(parseTopLevelBoxes(fragment).map((entry) => entry.type), ['moof', 'mdat']);
    }
    const joined = Buffer.concat([clip.init, ...clip.fragments]);
    assert.deepEqual(new Uint8Array(joined), clip.bytes);
  });

  it('writes the brands, the track header and an avc1 entry whose children start at byte 86', () => {
    const ftyp = boxPayload(clip.init, parseTopLevelBoxes(clip.init)[0]);
    assert.equal(Buffer.from(ftyp).toString('latin1'), 'isom\0\0\x02\0isomiso6avc1mp41');
    const { avc1, moovBox } = readAvcC(clip.init);
    assert.equal(view(avc1).getUint16(BOX_HEADER + 6), 1, 'data_reference_index');
    assert.equal(view(avc1).getUint16(BOX_HEADER + 24), 64, 'width');
    assert.equal(view(avc1).getUint16(BOX_HEADER + 26), 64, 'height');
    assert.equal(children(avc1, VISUAL_SAMPLE_ENTRY_CHILDREN_OFFSET)[0].type, 'avcC');
    const mvhd = child(moovBox, 'mvhd');
    assert.equal(view(mvhd).getUint32(24), 0, 'mvhd duration');
    assert.equal(view(mvhd).getUint32(104), 2, 'next_track_ID');
    const tkhd = path(moovBox, ['trak', 'tkhd']);
    assert.equal(fullBoxFlags(tkhd), 3);
    assert.equal(view(tkhd).getUint32(20), 1, 'track_ID');
    assert.equal(view(tkhd).getUint32(84), 64 * 0x10000, 'tkhd width');
    assert.equal(view(tkhd).getUint32(88), 64 * 0x10000, 'tkhd height');
    const mdhd = path(moovBox, ['trak', 'mdia', 'mdhd']);
    assert.equal(view(mdhd).getUint32(20), MEDIA_TIMESCALE);
    assert.equal(view(mdhd).getUint16(28), 0x55c4, 'language und');
    assert.equal(Buffer.from(path(moovBox, ['trak', 'mdia', 'hdlr']).subarray(16, 20)).toString('latin1'), 'vide');
    const trex = path(moovBox, ['mvex', 'trex']);
    assert.deepEqual([12, 16, 20, 24, 28].map((offset) => view(trex).getUint32(offset)), [1, 1, 0, 0, 0]);
    const moovTypes = children(moovBox).map((entry) => entry.type);
    assert.deepEqual(moovTypes, ['mvhd', 'trak', 'mvex']);
    assert.deepEqual(children(child(moovBox, 'trak')).map((entry) => entry.type), ['tkhd', 'mdia']);
    assert.deepEqual(children(child(moovBox, 'mvex')).map((entry) => entry.type), ['trex']);
  });

  it('describes every sample in a trun whose data offset points at the mdat payload', () => {
    const fragments = readFragments(clip.bytes);
    assert.equal(fragments.length, 6);
    fragments.forEach((fragment, index) => {
      assert.equal(fragment.sequence, index + 1);
      assert.equal(fragment.trackId, 1);
      assert.equal(fragment.tfhdFlags, TFHD_DEFAULT_BASE_IS_MOOF);
      assert.equal(fragment.tfhdLength, 16, 'tfhd carries no optional field');
      assert.equal(fragment.tfdtVersion, 1);
      assert.equal(fragment.trunVersion, 0);
      assert.equal(fragment.trunFlags, TRUN_FLAGS);
      assert.equal(fragment.samples.length, 5);
      assert.equal(fragment.dataOffset, fragment.moofSize + BOX_HEADER);
      assert.equal(fragment.moofOffset + fragment.dataOffset, fragment.mdatOffset + BOX_HEADER);
      assert.equal(
        fragment.samples.reduce((sum, sample) => sum + sample.size, 0),
        fragment.mdatPayload.length,
        'sample sizes cover the mdat payload exactly'
      );
      for (const sample of fragment.samples) {
        assert.equal(sample.duration, MEDIA_TIMESCALE / 15);
        assert.equal(sample.flags, SAMPLE_FLAGS_SYNC);
      }
    });
  });

  it('advances tfdt by the fragment duration and shortens the last fragment', () => {
    const odd = buildH264Fmp4Clip({ frameCount: 12, framesPerFragment: 5, fps: 30 });
    const fragments = readFragments(odd.bytes);
    assert.deepEqual(fragments.map((fragment) => fragment.samples.length), [5, 5, 2]);
    const sampleDuration = MEDIA_TIMESCALE / 30;
    assert.deepEqual(fragments.map((fragment) => fragment.baseDecodeTime), [0, 5 * sampleDuration, 10 * sampleDuration]);
    const defaults = readFragments(clip.bytes);
    for (let i = 1; i < defaults.length; i += 1) {
      const previous = defaults[i - 1];
      const previousDuration = previous.samples.reduce((sum, sample) => sum + sample.duration, 0);
      assert.equal(defaults[i].baseDecodeTime, previous.baseDecodeTime + previousDuration);
    }
  });
});

/* ------------------------------------------------------------ real consumer */

describe('buildH264Fmp4Clip through buildMseAnimatedSource', () => {
  const clip = buildH264Fmp4Clip();

  function rebuiltMoov(result) {
    assert.equal(Buffer.from(result.parts[0].subarray(4, 8)).toString('latin1'), 'ftyp');
    const moov = result.parts[1];
    assert.equal(Buffer.from(moov.subarray(4, 8)).toString('latin1'), 'moov');
    return moov;
  }

  it('accepts the whole clip as an fMP4 source spanning frameCount / fps', () => {
    const result = buildMseAnimatedSource(clip.bytes);
    assert.equal(result.container, 'fmp4');
    assert.equal(result.mimeType, 'video/mp4');
    assert.equal(result.startOffsetSec, 0);
    assert.ok(Math.abs(result.spanSec - (clip.frameCount / clip.fps)) < EPSILON, `spanSec ${result.spanSec}`);
    assert.equal(result.parts.length, 2 + clip.fragments.length);
    const moov = rebuiltMoov(result);
    const trak = child(moov, 'trak');
    assert.ok(!children(trak).some((entry) => entry.type === 'edts'), 'no edts');
    assert.ok(!children(child(moov, 'mvex')).some((entry) => entry.type === 'mehd'), 'no mehd');
    result.parts.slice(2).forEach((part, index) => {
      assert.deepEqual(part, clip.fragments[index], `fragment ${index} kept as-is (tfdt already zero-based)`);
    });
  });

  it('accepts the clip split into MSE appends', () => {
    const result = buildMseAnimatedSource([clip.init, ...clip.fragments]);
    assert.equal(result.container, 'fmp4');
    assert.equal(result.parts.length, 2 + clip.fragments.length);
  });

  it('trims a window on fragment boundaries since every fragment starts on a sync sample', () => {
    const fragmentSec = 5 / 15;
    const result = buildMseAnimatedSource(clip.bytes, { startSec: 0.5, windowSec: 1 });
    assert.equal(result.parts.length, 2 + 4);
    assert.ok(Math.abs(result.startOffsetSec - (0.5 - fragmentSec)) < EPSILON, `startOffsetSec ${result.startOffsetSec}`);
    assert.ok(Math.abs(result.spanSec - (4 * fragmentSec)) < EPSILON, `spanSec ${result.spanSec}`);
    const rebased = readFragments(Buffer.concat(result.parts));
    assert.equal(rebased[0].baseDecodeTime, 0);
  });
});

/* ------------------------------------------------------------ GIF frame hashes */

describe('describeGifFrames and countDistinctGifFrames', () => {
  const WIDTH = 4;
  const HEIGHT = 3;

  function solid(r, g, b) {
    const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
    for (let i = 0; i < WIDTH * HEIGHT; i += 1) {
      rgba.set([r, g, b, 255], i * 4);
    }
    return rgba;
  }

  it('hashes every full-canvas frame of the extension encoder', () => {
    const red = solid(255, 0, 0);
    const blue = solid(0, 0, 255);
    const gif = encodeGif([
      { rgba: red, delayMs: 100 },
      { rgba: blue, delayMs: 100 },
      { rgba: red, delayMs: 200 },
      { rgba: solid(0, 255, 0), delayMs: 100 }
    ], WIDTH, HEIGHT);
    const frames = describeGifFrames(gif);
    assert.equal(frames.length, describeGif(gif).frameCount);
    assert.equal(frames.length, 4);
    for (const frame of frames) {
      assert.deepEqual({ ...frame, hash: undefined }, { left: 0, top: 0, width: WIDTH, height: HEIGHT, hash: undefined });
      assert.match(frame.hash, /^[0-9a-f]{40}$/);
    }
    assert.equal(frames[0].hash, frames[2].hash, 'same picture, different delay: same hash');
    assert.notEqual(frames[0].hash, frames[1].hash);
    assert.equal(countDistinctGifFrames(gif), 3);
  });

  it('reads sub-rectangle positions and includes the local color table in the hash', () => {
    const header = [...Buffer.from('GIF89a', 'latin1'), 8, 0, 6, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255];
    const image = (left, top, lctColor) => [
      0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00,
      0x2c, left, 0, top, 0, 2, 0, 1, 0, lctColor === null ? 0x00 : 0x80,
      ...(lctColor === null ? [] : [...lctColor, 0, 0, 0]),
      0x02, 0x02, 0x44, 0x01, 0x00
    ];
    const gif = Uint8Array.from([
      ...header,
      ...image(3, 2, null),
      ...image(3, 2, null),
      ...image(3, 2, [255, 0, 0]),
      ...image(5, 4, null),
      0x3b
    ]);
    const frames = describeGifFrames(gif);
    assert.deepEqual(frames.map(({ left, top, width, height }) => [left, top, width, height]), [
      [3, 2, 2, 1], [3, 2, 2, 1], [3, 2, 2, 1], [5, 4, 2, 1]
    ]);
    assert.equal(frames[0].hash, frames[1].hash);
    assert.notEqual(frames[0].hash, frames[2].hash, 'local color table differs');
    assert.notEqual(frames[0].hash, frames[3].hash, 'position differs');
    assert.equal(countDistinctGifFrames(gif), 3);
  });

  it('throws on a non-GIF buffer', () => {
    assert.throws(() => describeGifFrames(Uint8Array.from(Buffer.from('not a gif at all'))), /bad GIF signature/);
  });
});
