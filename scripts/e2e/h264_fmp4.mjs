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
 * Deterministic H.264 (Constrained Baseline) fragmented MP4 clip, built byte by byte.
 *
 * The "MSE capture to GIF" end-to-end case needs a real, decodable fMP4 video fed through Media
 * Source Extensions. Chromium can record one with MediaRecorder, Firefox cannot (its MediaRecorder
 * only writes WebM), and the checks may not depend on an external encoder or on npm packages. The
 * clip is therefore synthesized here: every macroblock is coded as I_PCM, which stores raw 8-bit
 * samples and needs no transform, prediction or entropy coder, so a tiny bit writer is enough to
 * produce a stream that every conforming decoder accepts. Each frame is an IDR picture packed in
 * its own sample; frames are grouped into fragments (moof + mdat) behind one initialization
 * segment (ftyp + moov) whose layout matches what src/shared/mse_animated_source.js expects.
 *
 * Picture: a dark diagonal luma gradient, a bright vertical bar that moves horizontally from frame
 * to frame, and a uniform chroma tint that also changes on every frame.
 */

/* ---------------------------------------------------------------- public defaults */

/** Default clip shape: 64x64, 15 frames per second, 2 seconds, 5 frames per fragment. */
export const H264_CLIP_DEFAULTS = Object.freeze({
  width: 64,
  height: 64,
  fps: 15,
  frameCount: 30,
  framesPerFragment: 5
});

/* ---------------------------------------------------------------- byte and bit layout */

const BITS_PER_BYTE = 8;
const UINT16_BYTES = 2;
const UINT32_BYTES = 4;
const UINT32_RANGE = 0x100000000;
const HEX_RADIX = 16;
const HEX_BYTE_DIGITS = 2;

/* ---------------------------------------------------------------- H.264 bitstream */

const MB_SIZE = 16;
const CHROMA_MB_SIZE = 8;
const LUMA_SAMPLES_PER_MB = MB_SIZE * MB_SIZE;
const CHROMA_SAMPLES_PER_MB = CHROMA_MB_SIZE * CHROMA_MB_SIZE;

const NAL_HEADER_SPS = 0x67;
const NAL_HEADER_PPS = 0x68;
const NAL_HEADER_IDR = 0x65;
const NAL_LENGTH_BYTES = 4;
const EMULATION_PREVENTION_BYTE = 0x03;
const EMULATION_ZERO_RUN = 2;
const EMULATION_MAX_ESCAPED_BYTE = 0x03;

const PROFILE_IDC_BASELINE = 66;
/** constraint_set0, constraint_set1 and constraint_set2 flags set: Constrained Baseline. */
const CONSTRAINT_FLAGS = 0xe0;
const LEVEL_IDC_3_0 = 30;
const SPS_ID = 0;
const PPS_ID = 0;
const LOG2_MAX_FRAME_NUM_MINUS4 = 0;
const FRAME_NUM_BITS = LOG2_MAX_FRAME_NUM_MINUS4 + 4;
const PIC_ORDER_CNT_TYPE = 2;
const MAX_NUM_REF_FRAMES = 1;
const LOG2_MAX_MV_LENGTH = 16;
const MAX_NUM_REORDER_FRAMES = 0;
const MAX_DEC_FRAME_BUFFERING = 1;
const WEIGHTED_BIPRED_IDC_BITS = 2;

const FIRST_MB_IN_SLICE = 0;
/** slice_type 7: I slice, and every slice of the picture is an I slice. */
const SLICE_TYPE_ALL_I = 7;
const FRAME_NUM_IDR = 0;
/** Consecutive IDR pictures must carry different idr_pic_id values. */
const IDR_PIC_ID_MODULUS = 2;
const DISABLE_DEBLOCKING_FILTER_IDC = 1;
/** mb_type 25 in an I slice: I_PCM. */
const MB_TYPE_I_PCM = 25;

/* ---------------------------------------------------------------- picture content */

/** Lowest and highest sample value written (the nominal video range). */
const SAMPLE_MIN = 16;
const SAMPLE_MAX = 235;
const BACKGROUND_LUMA_MIN = 32;
const BACKGROUND_LUMA_RANGE = 80;
const BAR_LUMA = SAMPLE_MAX;
const BAR_WIDTH_PX = 8;
const BAR_STEP_PX = 4;
const CHROMA_NEUTRAL = 128;
/** Number of distinct chroma tints the clip cycles through. */
const TINT_LEVELS = 20;
const TINT_STEP = 6;
const TINT_FIRST_OFFSET = -57;

/* ---------------------------------------------------------------- ISO BMFF */

const BOX_HEADER_BYTES = 8;
const FULL_BOX_HEADER_BYTES = 4;
const MOVIE_TIMESCALE = 1000;
/** Media timescale of the video track: divisible by the usual frame rates (15, 24, 30, 60...). */
const MEDIA_TIMESCALE = 15360;
const TRACK_ID = 1;
const NEXT_TRACK_ID = TRACK_ID + 1;
const FTYP_MAJOR_BRAND = 'isom';
const FTYP_MINOR_VERSION = 512;
const FTYP_COMPATIBLE_BRANDS = Object.freeze(['isom', 'iso6', 'avc1', 'mp41']);
const FIXED_16_16_ONE = 0x00010000;
const FIXED_8_8_ONE = 0x0100;
const MATRIX_W_ONE = 0x40000000;
const IDENTITY_MATRIX = Object.freeze([FIXED_16_16_ONE, 0, 0, 0, FIXED_16_16_ONE, 0, 0, 0, MATRIX_W_ONE]);
const FIXED_16_16_SHIFT = 16;
const TKHD_FLAGS_ENABLED_IN_MOVIE = 0x000003;
const LANGUAGE_UND = 'und';
const LANGUAGE_CHAR_BASE = 0x60;
const LANGUAGE_CHAR_BITS = 5;
const HANDLER_TYPE_VIDEO = 'vide';
const HANDLER_NAME = 'VideoHandler';
const VMHD_FLAGS = 0x000001;
const URL_FLAGS_SELF_CONTAINED = 0x000001;
const DATA_REFERENCE_INDEX = 1;
const SAMPLE_DESCRIPTION_INDEX = 1;
const VISUAL_RESERVED_BYTES = 6;
const VISUAL_PRE_DEFINED_BYTES = 16;
const VISUAL_RESOLUTION_72_DPI = 0x00480000;
const VISUAL_FRAME_COUNT = 1;
const VISUAL_COMPRESSOR_NAME_BYTES = 32;
const VISUAL_DEPTH = 0x0018;
const VISUAL_PRE_DEFINED_MINUS_ONE = 0xffff;
const AVCC_CONFIGURATION_VERSION = 1;
/** 6 reserved bits set, lengthSizeMinusOne = 3 (4-byte NAL length prefixes). */
const AVCC_LENGTH_SIZE_BYTE = 0xfc | (NAL_LENGTH_BYTES - 1);
/** 3 reserved bits set, one sequence parameter set. */
const AVCC_SPS_COUNT_BYTE = 0xe0 | 1;
const AVCC_PPS_COUNT = 1;
const TFHD_FLAGS_DEFAULT_BASE_IS_MOOF = 0x020000;
const TFDT_VERSION_64 = 1;
/** data-offset-present, sample-duration-present, sample-size-present, sample-flags-present. */
const TRUN_FLAGS = 0x000701;
/** sample_depends_on = 2 (an I picture), non-sync bit (0x00010000) clear. */
const SAMPLE_FLAGS_SYNC = 0x02000000;

const CODEC_PREFIX = 'avc1';
const MIME_VIDEO_MP4 = 'video/mp4';

const textEncoder = new TextEncoder();

/* ---------------------------------------------------------------- bit writer */

/** MSB-first bit writer with the H.264 Exp-Golomb codes. */
class BitWriter {
  constructor() {
    /** @type {Array<number>} */
    this.bytes = [];
    this.current = 0;
    this.bitCount = 0;
  }

  /**
   * Writes the low `count` bits of a value, most significant first.
   * @param {number} value
   * @param {number} count
   */
  u(value, count) {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.bit(Math.floor(value / (2 ** i)) % 2);
    }
  }

  /**
   * Writes one bit.
   * @param {number} bit 0 or 1
   */
  bit(bit) {
    this.current = (this.current << 1) | bit;
    this.bitCount += 1;
    if (this.bitCount === BITS_PER_BYTE) {
      this.bytes.push(this.current);
      this.current = 0;
      this.bitCount = 0;
    }
  }

  /**
   * Unsigned Exp-Golomb code ue(v).
   * @param {number} value
   */
  ue(value) {
    const codeNum = value + 1;
    const length = Math.floor(Math.log2(codeNum));
    this.u(0, length);
    this.u(codeNum, length + 1);
  }

  /**
   * Signed Exp-Golomb code se(v): k > 0 maps to 2k - 1, k <= 0 maps to -2k.
   * @param {number} value
   */
  se(value) {
    this.ue(value > 0 ? (2 * value) - 1 : -2 * value);
  }

  /** @returns {boolean} */
  isByteAligned() {
    return this.bitCount === 0;
  }

  /** Writes zero bits up to the next byte boundary. */
  alignWithZeros() {
    while (!this.isByteAligned()) {
      this.bit(0);
    }
  }

  /**
   * Appends whole bytes; the writer must be byte aligned.
   * @param {Uint8Array} bytes
   */
  writeAlignedBytes(bytes) {
    if (!this.isByteAligned()) {
      throw new Error('writeAlignedBytes needs a byte-aligned writer');
    }
    for (const byte of bytes) {
      this.bytes.push(byte);
    }
  }

  /** rbsp_trailing_bits(): a stop bit then zero bits to the byte boundary. */
  trailingBits() {
    this.bit(1);
    this.alignWithZeros();
  }

  /** @returns {Uint8Array} */
  toBytes() {
    if (!this.isByteAligned()) {
      throw new Error('bitstream is not byte aligned');
    }
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Converts an RBSP into the NAL payload form by inserting an emulation prevention byte (0x03)
 * after every two consecutive zero bytes that are followed by a byte in 0x00..0x03.
 * @param {Uint8Array} rbsp
 * @returns {Uint8Array}
 */
export function insertEmulationPrevention(rbsp) {
  const out = [];
  let zeroRun = 0;
  for (const byte of rbsp) {
    if (zeroRun >= EMULATION_ZERO_RUN && byte <= EMULATION_MAX_ESCAPED_BYTE) {
      out.push(EMULATION_PREVENTION_BYTE);
      zeroRun = 0;
    }
    out.push(byte);
    zeroRun = byte === 0 ? zeroRun + 1 : 0;
  }
  return Uint8Array.from(out);
}

/**
 * Builds a NAL unit (header byte + escaped RBSP), without length prefix.
 * @param {number} header
 * @param {Uint8Array} rbsp
 * @returns {Uint8Array}
 */
function nalUnit(header, rbsp) {
  const escaped = insertEmulationPrevention(rbsp);
  const out = new Uint8Array(1 + escaped.byteLength);
  out[0] = header;
  out.set(escaped, 1);
  return out;
}

/**
 * Builds the sequence parameter set NAL unit.
 * @param {number} widthMbs
 * @param {number} heightMbs
 * @returns {Uint8Array}
 */
function buildSps(widthMbs, heightMbs) {
  const w = new BitWriter();
  w.u(PROFILE_IDC_BASELINE, BITS_PER_BYTE);
  w.u(CONSTRAINT_FLAGS, BITS_PER_BYTE);
  w.u(LEVEL_IDC_3_0, BITS_PER_BYTE);
  w.ue(SPS_ID);
  w.ue(LOG2_MAX_FRAME_NUM_MINUS4);
  w.ue(PIC_ORDER_CNT_TYPE);
  w.ue(MAX_NUM_REF_FRAMES);
  w.u(0, 1); // gaps_in_frame_num_value_allowed_flag
  w.ue(widthMbs - 1); // pic_width_in_mbs_minus1
  w.ue(heightMbs - 1); // pic_height_in_map_units_minus1
  w.u(1, 1); // frame_mbs_only_flag
  w.u(1, 1); // direct_8x8_inference_flag
  w.u(0, 1); // frame_cropping_flag
  w.u(1, 1); // vui_parameters_present_flag
  // vui_parameters(), H.264 Annex E.1.1, in syntax order.
  w.u(0, 1); // aspect_ratio_info_present_flag
  w.u(0, 1); // overscan_info_present_flag
  w.u(0, 1); // video_signal_type_present_flag
  w.u(0, 1); // chroma_loc_info_present_flag
  w.u(0, 1); // timing_info_present_flag
  w.u(0, 1); // nal_hrd_parameters_present_flag
  w.u(0, 1); // vcl_hrd_parameters_present_flag
  w.u(0, 1); // pic_struct_present_flag
  w.u(1, 1); // bitstream_restriction_flag
  w.u(1, 1); // motion_vectors_over_pic_boundaries_flag
  w.ue(0); // max_bytes_per_pic_denom
  w.ue(0); // max_bits_per_mb_denom
  w.ue(LOG2_MAX_MV_LENGTH); // log2_max_mv_length_horizontal
  w.ue(LOG2_MAX_MV_LENGTH); // log2_max_mv_length_vertical
  w.ue(MAX_NUM_REORDER_FRAMES);
  w.ue(MAX_DEC_FRAME_BUFFERING);
  w.trailingBits();
  return nalUnit(NAL_HEADER_SPS, w.toBytes());
}

/**
 * Builds the picture parameter set NAL unit.
 * @returns {Uint8Array}
 */
function buildPps() {
  const w = new BitWriter();
  w.ue(PPS_ID);
  w.ue(SPS_ID);
  w.u(0, 1); // entropy_coding_mode_flag (CAVLC)
  w.u(0, 1); // bottom_field_pic_order_in_frame_present_flag
  w.ue(0); // num_slice_groups_minus1
  w.ue(0); // num_ref_idx_l0_default_active_minus1
  w.ue(0); // num_ref_idx_l1_default_active_minus1
  w.u(0, 1); // weighted_pred_flag
  w.u(0, WEIGHTED_BIPRED_IDC_BITS); // weighted_bipred_idc
  w.se(0); // pic_init_qp_minus26
  w.se(0); // pic_init_qs_minus26
  w.se(0); // chroma_qp_index_offset
  w.u(1, 1); // deblocking_filter_control_present_flag
  w.u(0, 1); // constrained_intra_pred_flag
  w.u(0, 1); // redundant_pic_cnt_present_flag
  w.trailingBits();
  return nalUnit(NAL_HEADER_PPS, w.toBytes());
}

/**
 * Clamps a sample to the nominal video range.
 * @param {number} value
 * @returns {number}
 */
function clampSample(value) {
  return Math.min(SAMPLE_MAX, Math.max(SAMPLE_MIN, Math.round(value)));
}

/**
 * Computes the planes of one frame: a diagonal luma gradient, a bright vertical bar at a
 * per-frame position and a uniform per-frame chroma tint.
 * @param {number} index Zero-based frame index.
 * @param {number} width
 * @param {number} height
 * @returns {{ luma: Uint8Array, cb: number, cr: number }}
 */
function renderFrame(index, width, height) {
  const luma = new Uint8Array(width * height);
  const barLeft = (index * BAR_STEP_PX) % width;
  const diagonal = width + height - 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inBar = ((x - barLeft + width) % width) < BAR_WIDTH_PX;
      const gradient = BACKGROUND_LUMA_MIN + (((x + y) * BACKGROUND_LUMA_RANGE) / diagonal);
      luma[(y * width) + x] = clampSample(inBar ? BAR_LUMA : gradient);
    }
  }
  const tintOffset = TINT_FIRST_OFFSET + ((index % TINT_LEVELS) * TINT_STEP);
  return { luma, cb: clampSample(CHROMA_NEUTRAL + tintOffset), cr: clampSample(CHROMA_NEUTRAL - tintOffset) };
}

/**
 * Builds the IDR slice NAL unit of one frame, every macroblock coded as I_PCM.
 * @param {number} index Zero-based frame index.
 * @param {number} width
 * @param {number} height
 * @returns {Uint8Array}
 */
function buildIdrSlice(index, width, height) {
  const { luma, cb, cr } = renderFrame(index, width, height);
  const w = new BitWriter();
  // slice_header()
  w.ue(FIRST_MB_IN_SLICE);
  w.ue(SLICE_TYPE_ALL_I);
  w.ue(PPS_ID);
  w.u(FRAME_NUM_IDR, FRAME_NUM_BITS);
  w.ue(index % IDR_PIC_ID_MODULUS); // idr_pic_id
  // dec_ref_pic_marking() of an IDR picture
  w.u(0, 1); // no_output_of_prior_pics_flag
  w.u(0, 1); // long_term_reference_flag
  w.se(0); // slice_qp_delta
  w.ue(DISABLE_DEBLOCKING_FILTER_IDC);
  // slice_data(): an I slice in CAVLC has neither mb_skip_run nor end_of_slice_flag.
  const lumaBlock = new Uint8Array(LUMA_SAMPLES_PER_MB);
  const cbBlock = new Uint8Array(CHROMA_SAMPLES_PER_MB).fill(cb);
  const crBlock = new Uint8Array(CHROMA_SAMPLES_PER_MB).fill(cr);
  for (let mbY = 0; mbY < height / MB_SIZE; mbY += 1) {
    for (let mbX = 0; mbX < width / MB_SIZE; mbX += 1) {
      w.ue(MB_TYPE_I_PCM);
      w.alignWithZeros(); // pcm_alignment_zero_bit
      for (let y = 0; y < MB_SIZE; y += 1) {
        const rowStart = ((mbY * MB_SIZE) + y) * width + (mbX * MB_SIZE);
        lumaBlock.set(luma.subarray(rowStart, rowStart + MB_SIZE), y * MB_SIZE);
      }
      w.writeAlignedBytes(lumaBlock);
      w.writeAlignedBytes(cbBlock);
      w.writeAlignedBytes(crBlock);
    }
  }
  w.trailingBits(); // rbsp_slice_trailing_bits()
  return nalUnit(NAL_HEADER_IDR, w.toBytes());
}

/* ---------------------------------------------------------------- box writers */

/**
 * Concatenates byte arrays.
 * @param {Array<Uint8Array>} parts
 * @returns {Uint8Array}
 */
function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Big-endian unsigned 16-bit integer.
 * @param {number} value
 * @returns {Uint8Array}
 */
function u16(value) {
  const out = new Uint8Array(UINT16_BYTES);
  new DataView(out.buffer).setUint16(0, value);
  return out;
}

/**
 * Big-endian unsigned 32-bit integer.
 * @param {number} value
 * @returns {Uint8Array}
 */
function u32(value) {
  const out = new Uint8Array(UINT32_BYTES);
  new DataView(out.buffer).setUint32(0, value >>> 0);
  return out;
}

/**
 * Big-endian unsigned 64-bit integer (exact up to 2^53).
 * @param {number} value
 * @returns {Uint8Array}
 */
function u64(value) {
  return concatBytes([u32(Math.floor(value / UINT32_RANGE)), u32(value % UINT32_RANGE)]);
}

/**
 * Builds a plain ISO BMFF box.
 * @param {string} type Four-character box type.
 * @param {Array<Uint8Array>} payloads Payload parts, concatenated.
 * @returns {Uint8Array}
 */
function box(type, payloads = []) {
  const body = concatBytes(payloads);
  const out = new Uint8Array(BOX_HEADER_BYTES + body.byteLength);
  new DataView(out.buffer).setUint32(0, out.byteLength);
  out.set(textEncoder.encode(type), UINT32_BYTES);
  out.set(body, BOX_HEADER_BYTES);
  return out;
}

/**
 * Builds a full box (version and 24-bit flags before the payload).
 * @param {string} type
 * @param {number} version
 * @param {number} flags
 * @param {Array<Uint8Array>} payloads
 * @returns {Uint8Array}
 */
function fullBox(type, version, flags, payloads = []) {
  const header = new Uint8Array(FULL_BOX_HEADER_BYTES);
  new DataView(header.buffer).setUint32(0, (version * (2 ** (3 * BITS_PER_BYTE))) + flags);
  return box(type, [header, ...payloads]);
}

/**
 * Packs an ISO 639-2/T language code into 15 bits.
 * @param {string} code
 * @returns {number}
 */
function packLanguage(code) {
  return [...code].reduce((acc, ch) => (acc << LANGUAGE_CHAR_BITS) | (ch.charCodeAt(0) - LANGUAGE_CHAR_BASE), 0);
}

/** @returns {Uint8Array} */
function buildFtyp() {
  return box('ftyp', [
    textEncoder.encode(FTYP_MAJOR_BRAND),
    u32(FTYP_MINOR_VERSION),
    ...FTYP_COMPATIBLE_BRANDS.map((brand) => textEncoder.encode(brand))
  ]);
}

/** @returns {Uint8Array} */
function buildMvhd() {
  return fullBox('mvhd', 0, 0, [
    u32(0), // creation_time
    u32(0), // modification_time
    u32(MOVIE_TIMESCALE),
    u32(0), // duration
    u32(FIXED_16_16_ONE), // rate
    u16(FIXED_8_8_ONE), // volume
    new Uint8Array(UINT16_BYTES + (2 * UINT32_BYTES)), // reserved
    ...IDENTITY_MATRIX.map(u32),
    new Uint8Array(6 * UINT32_BYTES), // pre_defined
    u32(NEXT_TRACK_ID)
  ]);
}

/**
 * @param {number} width
 * @param {number} height
 * @returns {Uint8Array}
 */
function buildTkhd(width, height) {
  return fullBox('tkhd', 0, TKHD_FLAGS_ENABLED_IN_MOVIE, [
    u32(0), // creation_time
    u32(0), // modification_time
    u32(TRACK_ID),
    u32(0), // reserved
    u32(0), // duration
    new Uint8Array(2 * UINT32_BYTES), // reserved
    u16(0), // layer
    u16(0), // alternate_group
    u16(0), // volume (0 for a video track)
    u16(0), // reserved
    ...IDENTITY_MATRIX.map(u32),
    u32(width * (2 ** FIXED_16_16_SHIFT)),
    u32(height * (2 ** FIXED_16_16_SHIFT))
  ]);
}

/** @returns {Uint8Array} */
function buildMdhd() {
  return fullBox('mdhd', 0, 0, [
    u32(0), // creation_time
    u32(0), // modification_time
    u32(MEDIA_TIMESCALE),
    u32(0), // duration
    u16(packLanguage(LANGUAGE_UND)),
    u16(0) // pre_defined
  ]);
}

/** @returns {Uint8Array} */
function buildHdlr() {
  return fullBox('hdlr', 0, 0, [
    u32(0), // pre_defined
    textEncoder.encode(HANDLER_TYPE_VIDEO),
    new Uint8Array(3 * UINT32_BYTES), // reserved
    textEncoder.encode(HANDLER_NAME),
    new Uint8Array(1) // name terminator
  ]);
}

/**
 * @param {Uint8Array} sps
 * @param {Uint8Array} pps
 * @returns {Uint8Array}
 */
function buildAvcC(sps, pps) {
  return box('avcC', [
    Uint8Array.of(AVCC_CONFIGURATION_VERSION, sps[1], sps[2], sps[3], AVCC_LENGTH_SIZE_BYTE, AVCC_SPS_COUNT_BYTE),
    u16(sps.byteLength),
    sps,
    Uint8Array.of(AVCC_PPS_COUNT),
    u16(pps.byteLength),
    pps
  ]);
}

/**
 * Builds the avc1 VisualSampleEntry: 78 bytes of fixed fields, then the avcC child at byte 86.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} sps
 * @param {Uint8Array} pps
 * @returns {Uint8Array}
 */
function buildAvc1(width, height, sps, pps) {
  return box('avc1', [
    new Uint8Array(VISUAL_RESERVED_BYTES),
    u16(DATA_REFERENCE_INDEX),
    new Uint8Array(VISUAL_PRE_DEFINED_BYTES), // pre_defined, reserved, pre_defined[3]
    u16(width),
    u16(height),
    u32(VISUAL_RESOLUTION_72_DPI), // horizresolution
    u32(VISUAL_RESOLUTION_72_DPI), // vertresolution
    u32(0), // reserved
    u16(VISUAL_FRAME_COUNT),
    new Uint8Array(VISUAL_COMPRESSOR_NAME_BYTES),
    u16(VISUAL_DEPTH),
    u16(VISUAL_PRE_DEFINED_MINUS_ONE),
    buildAvcC(sps, pps)
  ]);
}

/**
 * Builds the sample table of a fragmented track: one sample description, empty tables.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} sps
 * @param {Uint8Array} pps
 * @returns {Uint8Array}
 */
function buildStbl(width, height, sps, pps) {
  return box('stbl', [
    fullBox('stsd', 0, 0, [u32(1), buildAvc1(width, height, sps, pps)]),
    fullBox('stts', 0, 0, [u32(0)]),
    fullBox('stsc', 0, 0, [u32(0)]),
    fullBox('stsz', 0, 0, [u32(0), u32(0)]),
    fullBox('stco', 0, 0, [u32(0)])
  ]);
}

/**
 * Builds the initialization segment: ftyp + moov(mvhd, trak, mvex(trex)).
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} sps
 * @param {Uint8Array} pps
 * @returns {Uint8Array}
 */
function buildInit(width, height, sps, pps) {
  const minf = box('minf', [
    fullBox('vmhd', 0, VMHD_FLAGS, [u16(0), new Uint8Array(3 * UINT16_BYTES)]),
    box('dinf', [fullBox('dref', 0, 0, [u32(1), fullBox('url ', 0, URL_FLAGS_SELF_CONTAINED)])]),
    buildStbl(width, height, sps, pps)
  ]);
  const trak = box('trak', [buildTkhd(width, height), box('mdia', [buildMdhd(), buildHdlr(), minf])]);
  const trex = fullBox('trex', 0, 0, [
    u32(TRACK_ID),
    u32(SAMPLE_DESCRIPTION_INDEX),
    u32(0), // default_sample_duration
    u32(0), // default_sample_size
    u32(0) // default_sample_flags
  ]);
  return concatBytes([buildFtyp(), box('moov', [buildMvhd(), trak, box('mvex', [trex])])]);
}

/**
 * Builds one fragment: moof(mfhd, traf(tfhd, tfdt, trun)) + mdat.
 * @param {number} sequence 1-based fragment sequence number.
 * @param {number} baseDecodeTime tfdt baseMediaDecodeTime in media timescale units.
 * @param {number} sampleDuration
 * @param {Array<Uint8Array>} samples Length-prefixed access units.
 * @returns {Uint8Array}
 */
function buildFragment(sequence, baseDecodeTime, sampleDuration, samples) {
  const buildMoof = (dataOffset) => box('moof', [
    fullBox('mfhd', 0, 0, [u32(sequence)]),
    box('traf', [
      fullBox('tfhd', 0, TFHD_FLAGS_DEFAULT_BASE_IS_MOOF, [u32(TRACK_ID)]),
      fullBox('tfdt', TFDT_VERSION_64, 0, [u64(baseDecodeTime)]),
      fullBox('trun', 0, TRUN_FLAGS, [
        u32(samples.length),
        u32(dataOffset),
        ...samples.flatMap((sample) => [u32(sampleDuration), u32(sample.byteLength), u32(SAMPLE_FLAGS_SYNC)])
      ])
    ])
  ]);
  // The moof size does not depend on the data offset value, so a first pass measures it.
  const moofSize = buildMoof(0).byteLength;
  return concatBytes([buildMoof(moofSize + BOX_HEADER_BYTES), box('mdat', samples)]);
}

/**
 * Prefixes a NAL unit with its 4-byte big-endian length.
 * @param {Uint8Array} nal
 * @returns {Uint8Array}
 */
function lengthPrefixed(nal) {
  return concatBytes([u32(nal.byteLength), nal]);
}

/* ---------------------------------------------------------------- options */

/**
 * Greatest common divisor of two positive integers.
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Number of frames before the (bar position, chroma tint) pair repeats for a given width.
 * @param {number} width
 * @returns {number}
 */
function distinctFrameLimit(width) {
  const barPeriod = width / gcd(width, BAR_STEP_PX);
  return (barPeriod * TINT_LEVELS) / gcd(barPeriod, TINT_LEVELS);
}

/**
 * Validates and completes the clip options.
 * @param {Partial<typeof H264_CLIP_DEFAULTS>} options
 * @returns {typeof H264_CLIP_DEFAULTS}
 * @throws {RangeError} When an option is not a positive integer, a dimension is not a multiple of
 *   16, the frame rate does not divide the media timescale or the frames would repeat.
 */
function resolveOptions(options) {
  const resolved = { ...H264_CLIP_DEFAULTS, ...options };
  for (const key of Object.keys(H264_CLIP_DEFAULTS)) {
    if (!Number.isInteger(resolved[key]) || resolved[key] <= 0) {
      throw new RangeError(`${key} must be a positive integer, got ${resolved[key]}`);
    }
  }
  for (const key of ['width', 'height']) {
    if (resolved[key] % MB_SIZE !== 0) {
      throw new RangeError(`${key} must be a multiple of ${MB_SIZE}, got ${resolved[key]}`);
    }
  }
  if (MEDIA_TIMESCALE % resolved.fps !== 0) {
    throw new RangeError(`fps must divide the media timescale ${MEDIA_TIMESCALE}, got ${resolved.fps}`);
  }
  const limit = distinctFrameLimit(resolved.width);
  if (resolved.frameCount > limit) {
    throw new RangeError(`frameCount must be at most ${limit} for a width of ${resolved.width}, got ${resolved.frameCount}`);
  }
  return resolved;
}

/**
 * Derives the RFC 6381 codec string from the SPS profile, constraint and level bytes.
 * @param {Uint8Array} sps SPS NAL unit (header byte first).
 * @returns {string}
 */
function codecFromSps(sps) {
  const hex = [sps[1], sps[2], sps[3]]
    .map((byte) => byte.toString(HEX_RADIX).padStart(HEX_BYTE_DIGITS, '0'))
    .join('')
    .toUpperCase();
  return `${CODEC_PREFIX}.${hex}`;
}

/* ---------------------------------------------------------------- public API */

/**
 * @typedef {object} H264Fmp4Clip
 * @property {Uint8Array} bytes Initialization segment followed by every fragment.
 * @property {Uint8Array} init ftyp + moov.
 * @property {Array<Uint8Array>} fragments Each one is moof + mdat.
 * @property {string} codec RFC 6381 codec string, for example "avc1.42E01E".
 * @property {string} mime MIME type with its codecs parameter, for MediaSource.isTypeSupported.
 * @property {number} width
 * @property {number} height
 * @property {number} fps
 * @property {number} frameCount
 */

/**
 * Builds a deterministic H.264 Constrained Baseline fragmented MP4 clip. Every frame is an IDR
 * picture made of I_PCM macroblocks; frames are pairwise distinct.
 * @param {Partial<typeof H264_CLIP_DEFAULTS>} [options={}] Overrides of H264_CLIP_DEFAULTS.
 * @returns {H264Fmp4Clip}
 * @throws {RangeError} When an option is invalid (see resolveOptions).
 */
export function buildH264Fmp4Clip(options = {}) {
  const { width, height, fps, frameCount, framesPerFragment } = resolveOptions(options);
  const sps = buildSps(width / MB_SIZE, height / MB_SIZE);
  const pps = buildPps();
  const init = buildInit(width, height, sps, pps);
  const sampleDuration = MEDIA_TIMESCALE / fps;

  const fragments = [];
  for (let first = 0; first < frameCount; first += framesPerFragment) {
    const last = Math.min(frameCount, first + framesPerFragment);
    const samples = [];
    for (let index = first; index < last; index += 1) {
      samples.push(lengthPrefixed(buildIdrSlice(index, width, height)));
    }
    fragments.push(buildFragment(fragments.length + 1, first * sampleDuration, sampleDuration, samples));
  }

  const codec = codecFromSps(sps);
  return {
    bytes: concatBytes([init, ...fragments]),
    init,
    fragments,
    codec,
    mime: `${MIME_VIDEO_MP4}; codecs="${codec}"`,
    width,
    height,
    fps,
    frameCount
  };
}
