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

import { buildIsoBox } from './fmp4_muxer.js';

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000,
  44100, 32000, 24000, 22050,
  16000, 12000, 11025, 8000, 7350
];
const AAC_SAMPLES_PER_FRAME = 1024;
const ADTS_BASE_HEADER_BYTES = 7;
const ADTS_CRC_HEADER_BYTES = 9;
const AUDIO_TRACK_ID = 1;
// Fallback AAC configuration (AAC-LC, 44.1 kHz, stereo) used until the first ADTS header is read.
const DEFAULT_AAC_OBJECT_TYPE = 2;
const DEFAULT_ADTS_FREQ_INDEX = 4;
const DEFAULT_ADTS_SAMPLE_RATE = 44100;
const DEFAULT_ADTS_CHANNEL_CONFIG = 2;

function toUint8(input) {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

/**
 * Returns the byte offset past any leading ID3v2 metadata tags (common on HLS .aac segments).
 * @param {Uint8Array} bytes
 * @param {number} [offset=0]
 * @returns {number}
 */
export function skipLeadingId3v2Tags(bytes, offset = 0) {
  let cursor = offset;
  while (
    cursor + 10 <= bytes.byteLength &&
    bytes[cursor] === 0x49 &&
    bytes[cursor + 1] === 0x44 &&
    bytes[cursor + 2] === 0x33
  ) {
    const syncsafeSize =
      ((bytes[cursor + 6] & 0x7f) << 21) |
      ((bytes[cursor + 7] & 0x7f) << 14) |
      ((bytes[cursor + 8] & 0x7f) << 7) |
      (bytes[cursor + 9] & 0x7f);
    const hasFooter = (bytes[cursor + 5] & 0x10) !== 0;
    const totalTagSize = 10 + syncsafeSize + (hasFooter ? 10 : 0);
    if (totalTagSize < 10 || cursor + totalTagSize > bytes.byteLength) {
      break;
    }
    cursor += totalTagSize;
  }
  return cursor;
}

/**
 * Checks whether a buffer starts (optionally after ID3v2 tags) with an ADTS AAC syncword.
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {boolean}
 */
export function looksLikeAdtsAudio(input) {
  if (!input) {
    return false;
  }
  const bytes = toUint8(input);
  const start = skipLeadingId3v2Tags(bytes, 0);
  if (start + ADTS_BASE_HEADER_BYTES > bytes.byteLength) {
    return false;
  }
  if (bytes[start] !== 0xff || (bytes[start + 1] & 0xf6) !== 0xf0) {
    return false;
  }
  const freqIndex = (bytes[start + 2] >> 2) & 0x0f;
  const frameLen =
    ((bytes[start + 3] & 0x03) << 11) |
    (bytes[start + 4] << 3) |
    ((bytes[start + 5] >> 5) & 0x07);
  return freqIndex < ADTS_SAMPLE_RATES.length && frameLen >= ADTS_BASE_HEADER_BYTES;
}

/**
 * Parses concatenated ADTS AAC frames inside a single segment buffer.
 * @param {ArrayBuffer | Uint8Array} input
 * @returns {{
 *   objectType: number,
 *   freqIndex: number,
 *   sampleRate: number,
 *   channelConfig: number,
 *   rawFrames: Array<Uint8Array>
 * }}
 */
export function parseAdtsFrames(input) {
  const bytes = toUint8(input);
  let cursor = skipLeadingId3v2Tags(bytes, 0);
  let objectType = DEFAULT_AAC_OBJECT_TYPE;
  let freqIndex = DEFAULT_ADTS_FREQ_INDEX;
  let sampleRate = DEFAULT_ADTS_SAMPLE_RATE;
  let channelConfig = DEFAULT_ADTS_CHANNEL_CONFIG;
  const rawFrames = [];

  while (cursor + ADTS_BASE_HEADER_BYTES <= bytes.byteLength) {
    if (bytes[cursor] === 0x49 && bytes[cursor + 1] === 0x44 && bytes[cursor + 2] === 0x33) {
      const skipped = skipLeadingId3v2Tags(bytes, cursor);
      if (skipped > cursor) {
        cursor = skipped;
        continue;
      }
    }
    if (bytes[cursor] !== 0xff || (bytes[cursor + 1] & 0xf6) !== 0xf0) {
      cursor += 1;
      continue;
    }

    const noCrc = (bytes[cursor + 1] & 0x01) === 1;
    const headerLen = noCrc ? ADTS_BASE_HEADER_BYTES : ADTS_CRC_HEADER_BYTES;
    const profile = ((bytes[cursor + 2] >> 6) & 0x03) + 1;
    const fIdx = (bytes[cursor + 2] >> 2) & 0x0f;
    const chCfg = ((bytes[cursor + 2] & 0x01) << 2) | ((bytes[cursor + 3] >> 6) & 0x03);
    const frameLen =
      ((bytes[cursor + 3] & 0x03) << 11) |
      (bytes[cursor + 4] << 3) |
      ((bytes[cursor + 5] >> 5) & 0x07);

    if (
      fIdx >= ADTS_SAMPLE_RATES.length ||
      frameLen < headerLen ||
      cursor + frameLen > bytes.byteLength
    ) {
      cursor += 1;
      continue;
    }

    if (rawFrames.length === 0) {
      objectType = profile;
      freqIndex = fIdx;
      sampleRate = ADTS_SAMPLE_RATES[fIdx];
      channelConfig = chCfg > 0 ? chCfg : 2;
    }
    rawFrames.push(bytes.subarray(cursor + headerLen, cursor + frameLen));
    cursor += frameLen;
  }

  return {
    objectType,
    freqIndex,
    sampleRate,
    channelConfig,
    rawFrames
  };
}

// ISO/IEC 14496-12 version 0 mvhd/tkhd body offsets, counted after the 4-byte version/flags field.
const FIXED_16_16_UNITY = 0x00010000;
const FIXED_8_8_UNITY = 0x0100;
const MATRIX_W_UNITY = 0x40000000;
const MVHD_RATE_OFFSET = 16;
const MVHD_VOLUME_OFFSET = 20;
const MVHD_MATRIX_A_OFFSET = 32;
const MVHD_MATRIX_D_OFFSET = 48;
const MVHD_MATRIX_W_OFFSET = 64;
const MVHD_NEXT_TRACK_ID_OFFSET = 92;
const TKHD_VOLUME_OFFSET = 32;
const TKHD_MATRIX_A_OFFSET = 36;
const TKHD_MATRIX_D_OFFSET = 52;
const TKHD_MATRIX_W_OFFSET = 68;
// ISO/IEC 14496-12 8.4.3 hdlr body after version/flags: pre_defined(4) handler_type(4) reserved(12) name
const HDLR_HANDLER_TYPE_OFFSET = 4;
const HDLR_RESERVED_BYTES = 12;
const HDLR_NAME_OFFSET = HDLR_HANDLER_TYPE_OFFSET + 4 + HDLR_RESERVED_BYTES;
const HDLR_SOUND_NAME = 'Sound\0';

export function buildFullIsoBox(type, version, flags, payload) {
  const full = new Uint8Array(4 + payload.byteLength);
  full[0] = version & 0xff;
  full[1] = (flags >> 16) & 0xff;
  full[2] = (flags >> 8) & 0xff;
  full[3] = flags & 0xff;
  full.set(payload, 4);
  return buildIsoBox(type, [full]);
}

function encodeAscii(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str.charCodeAt(i);
  }
  return out;
}

/**
 * Builds a minimal ISO BMFF `'soun'` initialization segment wrapping an arbitrary AudioSampleEntry box.
 * @param {{ sampleRate: number, defaultSampleDuration: number, sampleEntryBox: Uint8Array, compatBrands?: string }} params
 * @returns {Uint8Array}
 */
export function buildSoundFmp4InitSegment({
  sampleRate,
  defaultSampleDuration,
  sampleEntryBox,
  compatBrands = 'isommp41'
}) {
  const ftyp = buildIsoBox('ftyp', [
    encodeAscii('isom'),
    new Uint8Array([0, 0, 2, 0]),
    encodeAscii(compatBrands)
  ]);

  const mvhdBody = new Uint8Array(96);
  const mvhdView = new DataView(mvhdBody.buffer);
  mvhdView.setUint32(8, sampleRate, false);
  mvhdView.setUint32(MVHD_RATE_OFFSET, FIXED_16_16_UNITY, false); // rate 1.0
  mvhdView.setUint16(MVHD_VOLUME_OFFSET, FIXED_8_8_UNITY, false); // volume 1.0
  mvhdView.setUint32(MVHD_MATRIX_A_OFFSET, FIXED_16_16_UNITY, false);
  mvhdView.setUint32(MVHD_MATRIX_D_OFFSET, FIXED_16_16_UNITY, false);
  mvhdView.setUint32(MVHD_MATRIX_W_OFFSET, MATRIX_W_UNITY, false);
  mvhdView.setUint32(MVHD_NEXT_TRACK_ID_OFFSET, AUDIO_TRACK_ID + 1, false);
  const mvhd = buildFullIsoBox('mvhd', 0, 0, mvhdBody);

  const tkhdBody = new Uint8Array(80);
  const tkhdView = new DataView(tkhdBody.buffer);
  tkhdView.setUint32(8, AUDIO_TRACK_ID, false);
  tkhdView.setUint16(TKHD_VOLUME_OFFSET, FIXED_8_8_UNITY, false); // audio volume 1.0
  tkhdView.setUint32(TKHD_MATRIX_A_OFFSET, FIXED_16_16_UNITY, false);
  tkhdView.setUint32(TKHD_MATRIX_D_OFFSET, FIXED_16_16_UNITY, false);
  tkhdView.setUint32(TKHD_MATRIX_W_OFFSET, MATRIX_W_UNITY, false);
  const tkhd = buildFullIsoBox('tkhd', 0, 0x07, tkhdBody);

  const mdhdBody = new Uint8Array(20);
  const mdhdView = new DataView(mdhdBody.buffer);
  mdhdView.setUint32(8, sampleRate, false);
  mdhdView.setUint16(16, 0x55c4, false); // 'und'
  const mdhd = buildFullIsoBox('mdhd', 0, 0, mdhdBody);

  const hdlrBody = new Uint8Array(HDLR_NAME_OFFSET + HDLR_SOUND_NAME.length);
  hdlrBody.set(encodeAscii('soun'), HDLR_HANDLER_TYPE_OFFSET);
  hdlrBody.set(encodeAscii(HDLR_SOUND_NAME), HDLR_NAME_OFFSET);
  const hdlr = buildFullIsoBox('hdlr', 0, 0, hdlrBody);

  const smhd = buildFullIsoBox('smhd', 0, 0, new Uint8Array(4));
  const urlBox = buildFullIsoBox('url ', 0, 1, new Uint8Array(0));
  const drefPayload = new Uint8Array(4 + urlBox.byteLength);
  new DataView(drefPayload.buffer).setUint32(0, 1, false);
  drefPayload.set(urlBox, 4);
  const dref = buildFullIsoBox('dref', 0, 0, drefPayload);
  const dinf = buildIsoBox('dinf', [dref]);

  const stsdPayload = new Uint8Array(4 + sampleEntryBox.byteLength);
  new DataView(stsdPayload.buffer).setUint32(0, 1, false);
  stsdPayload.set(sampleEntryBox, 4);
  const stsd = buildFullIsoBox('stsd', 0, 0, stsdPayload);
  const emptyCountBox = new Uint8Array(4);
  const stts = buildFullIsoBox('stts', 0, 0, emptyCountBox);
  const stsc = buildFullIsoBox('stsc', 0, 0, emptyCountBox);
  const stsz = buildFullIsoBox('stsz', 0, 0, new Uint8Array(8));
  const stco = buildFullIsoBox('stco', 0, 0, emptyCountBox);
  const stbl = buildIsoBox('stbl', [stsd, stts, stsc, stsz, stco]);

  const minf = buildIsoBox('minf', [smhd, dinf, stbl]);
  const mdia = buildIsoBox('mdia', [mdhd, hdlr, minf]);
  const trak = buildIsoBox('trak', [tkhd, mdia]);

  const trexBody = new Uint8Array(20);
  const trexView = new DataView(trexBody.buffer);
  trexView.setUint32(0, AUDIO_TRACK_ID, false);
  trexView.setUint32(4, 1, false); // default_sample_description_index
  trexView.setUint32(8, defaultSampleDuration, false); // default_sample_duration
  const trex = buildFullIsoBox('trex', 0, 0, trexBody);
  const mvex = buildIsoBox('mvex', [trex]);

  const moov = buildIsoBox('moov', [mvhd, trak, mvex]);
  const initSegment = new Uint8Array(ftyp.byteLength + moov.byteLength);
  initSegment.set(ftyp, 0);
  initSegment.set(moov, ftyp.byteLength);
  return initSegment;
}

/**
 * Builds an ISO BMFF `'soun'` initialization segment matching ADTS AAC parameters.
 * @param {{ objectType: number, freqIndex: number, sampleRate: number, channelConfig: number }} params
 * @returns {Uint8Array}
 */
function buildAacFmp4InitSegment({ objectType, freqIndex, sampleRate, channelConfig }) {
  // 2-byte AudioSpecificConfig: 5 bits objectType | 4 bits freqIndex | 4 bits channelConfig | 3 bits 0
  const ascByte0 = ((objectType & 0x1f) << 3) | ((freqIndex >> 1) & 0x07);
  const ascByte1 = ((freqIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
  const esdsPayload = new Uint8Array([
    0x03, 25, 0x00, AUDIO_TRACK_ID, 0x00,
    0x04, 17, 0x40, 0x15, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x05, 2, ascByte0, ascByte1,
    0x06, 1, 0x02
  ]);
  const esds = buildFullIsoBox('esds', 0, 0, esdsPayload);

  const mp4aHeader = new Uint8Array(28);
  const mp4aView = new DataView(mp4aHeader.buffer);
  mp4aView.setUint16(6, 1, false); // data_reference_index
  mp4aView.setUint16(16, channelConfig, false);
  mp4aView.setUint16(18, 16, false); // sample size
  // ISO 14496-12: 16.16 fixed-point field stores 0 when sampleRate > 65535 (carried in esds ASC)
  mp4aView.setUint32(24, sampleRate <= 0xffff ? (sampleRate << 16) : 0, false);
  const mp4a = buildIsoBox('mp4a', [mp4aHeader, esds]);

  return buildSoundFmp4InitSegment({
    sampleRate,
    defaultSampleDuration: AAC_SAMPLES_PER_FRAME,
    sampleEntryBox: mp4a
  });
}

/**
 * Wraps one segment's raw audio frames inside a self-contained fMP4 fragment (moof + mdat).
 * Supports fixed defaultSampleDuration or per-sample durations when sampleDurations is provided.
 * @param {Array<Uint8Array>} rawFrames
 * @param {number} sequenceNumber
 * @param {number} baseDecodeTimeSamples
 * @param {number} [defaultSampleDuration=AAC_SAMPLES_PER_FRAME]
 * @param {Array<number> | null} [sampleDurations=null]
 * @returns {Uint8Array}
 */
export function buildSoundFmp4Fragment(
  rawFrames,
  sequenceNumber,
  baseDecodeTimeSamples,
  defaultSampleDuration = AAC_SAMPLES_PER_FRAME,
  sampleDurations = null
) {
  const mfhdPayload = new Uint8Array(4);
  new DataView(mfhdPayload.buffer).setUint32(0, sequenceNumber, false);
  const mfhd = buildFullIsoBox('mfhd', 0, 0, mfhdPayload);

  const hasPerSampleDurations = Array.isArray(sampleDurations) && sampleDurations.length === rawFrames.length;
  // default-base-is-moof (0x020000) | default-sample-duration-present (0x000008)
  const tfhdFlags = hasPerSampleDurations ? 0x020000 : 0x020008;
  const tfhdBody = new Uint8Array(hasPerSampleDurations ? 4 : 8);
  const tfhdView = new DataView(tfhdBody.buffer);
  tfhdView.setUint32(0, AUDIO_TRACK_ID, false);
  if (!hasPerSampleDurations) {
    tfhdView.setUint32(4, defaultSampleDuration, false);
  }
  const tfhd = buildFullIsoBox('tfhd', 0, tfhdFlags, tfhdBody);

  // tfdt version 1 (64-bit baseMediaDecodeTime)
  const tfdtBody = new Uint8Array(8);
  const tfdtView = new DataView(tfdtBody.buffer);
  tfdtView.setBigUint64(0, BigInt(Math.max(0, Math.floor(baseDecodeTimeSamples))), false);
  const tfdt = buildFullIsoBox('tfdt', 1, 0, tfdtBody);

  // trun flags: data-offset-present (0x000001) | [sample-duration (0x000100)] | sample-size (0x000200)
  const trunFlags = hasPerSampleDurations ? 0x000301 : 0x000201;
  const entryBytes = hasPerSampleDurations ? 8 : 4;
  const trunBody = new Uint8Array(8 + (rawFrames.length * entryBytes));
  const trunView = new DataView(trunBody.buffer);
  trunView.setUint32(0, rawFrames.length, false);
  trunView.setInt32(4, 0, false); // placeholder data_offset patched once moof size is known
  let mdatPayloadBytes = 0;
  for (let i = 0; i < rawFrames.length; i += 1) {
    const rowPos = 8 + (i * entryBytes);
    if (hasPerSampleDurations) {
      trunView.setUint32(rowPos, sampleDurations[i], false);
      trunView.setUint32(rowPos + 4, rawFrames[i].byteLength, false);
    } else {
      trunView.setUint32(rowPos, rawFrames[i].byteLength, false);
    }
    mdatPayloadBytes += rawFrames[i].byteLength;
  }
  const trun = buildFullIsoBox('trun', 0, trunFlags, trunBody);

  const traf = buildIsoBox('traf', [tfhd, tfdt, trun]);
  const moof = buildIsoBox('moof', [mfhd, traf]);
  const dataOffset = moof.byteLength + 8;

  // trun starts after 16-byte tfhd/tfdt/... header end; data_offset is 16 bytes into trun box
  const trunBoxSize = trun.byteLength;
  const trunDataOffsetPos = moof.byteLength - trunBoxSize + 16;
  new DataView(moof.buffer, moof.byteOffset).setInt32(trunDataOffsetPos, dataOffset, false);

  const mdat = new Uint8Array(8 + mdatPayloadBytes);
  const mdatView = new DataView(mdat.buffer);
  mdatView.setUint32(0, mdat.byteLength, false);
  mdat.set(encodeAscii('mdat'), 4);
  let cursor = 8;
  for (const frame of rawFrames) {
    mdat.set(frame, cursor);
    cursor += frame.byteLength;
  }

  const fragment = new Uint8Array(moof.byteLength + mdat.byteLength);
  fragment.set(moof, 0);
  fragment.set(mdat, moof.byteLength);
  return fragment;
}

function buildAacFmp4Fragment(rawFrames, sequenceNumber, baseDecodeTimeSamples) {
  return buildSoundFmp4Fragment(rawFrames, sequenceNumber, baseDecodeTimeSamples, AAC_SAMPLES_PER_FRAME);
}

/**
 * Transmuxes raw ADTS AAC segments (with optional leading ID3v2 tags) into single-track fMP4 parts.
 * @param {Array<ArrayBuffer | Uint8Array>} adtsSegments
 * @param {{ baseMediaDecodeTime?: number, startSequenceNumber?: number }} [options={}]
 * @returns {{
 *   initSegment: Uint8Array,
 *   dataChunks: Array<Uint8Array>,
 *   parts: Array<Uint8Array>,
 *   nextMediaDecodeTime: number,
 *   nextSequenceNumber: number
 * }}
 */
export function transmuxAdtsSegmentsToFmp4Parts(adtsSegments, options = {}) {
  if (!Array.isArray(adtsSegments) || adtsSegments.length === 0) {
    throw new Error('TRANSMUX_EMPTY');
  }

  let streamParams = null;
  let seqNum = Number.isFinite(options.startSequenceNumber) && options.startSequenceNumber > 0
    ? Math.trunc(options.startSequenceNumber)
    : 1;
  let sampleTime = Number.isFinite(options.baseMediaDecodeTime) && options.baseMediaDecodeTime >= 0
    ? Math.trunc(options.baseMediaDecodeTime)
    : 0;
  const dataChunks = [];

  for (const seg of adtsSegments) {
    const parsed = parseAdtsFrames(seg);
    if (parsed.rawFrames.length === 0) {
      continue;
    }
    if (!streamParams) {
      streamParams = parsed;
    }
    const fragment = buildAacFmp4Fragment(parsed.rawFrames, seqNum, sampleTime);
    dataChunks.push(fragment);
    seqNum += 1;
    sampleTime += parsed.rawFrames.length * AAC_SAMPLES_PER_FRAME;
  }

  if (!streamParams || dataChunks.length === 0) {
    throw new Error('TRANSMUX_EMPTY');
  }

  const initSegment = buildAacFmp4InitSegment(streamParams);
  return {
    initSegment,
    dataChunks,
    parts: [initSegment, ...dataChunks],
    nextMediaDecodeTime: sampleTime,
    nextSequenceNumber: seqNum
  };
}
