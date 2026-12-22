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
import { readFile } from 'node:fs/promises';
import {
  AUDIO_EXPORT_FORMATS,
  DEFAULT_SETTINGS,
  DOWNLOAD_FOLDER_ERRORS,
  DOWNLOAD_FOLDER_SETTING_KEYS,
  FILENAME_TEMPLATES,
  QUALITY_PREFERENCES,
  STORAGE_KEYS
} from '../src/config/constants.js';
import {
  applyFilenameTemplate,
  isFolderFilenameTemplate,
  isWindowsReservedName,
  loadSettings,
  loadSettingsStrict,
  normalizeDownloadFolder,
  normalizeSettings,
  saveSettings,
  validateDownloadFolder
} from '../src/shared/settings.js';

test('normalizeSettings validates enums and clamps numeric thresholds safely', () => {
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS);

  const normalized = normalizeSettings({
    defaultQuality: 'ultra_fake',
    filenameTemplate: FILENAME_TEMPLATES.HOST_STEM,
    minImageDimensionPx: -20,
    hlsFetchConcurrency: 99,
    largeStreamWarningMb: 99999,
    jpgQualityPercent: 12,
    audioExportFormat: AUDIO_EXPORT_FORMATS.WAV,
    enableXOverlay: false
  });

  assert.equal(normalized.defaultQuality, QUALITY_PREFERENCES.BEST);
  assert.equal(normalized.filenameTemplate, FILENAME_TEMPLATES.HOST_STEM);
  assert.equal(normalized.minImageDimensionPx, 0);
  assert.equal(normalized.hlsFetchConcurrency, 8);
  assert.equal(normalized.largeStreamWarningMb, 512);
  assert.equal(normalized.jpgQualityPercent, 50);
  assert.equal(normalized.audioExportFormat, AUDIO_EXPORT_FORMATS.WAV);
  assert.equal(normalized.enableXOverlay, false);

  const overQuality = normalizeSettings({
    jpgQualityPercent: 180,
    audioExportFormat: 'opus',
    maxImageResizePx: 1920,
    tabCaptureBitrateMbps: 99
  });
  assert.equal(overQuality.jpgQualityPercent, 100);
  assert.equal(overQuality.audioExportFormat, AUDIO_EXPORT_FORMATS.OPUS);
  assert.equal(overQuality.maxImageResizePx, 1920);
  assert.equal(overQuality.tabCaptureBitrateMbps, 16);

  const invalidLot7 = normalizeSettings({
    audioExportFormat: 'flac',
    maxImageResizePx: 9999,
    tabCaptureBitrateMbps: 0
  });
  assert.equal(invalidLot7.audioExportFormat, AUDIO_EXPORT_FORMATS.M4A);
  assert.equal(invalidLot7.maxImageResizePx, 3840);
  assert.equal(invalidLot7.tabCaptureBitrateMbps, 1);
});

test('applyFilenameTemplate formats default, host_stem, and date_stem consistently', () => {
  const now = new Date(2026, 10, 14);
  assert.equal(
    applyFilenameTemplate(FILENAME_TEMPLATES.DEFAULT, { stem: 'clip', pageUrl: 'https://www.x.com/user/status/1', now }),
    'clip'
  );
  assert.equal(
    applyFilenameTemplate(FILENAME_TEMPLATES.HOST_STEM, { stem: 'clip', pageUrl: 'https://www.x.com/user/status/1', now }),
    'x.com_clip'
  );
  assert.equal(
    applyFilenameTemplate(FILENAME_TEMPLATES.DATE_STEM, { stem: 'clip', pageUrl: 'https://x.com/user/status/1', now }),
    '2026-11-14_clip'
  );
  assert.equal(
    applyFilenameTemplate(FILENAME_TEMPLATES.HOST_FOLDER, { stem: 'clip', pageUrl: 'https://www.x.com/user/status/1', now }),
    'x.com/clip'
  );
  assert.equal(
    applyFilenameTemplate(FILENAME_TEMPLATES.DATE_FOLDER, { stem: 'clip', pageUrl: 'https://x.com/user/status/1', now }),
    '2026-11-14/clip'
  );
  assert.equal(isFolderFilenameTemplate(FILENAME_TEMPLATES.HOST_FOLDER), true);
  assert.equal(isFolderFilenameTemplate(FILENAME_TEMPLATES.DATE_FOLDER), true);
  assert.equal(isFolderFilenameTemplate(FILENAME_TEMPLATES.HOST_STEM), false);
});

test('applyFilenameTemplate keeps path separators of the title out of the filename', () => {
  const now = new Date(2026, 10, 14);
  const context = { stem: 'AC/DC - Live/2024', pageUrl: 'https://www.x.com/user/status/1', now };
  const hostFolder = applyFilenameTemplate(FILENAME_TEMPLATES.HOST_FOLDER, context);
  assert.equal(hostFolder, 'x.com/AC_DC - Live_2024');
  assert.equal(hostFolder.split('/').length, 2);
  const dateFolder = applyFilenameTemplate(FILENAME_TEMPLATES.DATE_FOLDER, context);
  assert.equal(dateFolder.split('/').length, 2);
  assert.equal(applyFilenameTemplate(FILENAME_TEMPLATES.DEFAULT, { stem: 'a\\b/c' }), 'a_b_c');
  assert.equal(applyFilenameTemplate(FILENAME_TEMPLATES.HOST_STEM, { stem: 'a/b', pageUrl: 'https://x.com/' }), 'x.com_a_b');
});

test('loadSettings and saveSettings interact cleanly with chrome.storage.sync', async () => {
  const prevChrome = globalThis.chrome;
  const syncStore = {};

  globalThis.chrome = {
    storage: {
      sync: {
        async get(key) {
          return { [key]: syncStore[key] };
        },
        async set(obj) {
          Object.assign(syncStore, obj);
        }
      }
    }
  };

  try {
    const initial = await loadSettings();
    assert.deepEqual(initial, DEFAULT_SETTINGS);

    const saved = await saveSettings({
      defaultQuality: QUALITY_PREFERENCES.LOWEST,
      filenameTemplate: FILENAME_TEMPLATES.DATE_STEM,
      minImageDimensionPx: 120,
      hlsFetchConcurrency: 2,
      largeStreamWarningMb: 100,
      enableXOverlay: false,
      enableSocialOverlay: false,
      enableGenericVideoOverlay: false,
      enableMseCapture: false,
      enableCompanionCookies: true
    });
    assert.equal(saved.defaultQuality, QUALITY_PREFERENCES.LOWEST);
    assert.equal(saved.enableSocialOverlay, false);
    assert.equal(saved.enableGenericVideoOverlay, false);
    assert.equal(saved.enableMseCapture, false);
    assert.equal(saved.enableCompanionCookies, true);
    assert.equal(syncStore[STORAGE_KEYS.USER_SETTINGS].hlsFetchConcurrency, 2);

    const reloaded = await loadSettings();
    assert.deepEqual(reloaded, saved);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('validateDownloadFolder accepts and normalizes valid subfolders', () => {
  const ok = (raw, value) => assert.deepEqual(validateDownloadFolder(raw), { value, error: null }, JSON.stringify(raw));
  ok('', '');
  ok('   ', '');
  ok('Videos/', 'Videos');
  ok('Media\\Videos', 'Media/Videos');
  ok('a//b', 'a/b');
  ok(' a / b ', 'a/b');
  ok('Vid\u00e9os/\u00c9t\u00e9', 'Vid\u00e9os/\u00c9t\u00e9');
  ok('Vide\u0301os', 'Vid\u00e9os');
  ok(42, '');
  ok(null, '');
  ok(undefined, '');
});

test('validateDownloadFolder reports the first violated rule', () => {
  const err = (raw, error) => assert.deepEqual(validateDownloadFolder(raw), { value: '', error }, JSON.stringify(raw));
  err('C:\\Videos', DOWNLOAD_FOLDER_ERRORS.ABSOLUTE);
  err('/abs', DOWNLOAD_FOLDER_ERRORS.ABSOLUTE);
  err('\\\\srv\\x', DOWNLOAD_FOLDER_ERRORS.ABSOLUTE);
  err('~/x', DOWNLOAD_FOLDER_ERRORS.ABSOLUTE);
  err('..', DOWNLOAD_FOLDER_ERRORS.TRAVERSAL);
  err('a/../b', DOWNLOAD_FOLDER_ERRORS.TRAVERSAL);
  err('a/./b', DOWNLOAD_FOLDER_ERRORS.TRAVERSAL);
  err('.hidden', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('name.', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a:b', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a?b', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a\u0007b', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a\u202Eb', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a\u200Bb', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a~b', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a\u00ADb', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('a\u2060b', DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS);
  err('clock$', DOWNLOAD_FOLDER_ERRORS.RESERVED_NAME);
  assert.equal(validateDownloadFolder('Vidéos/Été').error, null);
  err('CON', DOWNLOAD_FOLDER_ERRORS.RESERVED_NAME);
  err('con.txt', DOWNLOAD_FOLDER_ERRORS.RESERVED_NAME);
  err('LPT1', DOWNLOAD_FOLDER_ERRORS.RESERVED_NAME);
  err('ok/aux', DOWNLOAD_FOLDER_ERRORS.RESERVED_NAME);
  err('a/b/c/d', DOWNLOAD_FOLDER_ERRORS.TOO_DEEP);
  err('x'.repeat(65), DOWNLOAD_FOLDER_ERRORS.TOO_LONG);
  assert.equal(validateDownloadFolder('x'.repeat(64)).error, null);
  assert.equal(validateDownloadFolder('a/b/c').value, 'a/b/c');
});

test('normalizeDownloadFolder and normalizeSettings fall back to empty folders', () => {
  assert.equal(normalizeDownloadFolder('Media\\Videos/'), 'Media/Videos');
  assert.equal(normalizeDownloadFolder('../x'), '');
  assert.equal(normalizeDownloadFolder({}), '');

  const defaults = normalizeSettings(undefined);
  for (const key of Object.values(DOWNLOAD_FOLDER_SETTING_KEYS)) {
    assert.equal(defaults[key], '', key);
  }

  const mixed = normalizeSettings({
    downloadFolderVideo: 'Videos/',
    downloadFolderImage: '../escape',
    downloadFolderAudio: 123,
    downloadFolderAnimated: 'C:\\Gifs'
  });
  assert.equal(mixed.downloadFolderVideo, 'Videos');
  assert.equal(mixed.downloadFolderImage, '');
  assert.equal(mixed.downloadFolderAudio, '');
  assert.equal(mixed.downloadFolderAnimated, '');
  assert.equal(mixed.downloadFolderSubtitle, '');
});

test('isWindowsReservedName matches device names with or without extension, case-insensitively', () => {
  for (const name of ['CON', 'nul', 'Com1', 'LPT9', 'aux.txt', 'PRN.tar.gz', 'CLOCK$']) {
    assert.equal(isWindowsReservedName(name), true, name);
  }
  for (const name of ['Console', 'clock', 'com10', 'my.con', 'lpt', '', null]) {
    assert.equal(isWindowsReservedName(name), false, String(name));
  }
});

test('loadSettingsStrict rethrows a storage failure while loadSettings falls back to defaults', async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: { sync: { async get() { throw new Error('STORAGE_ERROR'); } } }
  };
  try {
    assert.deepEqual(await loadSettings(), DEFAULT_SETTINGS);
    await assert.rejects(() => loadSettingsStrict(), /STORAGE_ERROR/);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('loadSettingsStrict normalizes stored settings and falls back to defaults without storage', async () => {
  const prevChrome = globalThis.chrome;
  try {
    globalThis.chrome = undefined;
    assert.deepEqual(await loadSettingsStrict(), DEFAULT_SETTINGS);
    globalThis.chrome = {
      storage: { sync: { async get(key) { return { [key]: { hlsFetchConcurrency: 2 } }; } } }
    };
    const loaded = await loadSettingsStrict();
    assert.equal(loaded.hlsFetchConcurrency, 2);
    assert.equal(loaded.defaultQuality, DEFAULT_SETTINGS.defaultQuality);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('applyFilenameTemplate puts the file in the page folder, else in the site folder, else nowhere', () => {
  const template = FILENAME_TEMPLATES.TITLE_FOLDER;
  const context = { stem: 'a/b', pageUrl: 'https://www.x.com/user' };
  assert.equal(applyFilenameTemplate(template, { ...context, pageFolder: 'Holiday' }), 'Holiday/a_b');
  assert.equal(applyFilenameTemplate(template, { ...context, pageFolder: '' }), 'x.com/a_b');
  assert.equal(applyFilenameTemplate(template, { stem: 'clip' }), 'clip');
  assert.equal(isFolderFilenameTemplate(template), true);
  assert.equal(normalizeSettings({ filenameTemplate: template }).filenameTemplate, template);
  assert.equal(normalizeSettings({ filenameTemplate: 'page_folder' }).filenameTemplate, FILENAME_TEMPLATES.DEFAULT);
});

test('options page offers every filename template', async () => {
  const html = await readFile(new URL('../src/options/options.html', import.meta.url), 'utf8');
  for (const template of Object.values(FILENAME_TEMPLATES)) {
    assert.ok(html.includes(`<option value="${template}"`), template);
  }
});
