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
import { ANIMATED_EXPORT_PRESETS, LIMITS, SORT_MODES, UNIT_CONVERSIONS } from '../src/config/constants.js';
import {
  buildAnimatedExportPayload,
  buildStickerPackItem,
  createRovingGroup,
  formatBytes,
  describeErrorReason,
  formatDuration,
  getLeafFileName,
  getEstimatedStreamBytes,
  isAriaDisabled,
  isCancelledErrorCode,
  localizeError,
  matchesFilter,
  matchesImageQuickFilters,
  matchesSearch,
  setAriaDisabled,
  runWithConcurrency,
  sortMediaItems
} from '../src/popup/popup_helpers.js';

test('formatBytes and formatDuration produce compact readable strings', () => {
  const translate = (key, args = []) => `${key}:${args.join(',')}`;
  assert.equal(formatBytes(0, translate), '');
  assert.equal(formatBytes(512, translate), 'popup_unit_kb:1');
  assert.equal(formatBytes(2048, translate), 'popup_unit_kb:2');
  assert.equal(formatBytes(3 * UNIT_CONVERSIONS.BYTES_PER_MB, translate), 'popup_unit_mb:3');
  assert.equal(formatBytes(1.5 * UNIT_CONVERSIONS.BYTES_PER_MB, translate), 'popup_unit_mb:1.5');
  assert.equal(formatBytes(2.5 * UNIT_CONVERSIONS.BYTES_PER_GB, translate), 'popup_unit_gb:2.5');
  assert.equal(formatBytes(UNIT_CONVERSIONS.BYTES_PER_GB - 1, translate).startsWith('popup_unit_mb:'), true);

  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(9), '0:09');
  assert.equal(formatDuration(125), '2:05');
});

test('localizeError maps all known internal error codes cleanly', () => {
  const translate = (key, args = []) => (args.length ? `${key}:${args.join(',')}` : key);

  assert.equal(localizeError('ENCRYPTED_STREAM', translate), 'popup_error_encrypted_stream');
  assert.equal(localizeError('LIVE_STREAM', translate), 'popup_error_live_stream');
  assert.equal(localizeError('EMPTY_PLAYLIST', translate), 'popup_error_empty_playlist');
  assert.equal(localizeError('FETCH_TIMEOUT', translate), 'popup_error_fetch_timeout');
  assert.equal(localizeError('INVALID_URL', translate), 'popup_error_invalid_url');
  assert.equal(localizeError('INVALID_DASH_MANIFEST', translate), 'popup_error_invalid_manifest');
  assert.equal(localizeError('PLAY_FIRST', translate), 'popup_error_play_first');
  assert.equal(localizeError('CLEAR_FAILED', translate), 'popup_error_clear_failed');
  assert.equal(localizeError('INVALID_FMP4_INIT', translate), 'popup_error_invalid_fmp4');
  assert.equal(localizeError('MISSING_AUDIO_TRACK', translate), 'popup_error_missing_audio');
  assert.equal(localizeError('TRANSMUXER_UNAVAILABLE', translate), 'popup_error_transmux_failed');
  assert.equal(localizeError('TRANSMUX_EMPTY', translate), 'popup_error_transmux_failed');
  assert.equal(localizeError('BUILD_ABORTED', translate), 'popup_error_build_aborted');
  assert.equal(localizeError('IMAGE_CONVERT_FAILED', translate), 'popup_error_image_convert');
  assert.equal(localizeError('HLS_ERROR', translate), 'popup_error_stream_failed');
  assert.equal(localizeError('DOWNLOAD_FAILED', translate), 'popup_error_generic_download');
  assert.equal(localizeError('OFFSCREEN_UNAVAILABLE', translate), 'popup_error_offscreen_unavailable');
  assert.equal(localizeError('ANIMATED_SOURCE_UNAVAILABLE', translate), 'popup_error_animated_source_unavailable');
  assert.equal(localizeError('MSE_BUFFER_LIMIT', translate), 'popup_error_mse_buffer_limit');
  assert.equal(describeErrorReason('MSE_BUFFER_LIMIT', translate), 'popup_error_mse_buffer_limit');
  const expectedMaxMb = String(Math.round(LIMITS.MAX_HLS_BUFFER_BYTES / UNIT_CONVERSIONS.BYTES_PER_MB));
  assert.equal(localizeError('STREAM_TOO_LARGE', translate), `popup_error_stream_too_large:${expectedMaxMb}`);
  assert.equal(localizeError('HTTP 404', translate), 'popup_error_http_status:404');
});

test('matchesFilter and getEstimatedStreamBytes handle media categories and variant selection', () => {
  assert.equal(matchesFilter({ type: 'stream' }, 'videos'), true);
  assert.equal(matchesFilter({ type: 'video' }, 'videos'), true);
  assert.equal(matchesFilter({ type: 'image' }, 'videos'), false);
  assert.equal(matchesFilter({ type: 'image' }, 'images'), true);
  assert.equal(matchesFilter({ type: 'image', ext: 'svg' }, 'svg'), true);
  assert.equal(matchesFilter({ type: 'image', ext: 'png' }, 'svg'), false);
  assert.equal(matchesSearch({ suggestedFilename: 'icon', ext: 'svg', url: 'data:image/svg+xml,' }, 'is:svg'), true);
  assert.equal(matchesSearch({ suggestedFilename: 'photo', ext: 'jpg', url: 'https://a.com/p.jpg' }, 'is:svg'), false);
  assert.equal(matchesFilter({ type: 'audio' }, 'audio'), true);

  const metaByUrl = new Map([
    [
      'https://example.com/master.m3u8',
      {
        variants: [
          { url: 'https://example.com/1080.m3u8', estimatedBytes: 5000 },
          { url: 'https://example.com/480.m3u8', estimatedBytes: 1200 }
        ]
      }
    ]
  ]);

  const entry = {
    item: { url: 'https://example.com/master.m3u8', estimatedBytes: 100 },
    qualitySelect: {
      value: 'https://example.com/480.m3u8',
      classList: { contains: () => false }
    }
  };
  assert.equal(getEstimatedStreamBytes(entry, metaByUrl), 1200);
});

test('runWithConcurrency bounds simultaneous workers and preserves output order', async () => {
  let active = 0;
  let maxActive = 0;

  const output = await runWithConcurrency([10, 20, 30, 40, 50], 2, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return item * 2;
  });

  assert.equal(maxActive, 2);
  assert.deepEqual(output, [20, 40, 60, 80, 100]);
});

test('matchesSearch and sortMediaItems filter and order media items deterministically', () => {
  const items = [
    { url: 'https://cdn.example.com/a.mp4', suggestedFilename: 'intro.mp4', sizeBytes: 100, width: 640, height: 360, duration: 15 },
    { url: 'https://cdn.example.com/b.m3u8', suggestedFilename: 'keynote.mp4', duration: 0 },
    { url: 'https://cdn.example.com/c.jpg', suggestedFilename: 'banner.jpg', sizeBytes: 500, width: 1920, height: 1080 }
  ];
  const metaByUrl = new Map([
    [
      'https://cdn.example.com/b.m3u8',
      {
        totalDurationSec: 120,
        variants: [{ width: 3840, height: 2160, estimatedBytes: 5000 }]
      }
    ]
  ]);

  assert.equal(matchesSearch(items[0], 'KEYNOTE'), false);
  assert.equal(matchesSearch(items[1], 'KEYNOTE'), true);
  assert.equal(matchesSearch(items[2], 'cdn.example.com/c'), true);
  assert.equal(matchesSearch(items[0], '   '), true);

  // Power search tokens: ext, is, size, resolution
  const richItems = [
    { url: 'https://cdn.example.com/video.mp4', suggestedFilename: 'video.mp4', ext: 'mp4', type: 'video', sizeBytes: 15 * 1024 * 1024, height: 1080, width: 1920 },
    { url: 'https://cdn.example.com/stream.m3u8', suggestedFilename: 'live.m3u8', ext: 'm3u8', isStream: true, type: 'stream', sizeBytes: 0, height: 720, width: 1280 },
    { url: 'https://cdn.example.com/photo.jpg', suggestedFilename: 'photo.jpg', ext: 'jpg', type: 'image', sizeBytes: 250 * 1024, height: 800, width: 600 }
  ];
  assert.equal(matchesSearch(richItems[0], 'ext:mp4 >10m 1080p'), true);
  assert.equal(matchesSearch(richItems[1], 'ext:mp4'), false);
  assert.equal(matchesSearch(richItems[1], 'is:stream 720p'), true);
  assert.equal(matchesSearch(richItems[2], 'is:image <500k'), true);
  assert.equal(matchesSearch(richItems[2], 'is:video'), false);

  assert.deepEqual(sortMediaItems(items, SORT_MODES.DEFAULT, metaByUrl).map((i) => i.suggestedFilename), [
    'intro.mp4',
    'keynote.mp4',
    'banner.jpg'
  ]);
  assert.deepEqual(sortMediaItems(items, SORT_MODES.SIZE_DESC, metaByUrl).map((i) => i.suggestedFilename), [
    'keynote.mp4',
    'banner.jpg',
    'intro.mp4'
  ]);
  assert.deepEqual(sortMediaItems(items, SORT_MODES.RESOLUTION_DESC, metaByUrl).map((i) => i.suggestedFilename), [
    'keynote.mp4',
    'banner.jpg',
    'intro.mp4'
  ]);
  assert.deepEqual(sortMediaItems(items, SORT_MODES.DURATION_DESC, metaByUrl).map((i) => i.suggestedFilename), [
    'keynote.mp4',
    'intro.mp4',
    'banner.jpg'
  ]);
});

test('matchesImageQuickFilters filters images by pixel size and extension while passing non-images through', () => {
  const thumb = { type: 'image', ext: 'png', width: 64, height: 64 };
  const photo = { type: 'image', ext: 'jpeg', width: 1200, height: 800 };
  const svg = { type: 'image', ext: 'svg', width: 48, height: 48 };
  const video = { type: 'video', ext: 'mp4', width: 0, height: 0 };

  assert.equal(matchesImageQuickFilters(thumb, { minImagePx: 300 }), false);
  assert.equal(matchesImageQuickFilters(photo, { minImagePx: 300 }), true);
  assert.equal(matchesImageQuickFilters(photo, { imageExt: 'jpg' }), true);
  assert.equal(matchesImageQuickFilters(thumb, { imageExt: 'jpg' }), false);
  assert.equal(matchesImageQuickFilters(svg, { imageExt: 'svg' }), true);
  assert.equal(matchesImageQuickFilters(video, { minImagePx: 800, imageExt: 'png' }), true);

  assert.equal(matchesImageQuickFilters(photo, { orientation: 'landscape' }), true);
  assert.equal(matchesImageQuickFilters(photo, { orientation: 'portrait' }), false);
  assert.equal(matchesImageQuickFilters(thumb, { orientation: 'square' }), true);
  assert.equal(matchesImageQuickFilters({ type: 'image', ext: 'png', width: 400, height: 900 }, { orientation: 'portrait' }), true);
  assert.equal(matchesImageQuickFilters(video, { orientation: 'landscape' }), true);
});

test('describeErrorReason returns bare localized reasons for every branch', () => {
  const translate = (key, args = []) => (args.length ? `${key}:${args.join(',')}` : key);
  const maxMb = String(Math.round(LIMITS.MAX_HLS_BUFFER_BYTES / UNIT_CONVERSIONS.BYTES_PER_MB));

  assert.equal(describeErrorReason('STREAM_TOO_LARGE', translate), `popup_error_stream_too_large:${maxMb}`);
  assert.equal(describeErrorReason('PROGRESSIVE_AUDIO_UNSUPPORTED', translate), `saver_error_progressive_audio:${maxMb}`);
  assert.equal(describeErrorReason('HTTP 404', translate), 'popup_error_http_status:404');
  assert.equal(describeErrorReason('HTTP_403', translate), 'popup_error_http_status:403');
  assert.equal(describeErrorReason('PICKER_FAILED', translate), 'saver_error_picker_failed');
  assert.equal(describeErrorReason('', translate), 'popup_error_unknown');
  assert.equal(describeErrorReason(undefined, translate), 'popup_error_unknown');
  assert.equal(describeErrorReason('SOMETHING_ODD', translate), 'popup_error_unexpected');
  assert.equal(describeErrorReason('HTTP 4040', translate), 'popup_error_unexpected');
  assert.equal(describeErrorReason('toString', translate), 'popup_error_unexpected');
});

test('localizeError maps the extended error codes and keeps the generic wrapper for unknown codes', () => {
  const translate = (key, args = []) => (args.length ? `${key}:${args.join(',')}` : key);

  assert.equal(localizeError('DRM_PROTECTED', translate), 'popup_error_encrypted_stream');
  assert.equal(localizeError('HLS_EMPTY', translate), 'popup_error_empty_playlist');
  assert.equal(localizeError('STREAM_ERROR', translate), 'popup_error_stream_failed');
  assert.equal(localizeError('PICKER_FAILED', translate), 'saver_error_picker_failed');
  assert.equal(localizeError('ANIMATED_CONVERT_FAILED', translate), 'popup_error_animated_convert_failed');
  assert.equal(localizeError('INVALID_WEBM_INIT', translate), 'popup_error_invalid_fmp4');
  assert.equal(localizeError('INVALID_WEBM_TRACKS', translate), 'popup_error_invalid_fmp4');
  assert.equal(localizeError('EMPTY_WEBM_CLUSTERS', translate), 'popup_error_invalid_fmp4');
  assert.equal(localizeError('HTTP 404', translate), 'popup_error_http_status:404');
  assert.match(localizeError('PROGRESSIVE_AUDIO_UNSUPPORTED', translate), /^saver_error_progressive_audio:/);
  assert.equal(localizeError('SOMETHING_ODD', translate), 'popup_error_unexpected');
  assert.equal(localizeError('', translate), 'popup_error_download_failed:popup_error_unknown');
});

test('error codes added by the pipeline lots map to their localized keys', () => {
  const translate = (key, args = []) => (args.length ? `${key}:${args.join(',')}` : key);
  const expected = {
    NO_FRAMES: 'popup_error_no_frames',
    INVALID_WEBP_FRAME: 'popup_error_invalid_frame',
    INVALID_PNG_FRAME: 'popup_error_invalid_frame',
    INVALID_FRAME_BUFFER: 'popup_error_invalid_frame',
    OPUS_ENCODER_UNAVAILABLE: 'popup_error_opus_unavailable',
    OPUS_ENCODE_FAILED: 'popup_error_opus_failed',
    OPUS_EMPTY_FRAMES: 'popup_error_opus_failed',
    UNSUPPORTED_WEBM_AUDIO_CODEC: 'popup_error_webm_audio_codec',
    EMPTY_FMP4_FRAGMENTS: 'popup_error_empty_fmp4',
    INVALID_AUDIO_BUFFER: 'popup_error_invalid_audio',
    BATCH_ALREADY_RUNNING: 'popup_error_batch_running'
  };
  for (const [code, key] of Object.entries(expected)) {
    assert.equal(localizeError(code, translate), key, code);
    assert.equal(describeErrorReason(code, translate), key, code);
  }
});

test('formatBytes uses the UI language decimal separator and the localized unit keys', () => {
  const previousChrome = globalThis.chrome;
  const messages = { popup_unit_mb: (v) => `${v} Mo`, popup_unit_gb: (v) => `${v} Go` };
  globalThis.chrome = {
    i18n: {
      getUILanguage: () => 'fr',
      getMessage: (key, subs) => (messages[key] ? messages[key](subs[0]) : '')
    }
  };
  try {
    assert.equal(formatBytes(1.5 * UNIT_CONVERSIONS.BYTES_PER_MB), '1,5 Mo');
    assert.equal(formatBytes(1234 * UNIT_CONVERSIONS.BYTES_PER_MB), '1,2 Go');
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test('getLeafFileName strips folder segments but leaves plain names untouched', () => {
  assert.equal(getLeafFileName('example.com/2026-12-06/clip.mp4'), 'clip.mp4');
  assert.equal(getLeafFileName('folder\\sub\\clip.mp4'), 'clip.mp4');
  assert.equal(getLeafFileName('clip.mp4'), 'clip.mp4');
  assert.equal(getLeafFileName(''), '');
  assert.equal(getLeafFileName(undefined), '');
  assert.equal(getLeafFileName('folder/'), 'folder/');
});

const ANIMATED_EXPORT_OPTIONS = Object.freeze({
  presetId: ANIMATED_EXPORT_PRESETS.GIF,
  fitMode: 'contain',
  useCompanion: true,
  referer: 'https://page.example.com/watch',
  saveAs: false,
  tabId: 12,
  requestId: 'anim_1_abc'
});

test('buildAnimatedExportPayload keeps the direct payload shape and adds the MSE capture fields', () => {
  const direct = buildAnimatedExportPayload(
    { url: 'https://cdn.example.com/clip.mp4', type: 'video', mimeType: 'video/mp4', filename: 'clip.mp4' },
    ANIMATED_EXPORT_OPTIONS
  );
  assert.deepEqual(direct, {
    url: 'https://cdn.example.com/clip.mp4',
    mimeType: 'video/mp4',
    isStream: false,
    filename: 'clip.mp4',
    presetId: ANIMATED_EXPORT_PRESETS.GIF,
    fitMode: 'contain',
    useCompanion: true,
    referer: 'https://page.example.com/watch',
    saveAs: false,
    tabId: 12,
    requestId: 'anim_1_abc'
  });

  const stream = buildAnimatedExportPayload({ url: 'https://cdn.example.com/master.m3u8', type: 'stream' }, ANIMATED_EXPORT_OPTIONS);
  assert.equal(stream.isStream, true);
  assert.equal(stream.mimeType, '');
  assert.equal(stream.filename, '');
  assert.equal('isMse' in stream, false);

  const mse = buildAnimatedExportPayload(
    {
      url: 'mse://mse_1',
      type: 'video',
      isMse: true,
      mseId: 'mse_1',
      frameId: 3,
      mimeType: 'video/mp4',
      videoMime: 'video/mp4; codecs="avc1.42E01E"',
      filename: 'capture.mp4'
    },
    ANIMATED_EXPORT_OPTIONS
  );
  assert.deepEqual(mse, {
    url: 'mse://mse_1',
    mimeType: 'video/mp4',
    isStream: false,
    filename: 'capture.mp4',
    presetId: ANIMATED_EXPORT_PRESETS.GIF,
    fitMode: 'contain',
    useCompanion: false,
    referer: 'https://page.example.com/watch',
    saveAs: false,
    tabId: 12,
    requestId: 'anim_1_abc',
    isMse: true,
    mseId: 'mse_1',
    frameId: 3,
    videoMime: 'video/mp4; codecs="avc1.42E01E"',
    mediaType: 'video'
  });

  const topFrame = buildAnimatedExportPayload({ url: 'mse://mse_2', type: 'video', isMse: true, mseId: 'mse_2' }, ANIMATED_EXPORT_OPTIONS);
  assert.equal(topFrame.frameId, undefined);
  assert.equal(topFrame.videoMime, '');
  assert.equal(topFrame.useCompanion, false);
});

test('buildStickerPackItem keeps the direct pack item shape and records the MSE tab and frame', () => {
  const options = { referer: 'https://page.example.com/watch', pageTitle: 'Watch page', tabId: 12 };
  const direct = buildStickerPackItem(
    { url: 'https://cdn.example.com/clip.mp4', type: 'video', ext: 'mp4', mimeType: 'video/mp4', filename: 'clip.mp4', poster: 'https://cdn.example.com/p.jpg' },
    options
  );
  assert.deepEqual(direct, {
    url: 'https://cdn.example.com/clip.mp4',
    filename: 'clip.mp4',
    ext: 'mp4',
    mimeType: 'video/mp4',
    type: 'video',
    isStream: false,
    poster: 'https://cdn.example.com/p.jpg',
    referer: 'https://page.example.com/watch',
    pageTitle: 'Watch page'
  });

  const mse = buildStickerPackItem(
    {
      url: 'mse://mse_1',
      type: 'video',
      ext: 'mp4',
      isMse: true,
      mseId: 'mse_1',
      frameId: 2,
      videoMime: 'video/webm; codecs="vp9"',
      filename: 'capture.webm'
    },
    options
  );
  assert.deepEqual(mse, {
    url: 'mse://mse_1',
    filename: 'capture.webm',
    ext: 'mp4',
    mimeType: '',
    type: 'video',
    isStream: false,
    poster: '',
    referer: 'https://page.example.com/watch',
    pageTitle: 'Watch page',
    isMse: true,
    mseId: 'mse_1',
    frameId: 2,
    videoMime: 'video/webm; codecs="vp9"',
    tabId: 12
  });

  const noTab = buildStickerPackItem({ url: 'mse://mse_2', type: 'video', isMse: true, mseId: 'mse_2' }, { ...options, tabId: null });
  assert.equal(noTab.frameId, 0);
  assert.equal(noTab.tabId, -1);
  assert.equal(noTab.videoMime, '');
});

test('MIXED_PERIOD_INITS maps to its localized reason, bare and wrapped', () => {
  const translate = (key, args = []) => (args.length ? `${key}:${args.join(',')}` : key);
  assert.equal(describeErrorReason('MIXED_PERIOD_INITS', translate), 'popup_error_mixed_period_inits');
  assert.equal(localizeError('MIXED_PERIOD_INITS', translate), 'popup_error_mixed_period_inits');
});

test('host CANCELLED maps to the neutral cancelled status and COMPANION_TIMEOUT to its own message', () => {
  const translate = (key) => key;
  assert.equal(localizeError('CANCELLED', translate), 'popup_status_download_cancelled');
  assert.equal(localizeError('DOWNLOAD_CANCELLED', translate), 'popup_status_download_cancelled');
  assert.equal(localizeError('COMPANION_TIMEOUT', translate), 'popup_error_companion_timeout');
  assert.equal(isCancelledErrorCode('CANCELLED'), true);
  assert.equal(isCancelledErrorCode('DOWNLOAD_CANCELLED'), true);
  assert.equal(isCancelledErrorCode('COMPANION_FAILED'), false);
  assert.equal(isCancelledErrorCode(undefined), false);
});

test('setAriaDisabled toggles aria-disabled without touching the native disabled flag', () => {
  const attrs = new Map();
  const el = {
    disabled: false,
    setAttribute: (k, v) => attrs.set(k, v),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k)
  };
  assert.equal(isAriaDisabled(el), false);
  setAriaDisabled(el, true);
  assert.equal(isAriaDisabled(el), true);
  assert.equal(el.disabled, false);
  setAriaDisabled(el, false);
  assert.equal(isAriaDisabled(el), false);
  assert.doesNotThrow(() => setAriaDisabled(null, true));
  assert.equal(isAriaDisabled(null), false);
});

test('companion host error codes map to actionable keys instead of the generic message', () => {
  const translate = (key) => key;
  assert.equal(localizeError('YTDLP_NOT_FOUND', translate), 'popup_error_ytdlp_not_found');
  assert.equal(localizeError('FFMPEG_NOT_FOUND', translate), 'popup_error_ffmpeg_not_found');
  assert.equal(localizeError('INVALID_PRESET', translate), 'popup_error_invalid_preset');
  assert.equal(describeErrorReason('YTDLP_NOT_FOUND', translate), 'popup_error_ytdlp_not_found');
});

test('browser download error codes map to their own messages', () => {
  const expected = {
    DOWNLOAD_FORBIDDEN: 'popup_error_download_forbidden',
    DOWNLOAD_NETWORK_ERROR: 'popup_error_download_network',
    DOWNLOAD_SERVER_ERROR: 'popup_error_download_server',
    DOWNLOAD_DISK_ERROR: 'popup_error_download_disk',
    DOWNLOAD_FILE_MISSING: 'popup_error_file_missing'
  };
  for (const [code, key] of Object.entries(expected)) {
    assert.equal(localizeError(code, (messageKey) => messageKey), key, code);
  }
});

function createRovingButton(doc, initialClasses = []) {
  const classes = new Set(initialClasses);
  const attrs = new Map();
  const listeners = new Map();
  const button = {
    disabled: false,
    classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c) },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    addEventListener: (type, fn) => listeners.set(type, fn),
    focus: () => {
      doc.activeElement = button;
      listeners.get('focus')();
    },
    press: (key) => {
      let prevented = false;
      listeners.get('keydown')({ key, preventDefault: () => { prevented = true; } });
      return prevented;
    }
  };
  return button;
}

test('a button group is one tab stop, walked with the arrow keys past unavailable buttons', () => {
  const doc = {};
  const buttons = [createRovingButton(doc), createRovingButton(doc, ['hidden']), createRovingButton(doc), createRovingButton(doc)];
  const [first, hiddenOne, third, last] = buttons;
  const group = createRovingGroup(buttons);
  const stops = () => buttons.map((button) => button.getAttribute('tabindex'));

  assert.deepEqual(stops(), ['0', '-1', '-1', '-1']);

  first.focus();
  assert.equal(first.press('ArrowRight'), true);
  assert.equal(doc.activeElement, third);
  assert.deepEqual(stops(), ['-1', '-1', '0', '-1']);

  third.press('End');
  assert.equal(doc.activeElement, last);
  last.press('ArrowRight');
  assert.equal(doc.activeElement, first, 'the walk wraps around');
  first.press('ArrowLeft');
  assert.equal(doc.activeElement, last);
  last.press('Home');
  assert.equal(doc.activeElement, first);
  assert.equal(first.press('Tab'), false);

  first.classList.add('hidden');
  group.sync();
  assert.deepEqual(stops(), ['-1', '-1', '0', '-1'], 'the stop leaves a hidden button');
  assert.equal(hiddenOne.getAttribute('tabindex'), '-1');
  group.sync(last);
  assert.deepEqual(stops(), ['-1', '-1', '-1', '0']);
});

test('popup export payloads take the name of a listed card from suggestedFilename', () => {
  const cases = [
    ['clip.mp4', 'clip'],
    ['example.com/clip.mp4', 'example.com/clip'],
    ['Mr._Bean.v2.webm', 'Mr._Bean.v2'],
    ['photo.bin', 'photo']
  ];
  const item = { url: 'https://cdn.example.com/clip.mp4', type: 'video' };
  for (const [suggestedFilename, stem] of cases) {
    const payload = buildAnimatedExportPayload({ ...item, suggestedFilename }, ANIMATED_EXPORT_OPTIONS);
    assert.equal(payload.filename, stem, suggestedFilename);
    const packItem = buildStickerPackItem({ ...item, suggestedFilename }, { referer: '', pageTitle: '', tabId: 1 });
    assert.equal(packItem.filename, suggestedFilename);
  }
});

test('matchesSearch reads the file name without the folder of its template', () => {
  const item = { suggestedFilename: 'Alpine_winter/beach.jpg', url: 'https://cdn.example.com/1.jpg', ext: 'jpg' };
  assert.equal(matchesSearch(item, 'alpine'), false);
  assert.equal(matchesSearch(item, 'beach'), true);
});
