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
 * Deterministic media fixtures for the live recording assembly tests: MPEG-TS with real H.264,
 * packed ADTS AAC, WebM init segments and clusters, an in-memory OPFS stand-in and a reader
 * factory built on the real live segment spool. Everything is generated in code.
 *
 * H.264 pictures are 16x16 and every macroblock is I_PCM (raw samples, no transform or entropy
 * coder), the technique of scripts/e2e/h264_fmp4.mjs. Every frame is an IDR picture, so mux.js
 * sees one keyframe per access unit. The AAC payloads are opaque bytes behind valid ADTS headers:
 * nothing in the assembly path decodes them.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { insertEmulationPrevention } from '../scripts/e2e/h264_fmp4.mjs';
import { createLiveSegmentSpool } from '../src/offscreen/live_segment_spool.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MUX_JS_PATH = path.join(ROOT, 'src', 'vendor', 'mux-mp4.min.js');

const BITS_PER_BYTE = 8;
const BYTE_RANGE = 256;

/* ---------------------------------------------------------------- mux.js */

/**
 * Evaluates the vendored mux.js bundle in a fresh context.
 * @returns {{ Transmuxer: new (options?: object) => any }} The muxjs namespace.
 */
export function loadMuxjs() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(MUX_JS_PATH, 'utf8'), context, { filename: 'mux-mp4.min.js' });
  return context.muxjs;
}

/* ---------------------------------------------------------------- H.264 */

/** Default timing shared by the TS fixtures: 30 fps on the 90 kHz MPEG clock. */
export const TS_CLOCK_HZ = 90000;
export const VIDEO_FPS = 30;
export const TICKS_PER_FRAME = TS_CLOCK_HZ / VIDEO_FPS;

const MB_SIZE = 16;
const CHROMA_MB_SIZE = 8;
const LUMA_SAMPLES = MB_SIZE * MB_SIZE;
const CHROMA_SAMPLES = CHROMA_MB_SIZE * CHROMA_MB_SIZE;
const NAL_HEADER_SPS = 0x67;
const NAL_HEADER_PPS = 0x68;
const NAL_HEADER_IDR = 0x65;
const NAL_HEADER_AUD = 0x09;
/** primary_pic_type 7 (any slice type) followed by the rbsp stop bit. */
const AUD_PAYLOAD = 0xf0;
const START_CODE = Uint8Array.of(0, 0, 0, 1);
const PROFILE_IDC_BASELINE = 66;
const CONSTRAINT_FLAGS = 0xc0;
const LEVEL_IDC_3_0 = 30;
const PIC_ORDER_CNT_TYPE_2 = 2;
const MAX_NUM_REF_FRAMES = 1;
const SLICE_TYPE_ALL_I = 7;
const FRAME_NUM_BITS = 4;
const IDR_PIC_ID_MODULUS = 2;
const DISABLE_DEBLOCKING_FILTER_IDC = 1;
const MB_TYPE_I_PCM = 25;
const WEIGHTED_BIPRED_IDC_BITS = 2;
const LUMA_BASE = 16;
const LUMA_SPAN = 200;
const LUMA_FRAME_STEP = 7;
const CHROMA_NEUTRAL = 128;

/** MSB-first bit writer with the H.264 Exp-Golomb codes. */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.current = 0;
    this.bitCount = 0;
  }

  /**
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
   * @param {number} value
   * @param {number} count Number of low bits written, most significant first.
   */
  u(value, count) {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.bit(Math.floor(value / (2 ** i)) % 2);
    }
  }

  /**
   * Unsigned Exp-Golomb code.
   * @param {number} value
   */
  ue(value) {
    const codeNum = value + 1;
    const length = Math.floor(Math.log2(codeNum));
    this.u(0, length);
    this.u(codeNum, length + 1);
  }

  /**
   * Signed Exp-Golomb code.
   * @param {number} value
   */
  se(value) {
    this.ue(value > 0 ? (2 * value) - 1 : -2 * value);
  }

  /** Zero bits up to the next byte boundary. */
  align() {
    while (this.bitCount !== 0) {
      this.bit(0);
    }
  }

  /** @param {Uint8Array} bytes Whole bytes; the writer must be byte aligned. */
  alignedBytes(bytes) {
    if (this.bitCount !== 0) {
      throw new Error('writer is not byte aligned');
    }
    this.bytes.push(...bytes);
  }

  /** rbsp_trailing_bits(). */
  trailing() {
    this.bit(1);
    this.align();
  }

  /** @returns {Uint8Array} */
  toBytes() {
    this.align();
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Joins byte arrays.
 * @param {Array<Uint8Array>} parts
 * @returns {Uint8Array}
 */
export function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * @param {number} header NAL header byte
 * @param {Uint8Array} rbsp
 * @returns {Uint8Array} Start code, header and escaped payload.
 */
function annexBNal(header, rbsp) {
  return concatBytes([START_CODE, Uint8Array.of(header), insertEmulationPrevention(rbsp)]);
}

/** @returns {Uint8Array} Annex B access unit delimiter. */
function buildAud() {
  return concatBytes([START_CODE, Uint8Array.of(NAL_HEADER_AUD, AUD_PAYLOAD)]);
}

/** @returns {Uint8Array} Annex B sequence parameter set of a 16x16 picture, without VUI. */
function buildSps() {
  const w = new BitWriter();
  w.u(PROFILE_IDC_BASELINE, BITS_PER_BYTE);
  w.u(CONSTRAINT_FLAGS, BITS_PER_BYTE);
  w.u(LEVEL_IDC_3_0, BITS_PER_BYTE);
  w.ue(0); // seq_parameter_set_id
  w.ue(0); // log2_max_frame_num_minus4
  w.ue(PIC_ORDER_CNT_TYPE_2);
  w.ue(MAX_NUM_REF_FRAMES);
  w.u(0, 1); // gaps_in_frame_num_value_allowed_flag
  w.ue(0); // pic_width_in_mbs_minus1
  w.ue(0); // pic_height_in_map_units_minus1
  w.u(1, 1); // frame_mbs_only_flag
  w.u(1, 1); // direct_8x8_inference_flag
  w.u(0, 1); // frame_cropping_flag
  w.u(0, 1); // vui_parameters_present_flag
  w.trailing();
  return annexBNal(NAL_HEADER_SPS, w.toBytes());
}

/** @returns {Uint8Array} Annex B picture parameter set (CAVLC). */
function buildPps() {
  const w = new BitWriter();
  w.ue(0); // pic_parameter_set_id
  w.ue(0); // seq_parameter_set_id
  w.u(0, 1); // entropy_coding_mode_flag
  w.u(0, 1); // bottom_field_pic_order_in_frame_present_flag
  w.ue(0); // num_slice_groups_minus1
  w.ue(0); // num_ref_idx_l0_default_active_minus1
  w.ue(0); // num_ref_idx_l1_default_active_minus1
  w.u(0, 1); // weighted_pred_flag
  w.u(0, WEIGHTED_BIPRED_IDC_BITS);
  w.se(0); // pic_init_qp_minus26
  w.se(0); // pic_init_qs_minus26
  w.se(0); // chroma_qp_index_offset
  w.u(1, 1); // deblocking_filter_control_present_flag
  w.u(0, 1); // constrained_intra_pred_flag
  w.u(0, 1); // redundant_pic_cnt_present_flag
  w.trailing();
  return annexBNal(NAL_HEADER_PPS, w.toBytes());
}

/**
 * @param {number} frameIndex Global frame index, makes every picture distinct.
 * @returns {Uint8Array} Annex B IDR slice made of one I_PCM macroblock.
 */
function buildIdrSlice(frameIndex) {
  const w = new BitWriter();
  w.ue(0); // first_mb_in_slice
  w.ue(SLICE_TYPE_ALL_I);
  w.ue(0); // pic_parameter_set_id
  w.u(0, FRAME_NUM_BITS); // frame_num
  w.ue(frameIndex % IDR_PIC_ID_MODULUS);
  w.u(0, 1); // no_output_of_prior_pics_flag
  w.u(0, 1); // long_term_reference_flag
  w.se(0); // slice_qp_delta
  w.ue(DISABLE_DEBLOCKING_FILTER_IDC);
  w.ue(MB_TYPE_I_PCM);
  w.align(); // pcm_alignment_zero_bit
  const luma = Uint8Array.from(
    { length: LUMA_SAMPLES },
    (_, i) => LUMA_BASE + (((frameIndex * LUMA_FRAME_STEP) + i) % LUMA_SPAN)
  );
  w.alignedBytes(luma);
  w.alignedBytes(new Uint8Array(CHROMA_SAMPLES).fill(CHROMA_NEUTRAL));
  w.alignedBytes(new Uint8Array(CHROMA_SAMPLES).fill(CHROMA_NEUTRAL));
  w.trailing();
  return annexBNal(NAL_HEADER_IDR, w.toBytes());
}

/* ---------------------------------------------------------------- MPEG-TS */

const TS_PACKET_BYTES = 188;
const TS_HEADER_BYTES = 4;
const TS_PAYLOAD_BYTES = TS_PACKET_BYTES - TS_HEADER_BYTES;
const TS_SYNC_BYTE = 0x47;
const TS_STUFFING_BYTE = 0xff;
const TS_PID_PAT = 0x0000;
const TS_PID_PMT = 0x1000;
const TS_PID_VIDEO = 0x0100;
const TS_PID_AUDIO = 0x0101;
const TS_COUNTER_MODULUS = 16;
const TS_AFC_PAYLOAD_ONLY = 1;
const TS_AFC_ADAPTATION_AND_PAYLOAD = 3;
/** Adaptation field length that leaves room for a payload of n bytes: 188 - 4 - 1 - n. */
const TS_ADAPTATION_BUDGET = TS_PAYLOAD_BYTES - 1;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_AAC_ADTS = 0x0f;
const PROGRAM_NUMBER = 1;
const TRANSPORT_STREAM_ID = 1;
const PSI_VERSION_BYTE = 0xc1;
const PES_START_CODE_AND_VIDEO_STREAM_ID = Uint8Array.of(0x00, 0x00, 0x01, 0xe0);
const PES_UNBOUNDED_LENGTH = Uint8Array.of(0x00, 0x00);
const PES_START_CODE_AND_AUDIO_STREAM_ID = Uint8Array.of(0x00, 0x00, 0x01, 0xc0);
const PES_FLAGS_PTS_ONLY = 0x80;
const PES_HEADER_DATA_BYTES_PTS_ONLY = 5;
/** PES_packet_length counts the three flag bytes and the PTS that follow the length field. */
const PES_AUDIO_FIXED_BYTES = 3 + PES_HEADER_DATA_BYTES_PTS_ONLY;
const PTS_PREFIX_PTS_ONLY = 0x2;
const PMT_FIXED_SECTION_BYTES = 13;
const PMT_STREAM_ENTRY_BYTES = 5;
/** '10' marker bits, no scrambling, data alignment off. */
const PES_FLAGS_MARKER = 0x80;
const PES_FLAGS_PTS_DTS = 0xc0;
const PES_HEADER_DATA_BYTES = 10;
const PTS_PREFIX_WITH_DTS = 0x3;
const DTS_PREFIX = 0x1;
const CRC32_POLYNOMIAL = 0x04c11db7;
const CRC32_INITIAL = 0xffffffff;
const CRC32_TOP_BIT = 0x80000000;

/**
 * MPEG-2 CRC-32 (polynomial 0x04C11DB7, no reflection) used by PSI sections.
 * @param {Uint8Array} bytes
 * @returns {Uint8Array} Big-endian 4-byte checksum.
 */
function mpegCrc32(bytes) {
  let crc = CRC32_INITIAL;
  for (const byte of bytes) {
    crc = (crc ^ (byte * 2 ** 24)) >>> 0;
    for (let i = 0; i < BITS_PER_BYTE; i += 1) {
      crc = (crc & CRC32_TOP_BIT) !== 0 ? ((crc << 1) ^ CRC32_POLYNOMIAL) >>> 0 : (crc << 1) >>> 0;
    }
  }
  return Uint8Array.of((crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff);
}

/**
 * @param {Uint8Array} sectionWithoutCrc
 * @returns {Uint8Array} The section followed by its checksum.
 */
function withCrc(sectionWithoutCrc) {
  return concatBytes([sectionWithoutCrc, mpegCrc32(sectionWithoutCrc)]);
}

/** @returns {Uint8Array} Program association table section. */
function buildPatSection() {
  const body = [
    0x00, 0xb0, 13, // table_id, section_syntax_indicator, section_length (5 + 4 + 4)
    (TRANSPORT_STREAM_ID >> 8) & 0xff, TRANSPORT_STREAM_ID & 0xff,
    PSI_VERSION_BYTE, 0x00, 0x00,
    (PROGRAM_NUMBER >> 8) & 0xff, PROGRAM_NUMBER & 0xff,
    0xe0 | ((TS_PID_PMT >> 8) & 0x1f), TS_PID_PMT & 0xff
  ];
  return withCrc(Uint8Array.from(body));
}

/** @returns {Uint8Array} Program map table section declaring one H.264 video stream and no audio. */
function buildPmtSection() {
  const body = [
    0x02, 0xb0, 18, // table_id, section_syntax_indicator, section_length (5 + 4 + 5 + 4)
    (PROGRAM_NUMBER >> 8) & 0xff, PROGRAM_NUMBER & 0xff,
    PSI_VERSION_BYTE, 0x00, 0x00,
    0xe0 | ((TS_PID_VIDEO >> 8) & 0x1f), TS_PID_VIDEO & 0xff, // PCR_PID
    0xf0, 0x00, // program_info_length
    STREAM_TYPE_H264, 0xe0 | ((TS_PID_VIDEO >> 8) & 0x1f), TS_PID_VIDEO & 0xff, 0xf0, 0x00
  ];
  return withCrc(Uint8Array.from(body));
}

/**
 * @param {Array<{ type: number, pid: number }>} streams Elementary streams to declare; the first one carries the PCR.
 * @returns {Uint8Array} Program map table section.
 */
function buildPmtSectionFor(streams) {
  const body = [
    0x02, 0xb0, PMT_FIXED_SECTION_BYTES + (streams.length * PMT_STREAM_ENTRY_BYTES),
    (PROGRAM_NUMBER >> 8) & 0xff, PROGRAM_NUMBER & 0xff,
    PSI_VERSION_BYTE, 0x00, 0x00,
    0xe0 | ((streams[0].pid >> 8) & 0x1f), streams[0].pid & 0xff, // PCR_PID
    0xf0, 0x00 // program_info_length
  ];
  for (const stream of streams) {
    body.push(stream.type, 0xe0 | ((stream.pid >> 8) & 0x1f), stream.pid & 0xff, 0xf0, 0x00);
  }
  return withCrc(Uint8Array.from(body));
}

/**
 * Encodes a 33-bit PES timestamp into its 5-byte form.
 * @param {number} prefix 4-bit marker prefix
 * @param {number} ticks
 * @returns {Uint8Array}
 */
function encodePesTimestamp(prefix, ticks) {
  const part = (shift, bits) => Math.floor(ticks / (2 ** shift)) % (2 ** bits);
  return Uint8Array.of(
    (prefix << 4) | (part(30, 3) << 1) | 1,
    part(22, 8),
    (part(15, 7) << 1) | 1,
    part(7, 8),
    (part(0, 7) << 1) | 1
  );
}

/** Splits payloads into 188-byte packets, tracking the continuity counter of every PID. */
class TsPacketWriter {
  constructor() {
    this.counters = new Map();
  }

  /**
   * @param {number} pid
   * @param {boolean} payloadUnitStart
   * @param {Uint8Array} payload At most 184 bytes.
   * @returns {Uint8Array} One packet, padded with an adaptation field when the payload is short.
   */
  packet(pid, payloadUnitStart, payload) {
    const counter = this.counters.get(pid) || 0;
    this.counters.set(pid, (counter + 1) % TS_COUNTER_MODULUS);
    const stuffed = payload.byteLength < TS_PAYLOAD_BYTES;
    const out = new Uint8Array(TS_PACKET_BYTES).fill(TS_STUFFING_BYTE);
    out[0] = TS_SYNC_BYTE;
    out[1] = (payloadUnitStart ? 0x40 : 0) | ((pid >> 8) & 0x1f);
    out[2] = pid & 0xff;
    out[3] = ((stuffed ? TS_AFC_ADAPTATION_AND_PAYLOAD : TS_AFC_PAYLOAD_ONLY) << 4) | counter;
    let cursor = TS_HEADER_BYTES;
    if (stuffed) {
      const adaptationLength = TS_ADAPTATION_BUDGET - payload.byteLength;
      out[cursor] = adaptationLength;
      cursor += 1;
      if (adaptationLength > 0) {
        out[cursor] = 0x00; // no adaptation flags; the rest stays 0xFF stuffing
      }
      cursor += adaptationLength;
    }
    out.set(payload, cursor);
    return out;
  }

  /**
   * @param {number} pid
   * @param {Uint8Array} payload Any length.
   * @returns {Array<Uint8Array>}
   */
  packets(pid, payload) {
    const out = [];
    for (let offset = 0; offset < payload.byteLength; offset += TS_PAYLOAD_BYTES) {
      out.push(this.packet(pid, offset === 0, payload.subarray(offset, offset + TS_PAYLOAD_BYTES)));
    }
    return out;
  }

  /**
   * PSI payloads start with a zero pointer field.
   * @param {number} pid
   * @param {Uint8Array} section
   * @returns {Uint8Array}
   */
  psi(pid, section) {
    return this.packet(pid, true, concatBytes([Uint8Array.of(0), section]));
  }
}

/**
 * @param {Uint8Array} accessUnit Annex B bytes of one access unit.
 * @param {number} ticks PTS and DTS on the 90 kHz clock.
 * @returns {Uint8Array} PES packet carrying PTS and DTS.
 */
function buildVideoPes(accessUnit, ticks) {
  return concatBytes([
    PES_START_CODE_AND_VIDEO_STREAM_ID,
    PES_UNBOUNDED_LENGTH,
    Uint8Array.of(PES_FLAGS_MARKER, PES_FLAGS_PTS_DTS, PES_HEADER_DATA_BYTES),
    encodePesTimestamp(PTS_PREFIX_WITH_DTS, ticks),
    encodePesTimestamp(DTS_PREFIX, ticks),
    accessUnit
  ]);
}

/**
 * @param {Uint8Array} adtsFrames Packed ADTS frames.
 * @param {number} ticks PTS on the 90 kHz clock.
 * @returns {Uint8Array} PES packet carrying a PTS only, with an explicit length.
 */
function buildAudioPes(adtsFrames, ticks) {
  const length = PES_AUDIO_FIXED_BYTES + adtsFrames.byteLength;
  return concatBytes([
    PES_START_CODE_AND_AUDIO_STREAM_ID,
    Uint8Array.of((length >> BITS_PER_BYTE) & 0xff, length & 0xff),
    Uint8Array.of(PES_FLAGS_MARKER, PES_FLAGS_PTS_ONLY, PES_HEADER_DATA_BYTES_PTS_ONLY),
    encodePesTimestamp(PTS_PREFIX_PTS_ONLY, ticks),
    adtsFrames
  ]);
}

/**
 * Builds video-only MPEG-TS segments. Each segment opens with PAT and PMT; its first access unit
 * carries SPS and PPS; every access unit starts with an AUD and holds one IDR picture.
 * @param {{
 *   segmentCount: number,
 *   framesPerSegment: number,
 *   firstFrameIndex?: number,
 *   startTicks?: number
 * }} options `startTicks` is the PTS/DTS of the first frame; later frames add TICKS_PER_FRAME.
 * @returns {Array<Uint8Array>}
 */
export function buildTsVideoSegments({
  segmentCount,
  framesPerSegment,
  firstFrameIndex = 0,
  startTicks = TS_CLOCK_HZ
}) {
  const writer = new TsPacketWriter();
  const sps = buildSps();
  const pps = buildPps();
  const segments = [];
  for (let s = 0; s < segmentCount; s += 1) {
    const packets = [writer.psi(TS_PID_PAT, buildPatSection()), writer.psi(TS_PID_PMT, buildPmtSection())];
    for (let f = 0; f < framesPerSegment; f += 1) {
      const globalIndex = (s * framesPerSegment) + f;
      const parts = [buildAud()];
      if (f === 0) {
        parts.push(sps, pps);
      }
      parts.push(buildIdrSlice(firstFrameIndex + globalIndex));
      const pes = buildVideoPes(concatBytes(parts), startTicks + (globalIndex * TICKS_PER_FRAME));
      packets.push(...writer.packets(TS_PID_VIDEO, pes));
    }
    segments.push(concatBytes(packets));
  }
  return segments;
}

/**
 * Builds MPEG-TS segments that carry video, audio or both, with their own PIDs and a timeline that
 * can restart: build each timeline with its own call and `startTicks`, then join the arrays.
 * Video is the same I_PCM H.264 as buildTsVideoSegments. Audio is ADTS AAC in PES packets that carry
 * a PTS only (stream type 0x0f); the audio clock is continuous across the segments of one call.
 * @param {{
 *   segmentCount: number,
 *   framesPerSegment?: number,
 *   audioFramesPerSegment?: number,
 *   sampleRate?: number,
 *   startTicks?: number,
 *   audioLeadTicks?: number,
 *   firstFrameIndex?: number,
 *   video?: boolean,
 *   audio?: boolean,
 *   videoPid?: number,
 *   audioPid?: number
 * }} options `startTicks` is the first video PTS/DTS; the first audio PTS is `startTicks -
 *   audioLeadTicks` (audio leads video when positive).
 * @returns {Array<Uint8Array>}
 */
export function buildTsSegments({
  segmentCount,
  framesPerSegment = 0,
  audioFramesPerSegment = 0,
  sampleRate = ADTS_DEFAULT_SAMPLE_RATE,
  startTicks = TS_CLOCK_HZ,
  audioLeadTicks = 0,
  firstFrameIndex = 0,
  video = true,
  audio = false,
  videoPid = TS_PID_VIDEO,
  audioPid = TS_PID_AUDIO
}) {
  const writer = new TsPacketWriter();
  const sps = buildSps();
  const pps = buildPps();
  const streams = [];
  if (video) {
    streams.push({ type: STREAM_TYPE_H264, pid: videoPid });
  }
  if (audio) {
    streams.push({ type: STREAM_TYPE_AAC_ADTS, pid: audioPid });
  }
  const pmt = buildPmtSectionFor(streams);
  const ticksPerAudioFrame = (AAC_SAMPLES_PER_FRAME * TS_CLOCK_HZ) / sampleRate;
  const segments = [];
  for (let s = 0; s < segmentCount; s += 1) {
    const packets = [writer.psi(TS_PID_PAT, buildPatSection()), writer.psi(TS_PID_PMT, pmt)];
    if (video) {
      for (let f = 0; f < framesPerSegment; f += 1) {
        const globalIndex = (s * framesPerSegment) + f;
        const parts = [buildAud()];
        if (f === 0) {
          parts.push(sps, pps);
        }
        parts.push(buildIdrSlice(firstFrameIndex + globalIndex));
        const pes = buildVideoPes(concatBytes(parts), startTicks + (globalIndex * TICKS_PER_FRAME));
        packets.push(...writer.packets(videoPid, pes));
      }
    }
    if (audio) {
      const [adts] = buildAdtsSegments({ segmentCount: 1, framesPerSegment: audioFramesPerSegment, sampleRate });
      const firstAudioFrame = s * audioFramesPerSegment;
      const pts = Math.round(startTicks - audioLeadTicks + (firstAudioFrame * ticksPerAudioFrame));
      packets.push(...writer.packets(audioPid, buildAudioPes(adts, pts)));
    }
    segments.push(concatBytes(packets));
  }
  return segments;
}

/* ---------------------------------------------------------------- ADTS */

/** ADTS sampling frequency indexes of the sample rates the fixtures support. */
const ADTS_FREQ_INDEX_BY_RATE = new Map([[48000, 3], [44100, 4]]);
const ADTS_DEFAULT_SAMPLE_RATE = 48000;
/** AAC-LC audio object type 2, stored minus one in the ADTS profile field. */
const ADTS_PROFILE_AAC_LC = 1;
const ADTS_CHANNELS_MONO = 1;
const ADTS_HEADER_BYTES = 7;
/** syncword 0xFFF, MPEG-4, layer 0, protection_absent 1. */
const ADTS_BYTE1 = 0xf1;
const ADTS_BUFFER_FULLNESS_VBR_LOW = 0x1f;
const ADTS_BUFFER_FULLNESS_VBR_HIGH = 0xfc;
const ADTS_RAW_FRAME_BYTES = 12;
const ADTS_FRAME_LENGTH_HIGH_SHIFT = 11;
const ADTS_FRAME_LENGTH_MID_SHIFT = 3;
const ADTS_FRAME_LENGTH_LOW_MASK = 0x07;
const ADTS_FRAME_LENGTH_LOW_SHIFT = 5;
/** Samples per AAC frame. */
export const AAC_SAMPLES_PER_FRAME = 1024;

/**
 * Builds packed ADTS AAC segments (mono, AAC-LC) of opaque raw frames.
 * @param {{ segmentCount: number, framesPerSegment: number, sampleRate?: number }} options
 *   `sampleRate` is 48000 (default) or 44100.
 * @returns {Array<Uint8Array>}
 */
export function buildAdtsSegments({ segmentCount, framesPerSegment, sampleRate = ADTS_DEFAULT_SAMPLE_RATE }) {
  const frequencyIndex = ADTS_FREQ_INDEX_BY_RATE.get(sampleRate);
  if (frequencyIndex === undefined) {
    throw new Error(`Unsupported ADTS sample rate ${sampleRate}`);
  }
  const frameLength = ADTS_HEADER_BYTES + ADTS_RAW_FRAME_BYTES;
  const segments = [];
  for (let s = 0; s < segmentCount; s += 1) {
    const frames = [];
    for (let f = 0; f < framesPerSegment; f += 1) {
      const header = Uint8Array.of(
        0xff,
        ADTS_BYTE1,
        (ADTS_PROFILE_AAC_LC << 6) | (frequencyIndex << 2) | (ADTS_CHANNELS_MONO >> 2),
        ((ADTS_CHANNELS_MONO & 0x03) << 6) | (frameLength >> ADTS_FRAME_LENGTH_HIGH_SHIFT),
        (frameLength >> ADTS_FRAME_LENGTH_MID_SHIFT) & 0xff,
        ((frameLength & ADTS_FRAME_LENGTH_LOW_MASK) << ADTS_FRAME_LENGTH_LOW_SHIFT) | ADTS_BUFFER_FULLNESS_VBR_LOW,
        ADTS_BUFFER_FULLNESS_VBR_HIGH
      );
      const raw = Uint8Array.from({ length: ADTS_RAW_FRAME_BYTES }, (_, i) => (s + f + i) % BYTE_RANGE);
      frames.push(header, raw);
    }
    segments.push(concatBytes(frames));
  }
  return segments;
}

/* ---------------------------------------------------------------- ISO BMFF reader */

const BOX_HEADER_BYTES = 8;
const TKHD_TRACK_ID_OFFSET = 12;
const HDLR_HANDLER_OFFSET = 8;
const HANDLER_TYPE_BYTES = 4;
const TFHD_TRACK_ID_OFFSET = 4;
const TFDT_VALUE_OFFSET = 4;
const TFDT_VERSION_64 = 1;
const TRUN_SAMPLE_COUNT_OFFSET = 4;
const TRUN_FIRST_FIELD_OFFSET = 8;
const TRUN_DATA_OFFSET_FLAG = 0x000001;
const TRUN_FIRST_SAMPLE_FLAGS_FLAG = 0x000004;
const TRUN_SAMPLE_DURATION_FLAG = 0x000100;
const TRUN_SAMPLE_SIZE_FLAG = 0x000200;
const TRUN_SAMPLE_FLAGS_FLAG = 0x000400;
const TRUN_SAMPLE_CTS_FLAG = 0x000800;
const TRUN_FIELD_BYTES = 4;
const TFHD_FIRST_OPTIONAL_OFFSET = 8;
const TFHD_BASE_DATA_OFFSET_FLAG = 0x000001;
const TFHD_SAMPLE_DESCRIPTION_FLAG = 0x000002;
const TFHD_DEFAULT_DURATION_FLAG = 0x000008;
const TFHD_BASE_DATA_OFFSET_BYTES = 8;
const UINT24_MASK = 0xffffff;
const UINT32_RANGE = 2 ** 32;

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 * @returns {Array<{ type: string, start: number, end: number, payload: Uint8Array }>}
 */
function childBoxes(bytes, start, end) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let cursor = start;
  while (cursor + BOX_HEADER_BYTES <= end) {
    const size = view.getUint32(cursor);
    if (size < BOX_HEADER_BYTES || cursor + size > end) {
      throw new Error(`Malformed box at offset ${cursor}`);
    }
    const type = String.fromCharCode(...bytes.subarray(cursor + 4, cursor + 8));
    boxes.push({ type, start: cursor, end: cursor + size, payload: bytes.subarray(cursor + BOX_HEADER_BYTES, cursor + size) });
    cursor += size;
  }
  return boxes;
}

/**
 * @param {Uint8Array} bytes
 * @param {{ start: number, end: number }} parent
 * @param {string} type
 * @returns {{ type: string, start: number, end: number, payload: Uint8Array } | undefined}
 */
function findChild(bytes, parent, type) {
  return childBoxes(bytes, parent.start + BOX_HEADER_BYTES, parent.end).find((box) => box.type === type);
}

/**
 * @param {DataView} view
 * @param {number} tfhdStart Offset of the tfhd payload (its version and flags word).
 * @returns {number} The default sample duration, 0 when the tfhd carries none.
 */
function readTfhdDefaultDuration(view, tfhdStart) {
  const flags = view.getUint32(tfhdStart) & UINT24_MASK;
  if ((flags & TFHD_DEFAULT_DURATION_FLAG) === 0) {
    return 0;
  }
  let cursor = tfhdStart + TFHD_FIRST_OPTIONAL_OFFSET;
  if ((flags & TFHD_BASE_DATA_OFFSET_FLAG) !== 0) {
    cursor += TFHD_BASE_DATA_OFFSET_BYTES;
  }
  if ((flags & TFHD_SAMPLE_DESCRIPTION_FLAG) !== 0) {
    cursor += TRUN_FIELD_BYTES;
  }
  return view.getUint32(cursor);
}

/**
 * @param {DataView} view
 * @param {number} trunStart Offset of the trun payload (its version and flags word).
 * @param {number} defaultDuration Duration of a sample whose trun entry has none (tfhd default).
 * @returns {{ sampleDurations: Array<number>, sampleSizes: Array<number> }}
 */
function readTrunSampleFields(view, trunStart, defaultDuration) {
  const flags = view.getUint32(trunStart) & UINT24_MASK;
  const sampleCount = view.getUint32(trunStart + TRUN_SAMPLE_COUNT_OFFSET);
  let cursor = trunStart + TRUN_FIRST_FIELD_OFFSET;
  if ((flags & TRUN_DATA_OFFSET_FLAG) !== 0) {
    cursor += TRUN_FIELD_BYTES;
  }
  if ((flags & TRUN_FIRST_SAMPLE_FLAGS_FLAG) !== 0) {
    cursor += TRUN_FIELD_BYTES;
  }
  const sampleDurations = [];
  const sampleSizes = [];
  for (let i = 0; i < sampleCount; i += 1) {
    if ((flags & TRUN_SAMPLE_DURATION_FLAG) !== 0) {
      sampleDurations.push(view.getUint32(cursor));
      cursor += TRUN_FIELD_BYTES;
    } else if (defaultDuration > 0) {
      sampleDurations.push(defaultDuration);
    }
    if ((flags & TRUN_SAMPLE_SIZE_FLAG) !== 0) {
      sampleSizes.push(view.getUint32(cursor));
      cursor += TRUN_FIELD_BYTES;
    }
    if ((flags & TRUN_SAMPLE_FLAGS_FLAG) !== 0) {
      cursor += TRUN_FIELD_BYTES;
    }
    if ((flags & TRUN_SAMPLE_CTS_FLAG) !== 0) {
      cursor += TRUN_FIELD_BYTES;
    }
  }
  return { sampleDurations, sampleSizes };
}

/**
 * Reads the structure of a fragmented MP4: top-level box order, the tracks of the moov box and,
 * for every moof, the track id, base decode time and sample count of each traf.
 * @param {Uint8Array} bytes
 * `sampleDurations` and `sampleSizes` list the per-sample durations (trun entry, else the tfhd default) and
 * sizes; a list is empty when neither source carries it.
 * @returns {{
 *   topLevelTypes: Array<string>,
 *   tracks: Array<{ trackId: number, handler: string }>,
 *   fragments: Array<{ trackId: number, baseDecodeTime: number, sampleCount: number, sampleDurations: Array<number>, sampleSizes: Array<number> }>
 * }}
 */
export function describeFmp4(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = childBoxes(bytes, 0, bytes.byteLength);
  const tracks = [];
  const fragments = [];
  for (const box of top) {
    if (box.type === 'moov') {
      for (const trak of childBoxes(bytes, box.start + BOX_HEADER_BYTES, box.end).filter((b) => b.type === 'trak')) {
        const tkhd = findChild(bytes, trak, 'tkhd');
        const mdia = findChild(bytes, trak, 'mdia');
        const hdlr = findChild(bytes, mdia, 'hdlr');
        const trackId = view.getUint32(tkhd.start + BOX_HEADER_BYTES + TKHD_TRACK_ID_OFFSET);
        const handlerStart = hdlr.start + BOX_HEADER_BYTES + HDLR_HANDLER_OFFSET;
        tracks.push({ trackId, handler: String.fromCharCode(...bytes.subarray(handlerStart, handlerStart + HANDLER_TYPE_BYTES)) });
      }
    } else if (box.type === 'moof') {
      for (const traf of childBoxes(bytes, box.start + BOX_HEADER_BYTES, box.end).filter((b) => b.type === 'traf')) {
        const tfhd = findChild(bytes, traf, 'tfhd');
        const tfdt = findChild(bytes, traf, 'tfdt');
        const trun = findChild(bytes, traf, 'trun');
        const tfdtStart = tfdt.start + BOX_HEADER_BYTES;
        const baseDecodeTime = bytes[tfdtStart] === TFDT_VERSION_64
          ? (view.getUint32(tfdtStart + TFDT_VALUE_OFFSET) * UINT32_RANGE) + view.getUint32(tfdtStart + TFDT_VALUE_OFFSET + 4)
          : view.getUint32(tfdtStart + TFDT_VALUE_OFFSET);
        fragments.push({
          trackId: view.getUint32(tfhd.start + BOX_HEADER_BYTES + TFHD_TRACK_ID_OFFSET),
          baseDecodeTime,
          sampleCount: view.getUint32(trun.start + BOX_HEADER_BYTES + TRUN_SAMPLE_COUNT_OFFSET),
          ...readTrunSampleFields(view, trun.start + BOX_HEADER_BYTES, readTfhdDefaultDuration(view, tfhd.start + BOX_HEADER_BYTES))
        });
      }
    }
  }
  return { topLevelTypes: top.map((box) => box.type), tracks, fragments };
}

/**
 * @param {ReturnType<typeof describeFmp4>} description
 * @param {number} trackId
 * @returns {number} Total trun sample count of the track.
 */
export function totalSamples(description, trackId) {
  return description.fragments
    .filter((fragment) => fragment.trackId === trackId)
    .reduce((sum, fragment) => sum + fragment.sampleCount, 0);
}

/* ---------------------------------------------------------------- WebM */

const ID_EBML = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3);
const ID_DOC_TYPE = Uint8Array.of(0x42, 0x82);
const ID_SEGMENT = Uint8Array.of(0x18, 0x53, 0x80, 0x67);
const ID_INFO = Uint8Array.of(0x15, 0x49, 0xa9, 0x66);
const ID_TIMESTAMP_SCALE = Uint8Array.of(0x2a, 0xd7, 0xb1);
const ID_TRACKS = Uint8Array.of(0x16, 0x54, 0xae, 0x6b);
const ID_TRACK_ENTRY = Uint8Array.of(0xae);
const ID_TRACK_NUMBER = Uint8Array.of(0xd7);
const ID_TRACK_UID = Uint8Array.of(0x73, 0xc5);
const ID_TRACK_TYPE = Uint8Array.of(0x83);
const ID_CODEC_ID = Uint8Array.of(0x86);
const ID_CLUSTER = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75);
const ID_CLUSTER_TIMESTAMP = Uint8Array.of(0xe7);
const ID_SIMPLE_BLOCK = Uint8Array.of(0xa3);
const SIMPLE_BLOCK_KEYFRAME_FLAG = 0x80;
const SIMPLE_BLOCK_PAYLOAD_BYTES = 6;
const VINT_MARKER_BASE = 0x80;
const MAX_VINT_BYTES = 8;
const BITS_PER_VINT_BYTE = 7;
/** TimestampScale of one millisecond per tick, in nanoseconds. */
export const WEBM_MS_TIMESTAMP_SCALE = 1000000;
/** Spacing between the blocks of a cluster, in timestamp ticks. */
export const WEBM_BLOCK_SPACING_TICKS = 20;

const textEncoder = new TextEncoder();

/**
 * @param {number} value
 * @returns {Uint8Array} Minimal big-endian unsigned integer payload.
 */
function uintPayload(value) {
  const bytes = [];
  let rest = value;
  do {
    bytes.unshift(rest % BYTE_RANGE);
    rest = Math.floor(rest / BYTE_RANGE);
  } while (rest > 0);
  return Uint8Array.from(bytes);
}

/**
 * @param {number} size
 * @returns {Uint8Array} EBML data size VINT.
 */
function sizeVint(size) {
  for (let length = 1; length <= MAX_VINT_BYTES; length += 1) {
    if (size < (2 ** (BITS_PER_VINT_BYTE * length)) - 1) {
      const out = new Uint8Array(length);
      let rest = size;
      for (let i = length - 1; i >= 0; i -= 1) {
        out[i] = rest % BYTE_RANGE;
        rest = Math.floor(rest / BYTE_RANGE);
      }
      out[0] |= VINT_MARKER_BASE >> (length - 1);
      return out;
    }
  }
  throw new Error('EBML element too large');
}

/**
 * @param {Uint8Array} id
 * @param {Array<Uint8Array>} children
 * @returns {Uint8Array} One EBML element.
 */
function ebml(id, children) {
  const payload = concatBytes(children);
  return concatBytes([id, sizeVint(payload.byteLength), payload]);
}

/**
 * Builds a WebM initialization segment (EBML header, Segment holding Info and Tracks).
 * @param {{ trackNumber?: number, trackType: number, codec: string, timestampScale?: number, clusters?: Array<Uint8Array> }} options
 *   `clusters` appends clusters to the same buffer, the shape of a DASH-style first file.
 * @returns {Uint8Array}
 */
export function buildWebmInit({
  trackNumber = 1,
  trackType,
  codec,
  timestampScale = WEBM_MS_TIMESTAMP_SCALE,
  clusters = []
}) {
  const header = ebml(ID_EBML, [ebml(ID_DOC_TYPE, [textEncoder.encode('webm')])]);
  const info = ebml(ID_INFO, [ebml(ID_TIMESTAMP_SCALE, [uintPayload(timestampScale)])]);
  const entry = ebml(ID_TRACK_ENTRY, [
    ebml(ID_TRACK_NUMBER, [uintPayload(trackNumber)]),
    ebml(ID_TRACK_UID, [uintPayload(trackNumber)]),
    ebml(ID_TRACK_TYPE, [uintPayload(trackType)]),
    ebml(ID_CODEC_ID, [textEncoder.encode(codec)])
  ]);
  const segment = ebml(ID_SEGMENT, [info, ebml(ID_TRACKS, [entry]), ...clusters]);
  return concatBytes([header, segment]);
}

/**
 * Builds one Cluster holding `blockCount` SimpleBlocks of one track.
 * @param {{ timestamp: number, trackNumber?: number, blockCount: number }} options
 * @returns {Uint8Array}
 */
export function buildWebmCluster({ timestamp, trackNumber = 1, blockCount }) {
  const blocks = Array.from({ length: blockCount }, (_, i) => ebml(ID_SIMPLE_BLOCK, [
    sizeVint(trackNumber),
    Uint8Array.of(0, i * WEBM_BLOCK_SPACING_TICKS, SIMPLE_BLOCK_KEYFRAME_FLAG),
    new Uint8Array(SIMPLE_BLOCK_PAYLOAD_BYTES).fill((timestamp + i) % BYTE_RANGE)
  ]));
  return ebml(ID_CLUSTER, [ebml(ID_CLUSTER_TIMESTAMP, [uintPayload(timestamp)]), ...blocks]);
}

/* ---------------------------------------------------------------- storage and readers */

/**
 * In-memory stand-in for navigator.storage (OPFS) that keeps the files currently present.
 * @returns {{
 *   storage: { getDirectory: () => Promise<object> },
 *   files: Map<string, Array<Uint8Array>>
 * }}
 */
export function createMemoryStorage() {
  const files = new Map();
  const dir = {
    async getFileHandle(name) {
      const chunks = [];
      files.set(name, chunks);
      return {
        async createWritable() {
          return {
            async write(chunk) {
              chunks.push(chunk.slice());
            },
            async close() {},
            async abort() {}
          };
        },
        async getFile() {
          return new Blob(chunks);
        }
      };
    },
    async removeEntry(name) {
      files.delete(name);
    }
  };
  return {
    storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) },
    files
  };
}

/**
 * Builds a finalized reader with the real live segment spool.
 * @param {{
 *   storageApi: object,
 *   requestId: string,
 *   role: string,
 *   mimeType: string,
 *   init?: Uint8Array | null,
 *   segments: Array<Uint8Array>,
 *   discontinuities?: Iterable<number>
 * }} options `storageApi` without getDirectory selects the in-memory reader.
 * @returns {Promise<{ blob: Blob, headBytes: Uint8Array, initSegment: Uint8Array | null, count: number, discontinuityIndices: Set<number>, readSegment: (index: number) => Promise<Uint8Array>, dispose: () => Promise<void> }>}
 */
export async function buildReader({ storageApi, requestId, role, mimeType, init = null, segments, discontinuities = [] }) {
  const spool = await createLiveSegmentSpool(requestId, { storageApi, role });
  if (init) {
    await spool.appendInit(init);
  }
  const marked = new Set(discontinuities);
  for (let i = 0; i < segments.length; i += 1) {
    await spool.appendSegment(segments[i], { discontinuity: marked.has(i) });
  }
  return spool.finalize(mimeType);
}

const EBML_CLUSTER_ID = 0x1f43b675;
const EBML_SEGMENT_ID = 0x18538067;
const EBML_CLUSTER_TIMESTAMP_ID = 0xe7;
const EBML_SIMPLE_BLOCK_ID = 0xa3;
const EBML_UNKNOWN_SIZE = -1;
const MAX_ID_BYTES = 4;

/**
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {{ id: number, idLength: number, size: number, sizeLength: number }}
 */
function readElementHeader(bytes, offset) {
  const idLength = Math.clz32(bytes[offset]) - 24 + 1;
  if (idLength > MAX_ID_BYTES) {
    throw new Error(`Invalid EBML id at offset ${offset}`);
  }
  let id = 0;
  for (let i = 0; i < idLength; i += 1) {
    id = (id * BYTE_RANGE) + bytes[offset + i];
  }
  const sizeStart = offset + idLength;
  const sizeLength = Math.clz32(bytes[sizeStart]) - 24 + 1;
  let size = bytes[sizeStart] & ((VINT_MARKER_BASE >> (sizeLength - 1)) - 1);
  let allOnes = size === (VINT_MARKER_BASE >> (sizeLength - 1)) - 1;
  for (let i = 1; i < sizeLength; i += 1) {
    size = (size * BYTE_RANGE) + bytes[sizeStart + i];
    allOnes = allOnes && bytes[sizeStart + i] === 0xff;
  }
  return { id, idLength, size: allOnes ? EBML_UNKNOWN_SIZE : size, sizeLength };
}

/**
 * Lists the clusters of a WebM file with their timestamp and the track of their first block.
 * Descends into the Segment (known or unknown size); clusters must have a known size.
 * @param {Uint8Array} bytes
 * @returns {Array<{ timestamp: number, trackNumber: number }>}
 */
export function readWebmClusters(bytes) {
  const clusters = [];
  const walk = (start, end) => {
    let offset = start;
    while (offset < end) {
      const header = readElementHeader(bytes, offset);
      const dataStart = offset + header.idLength + header.sizeLength;
      const dataEnd = header.size === EBML_UNKNOWN_SIZE ? end : dataStart + header.size;
      if (header.id === EBML_SEGMENT_ID) {
        walk(dataStart, dataEnd);
      } else if (header.id === EBML_CLUSTER_ID) {
        const cluster = { timestamp: 0, trackNumber: 0 };
        let inner = dataStart;
        while (inner < dataEnd) {
          const child = readElementHeader(bytes, inner);
          const childStart = inner + child.idLength + child.sizeLength;
          if (child.id === EBML_CLUSTER_TIMESTAMP_ID) {
            cluster.timestamp = 0;
            for (let i = childStart; i < childStart + child.size; i += 1) {
              cluster.timestamp = (cluster.timestamp * BYTE_RANGE) + bytes[i];
            }
          } else if (child.id === EBML_SIMPLE_BLOCK_ID && cluster.trackNumber === 0) {
            cluster.trackNumber = bytes[childStart] & (VINT_MARKER_BASE - 1);
          }
          inner = childStart + child.size;
        }
        clusters.push(cluster);
      }
      offset = dataEnd;
    }
  };
  walk(0, bytes.byteLength);
  return clusters;
}
