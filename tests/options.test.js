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
import { readFileSync } from 'node:fs';
import {
  DEFAULT_SETTINGS,
  DOWNLOAD_FOLDER_SETTING_KEYS,
  LIMITS,
  PROJECT_REPOSITORY_URL
} from '../src/config/constants.js';
import { createOptionsController } from '../src/options/options.js';

const FOLDER_KEYS = Object.values(DOWNLOAD_FOLDER_SETTING_KEYS);

// A Chromium extension id: 32 letters in a-p.
const CHROME_ID = 'abcdefghijklmnopabcdefghijklmnop';
const FIREFOX_ID = 'media-harvest@example.test';

function createFakeElement(initial = {}) {
  const classes = new Set(initial.classes || []);
  const listeners = new Map();
  const attributes = new Map();
  return {
    attributes,
    focused: false,
    setAttribute: (name, value) => attributes.set(name, String(value)),
    removeAttribute: (name) => attributes.delete(name),
    getAttribute: (name) => (attributes.has(name) ? attributes.get(name) : null),
    focus() { this.focused = true; },
    value: initial.value || '',
    checked: Boolean(initial.checked),
    disabled: false,
    textContent: '',
    min: '',
    max: '',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c)
    },
    addEventListener: (event, fn) => listeners.set(event, fn),
    dispatchEvent: async (ev) => {
      const fn = listeners.get(ev.type);
      if (fn) {
        await fn(ev);
      }
    },
    listeners,
    querySelector: () => null
  };
}

function createFakeDocument() {
  const elements = new Map([
    ['optionsForm', createFakeElement()],
    ['statusBanner', createFakeElement({ classes: ['hidden'] })],
    ['defaultQuality', createFakeElement({ value: 'best' })],
    ['filenameTemplate', createFakeElement({ value: 'default' })],
    ['minImageDimensionPx', createFakeElement({ value: '80' })],
    ['hlsFetchConcurrency', createFakeElement({ value: '4' })],
    ['largeStreamWarningMb', createFakeElement({ value: '250' })],
    ['jpgQualityPercent', createFakeElement({ value: '90' })],
    ['maxImageResizePx', createFakeElement({ value: '0' })],
    ['audioExportFormat', createFakeElement({ value: 'm4a' })],
    ['tabCaptureBitrateMbps', createFakeElement({ value: '5' })],
    ['enableXOverlay', createFakeElement({ checked: true })],
    ['enableSocialOverlay', createFakeElement({ checked: true })],
    ['enableGenericVideoOverlay', createFakeElement({ checked: true })],
    ['enableMseCapture', createFakeElement({ checked: true })],
    ['enableCompanionCookies', createFakeElement({ checked: false })],
    ['promptSaveAs', createFakeElement({ checked: false })],
    ...FOLDER_KEYS.flatMap((key) => [
      [key, createFakeElement()],
      [`${key}Error`, createFakeElement({ classes: ['hidden'] })]
    ]),
    ['checkCompanionBtn', createFakeElement()],
    ['companionStatus', createFakeElement()],
    ['companionUpdate', createFakeElement({ classes: ['hidden'] })],
    ['companionUpdateMsg', createFakeElement()],
    ['companionUpdateWindows', createFakeElement()],
    ['companionUpdateUnix', createFakeElement()],
    ['resetBtn', createFakeElement()],
    ['saveBtn', createFakeElement({ disabled: false })],
    ['resetConfirmBar', createFakeElement({ classes: ['hidden'] })],
    ['resetConfirmBtn', createFakeElement()],
    ['resetCancelBtn', createFakeElement()],
    ['companionCmd', createFakeElement({ text: '' })],
    ['companionInstallHint', createFakeElement()],
    ['companionRepoLink', createFakeElement()],
    ['copyCompanionCmdBtn', createFakeElement()],
    ['openShortcutsBtn', createFakeElement()]
  ]);
  const docListeners = new Map();
  return {
    documentElement: { lang: '' },
    getElementById: (id) => elements.get(id),
    addEventListener: (event, fn) => docListeners.set(event, fn),
    dispatchEvent: async (ev) => {
      const fn = docListeners.get(ev.type);
      if (fn) {
        await fn(ev);
      }
    }
  };
}

test('options controller syncs LIMITS bounds, confirms resets, keeps errors visible, and saves settings', async () => {
  const doc = createFakeDocument();
  let stored = { ...DEFAULT_SETTINGS, largeStreamWarningMb: 400 };
  let failSave = false;
  let copiedText = '';
  let openedTabUrl = '';

  const controller = createOptionsController({
    documentRef: doc,
    loadSettingsFn: async () => stored,
    saveSettingsFn: async (next) => {
      if (failSave) {
        throw new Error('STORAGE_ERROR');
      }
      stored = next;
      return next;
    },
    translateFn: (key) => key,
    getUiLanguageFn: () => 'fr',
    applyTranslationsFn: () => {},
    chromeRuntimeId: CHROME_ID,
    writeClipboardFn: async (text) => { copiedText = text; },
    chromeTabsApi: { create: ({ url }) => { openedTabUrl = url; } },
    sendMessageFn: async () => ({ ok: true, available: true, ytDlpVersion: '2026.01.01' })
  });

  await controller.init();
  assert.equal(doc.documentElement.lang, 'fr');
  assert.equal(controller.els.companionStatus.textContent, 'options_companion_connected');
  assert.equal(controller.els.companionStatus.classList.contains('is-connected'), true);
  assert.equal(controller.els.largeStreamWarningMb.max, String(LIMITS.LARGE_STREAM_WARNING_MAX_MB));
  assert.equal(controller.els.largeStreamWarningMb.value, '400');

  controller.els.hlsFetchConcurrency.value = '99';
  controller.els.largeStreamWarningMb.value = '2048';
  controller.els.jpgQualityPercent.value = '10';
  controller.els.maxImageResizePx.value = '1920';
  controller.els.audioExportFormat.value = 'opus';
  controller.els.tabCaptureBitrateMbps.value = '40';
  await controller.handleSubmit({ preventDefault: () => {} });
  assert.equal(stored.hlsFetchConcurrency, LIMITS.MAX_HLS_CONCURRENCY);
  assert.equal(stored.largeStreamWarningMb, LIMITS.LARGE_STREAM_WARNING_MAX_MB);
  assert.equal(stored.jpgQualityPercent, LIMITS.JPG_QUALITY_MIN_PERCENT);
  assert.equal(stored.maxImageResizePx, 1920);
  assert.equal(stored.audioExportFormat, 'opus');
  assert.equal(stored.tabCaptureBitrateMbps, LIMITS.TAB_CAPTURE_BITRATE_MAX_MBPS);
  assert.equal(controller.els.statusBanner.textContent, 'options_status_saved');
  assert.equal(controller.els.statusBanner.classList.contains('status-error'), false);

  // Reset requires inline confirmation before overwriting saved settings
  await controller.els.resetBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.resetConfirmBar.classList.contains('hidden'), false);
  assert.equal(stored.hlsFetchConcurrency, LIMITS.MAX_HLS_CONCURRENCY);

  await controller.els.resetCancelBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.resetConfirmBar.classList.contains('hidden'), true);
  assert.equal(stored.hlsFetchConcurrency, LIMITS.MAX_HLS_CONCURRENCY);

  await controller.els.resetBtn.dispatchEvent({ type: 'click' });
  await controller.els.resetConfirmBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(stored, DEFAULT_SETTINGS);
  assert.equal(controller.els.resetConfirmBar.classList.contains('hidden'), true);
  assert.equal(controller.els.statusBanner.textContent, 'options_status_reset');

  failSave = true;
  await controller.handleSubmit({ preventDefault: () => {} });
  assert.equal(controller.els.statusBanner.textContent, 'options_error_save_failed');
  assert.equal(controller.els.statusBanner.classList.contains('status-error'), true);

  // Companion snippet interpolation and copy
  assert.ok(controller.els.companionCmd.textContent.includes(CHROME_ID));
  copiedText = '';
  controller.writeClipboardFn = async (text) => { copiedText = text; };
  await controller.handleCopyCompanionCmd();
  assert.equal(copiedText, controller.els.companionCmd.textContent);
  assert.equal(controller.els.copyCompanionCmdBtn.classList.contains('is-copied'), true);

  // Escape key dismisses reset confirmation prompt
  await controller.els.resetBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.resetConfirmBar.classList.contains('hidden'), false);
  await doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(controller.els.resetConfirmBar.classList.contains('hidden'), true);

  // Shortcut button opens extensions shortcuts settings
  await controller.els.openShortcutsBtn.dispatchEvent({ type: 'click' });
  assert.equal(openedTabUrl, 'chrome://extensions/shortcuts');
});

function createController(doc, overrides = {}) {
  const state = { stored: { ...DEFAULT_SETTINGS }, saveCalls: 0 };
  const controller = createOptionsController({
    documentRef: doc,
    loadSettingsFn: async () => state.stored,
    saveSettingsFn: async (next) => {
      state.saveCalls += 1;
      state.stored = next;
      return next;
    },
    translateFn: (key) => key,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    chromeRuntimeId: CHROME_ID,
    sendMessageFn: async () => ({ ok: true, available: false }),
    ...overrides
  });
  return { controller, state };
}

test('options controller renders and reads the per-type download folders', async () => {
  const doc = createFakeDocument();
  const { controller, state } = createController(doc);
  state.stored = { ...DEFAULT_SETTINGS, downloadFolderVideo: 'Media/Videos', downloadFolderImage: 'Pics' };
  await controller.init();

  for (const key of FOLDER_KEYS) {
    assert.equal(controller.els[key].maxLength, undefined);
  }
  assert.equal(controller.els.downloadFolderVideo.value, 'Media/Videos');
  assert.equal(controller.els.downloadFolderImage.value, 'Pics');
  assert.equal(controller.els.downloadFolderAudio.value, '');

  const read = controller.readFormValues();
  assert.equal(read.downloadFolderVideo, 'Media/Videos');
  assert.equal(read.downloadFolderImage, 'Pics');
  assert.equal(read.downloadFolderSubtitle, '');
  assert.equal(controller.checkDirtyState(), false);
});

test('options controller flags invalid download folders and blocks saving', async () => {
  const doc = createFakeDocument();
  const { controller, state } = createController(doc);
  await controller.init();

  const codeCases = [
    ['/Users/me', 'options_download_folder_error_absolute'],
    ['a/../b', 'options_download_folder_error_traversal'],
    ['bad|name', 'options_download_folder_error_invalid_chars'],
    ['CON', 'options_download_folder_error_reserved'],
    ['a/b/c/d', 'options_download_folder_error_too_long']
  ];
  for (const [value, expectedKey] of codeCases) {
    controller.els.downloadFolderAudio.value = value;
    await controller.els.form.dispatchEvent({ type: 'input', target: controller.els.downloadFolderAudio });
    assert.equal(controller.els.downloadFolderAudio.getAttribute('aria-invalid'), 'true', value);
    assert.equal(controller.els.downloadFolderAudioError.textContent, expectedKey, value);
    assert.equal(controller.els.downloadFolderAudioError.classList.contains('hidden'), false);
  }

  const savesBefore = state.saveCalls;
  await controller.handleSubmit({ preventDefault: () => {} });
  assert.equal(state.saveCalls, savesBefore);
  assert.equal(controller.els.statusBanner.textContent, 'options_error_invalid_fields');
  assert.equal(controller.els.statusBanner.classList.contains('status-error'), true);
  assert.equal(controller.els.downloadFolderAudio.focused, true);
  assert.equal(controller.els.downloadFolderVideo.focused, false);

  controller.els.downloadFolderAudio.value = 'Music';
  await controller.els.form.dispatchEvent({ type: 'input', target: controller.els.downloadFolderAudio });
  assert.equal(controller.els.downloadFolderAudio.getAttribute('aria-invalid'), null);
  assert.equal(controller.els.downloadFolderAudioError.textContent, '');
  assert.equal(controller.els.downloadFolderAudioError.classList.contains('hidden'), true);
});

test('options controller saves a valid nested folder and reset clears the folders', async () => {
  const doc = createFakeDocument();
  const { controller, state } = createController(doc);
  await controller.init();

  controller.els.downloadFolderVideo.value = 'Media/Videos';
  await controller.handleSubmit({ preventDefault: () => {} });
  assert.equal(state.stored.downloadFolderVideo, 'Media/Videos');
  assert.equal(controller.els.statusBanner.textContent, 'options_status_saved');

  await controller.handleReset();
  for (const key of FOLDER_KEYS) {
    assert.equal(state.stored[key], '');
    assert.equal(controller.els[key].value, '');
  }
});

function createCompanionNoticeController(status) {
  const doc = createFakeDocument();
  const calls = [];
  const { controller } = createController(doc, {
    translateFn: (key, args) => {
      calls.push({ key, args });
      return args ? `${key}|${args.join('|')}` : key;
    },
    sendMessageFn: async () => status
  });
  return { controller, doc, calls };
}

test('options companion check shows installed and required versions with update steps for an outdated host', async () => {
  const { controller, calls } = createCompanionNoticeController({
    ok: true,
    available: true,
    ytDlpVersion: '2026.01.01',
    hostVersion: '1.1.0',
    minHostVersion: '1.2.0',
    recommendedHostVersion: '1.3.0',
    outdated: true,
    updateRecommended: false
  });
  await controller.init();
  const { els } = controller;
  assert.equal(els.companionUpdate.classList.contains('hidden'), false);
  assert.equal(els.companionUpdateMsg.textContent, 'options_companion_outdated|1.1.0|1.2.0');
  assert.equal(els.companionUpdateMsg.classList.contains('is-blocking'), true);
  assert.equal(els.companionUpdateWindows.textContent, 'options_companion_update_steps_windows');
  assert.equal(els.companionUpdateUnix.textContent, `options_companion_update_steps_unix|${CHROME_ID}`);
  assert.ok(calls.some((call) => call.key === 'options_companion_connected'));
});

test('options companion check shows an unknown installed version when the host reports none', async () => {
  const { controller } = createCompanionNoticeController({
    ok: true,
    available: true,
    hostVersion: '',
    minHostVersion: '1.2.0',
    recommendedHostVersion: '1.3.0',
    outdated: true,
    updateRecommended: false
  });
  await controller.init();
  assert.equal(
    controller.els.companionUpdateMsg.textContent,
    'options_companion_outdated|options_companion_version_unknown|1.2.0'
  );
});

test('options companion check shows a non-blocking warning for a compatible host below the recommended version', async () => {
  const { controller } = createCompanionNoticeController({
    ok: true,
    available: true,
    hostVersion: '1.2.0',
    minHostVersion: '1.2.0',
    recommendedHostVersion: '1.3.0',
    outdated: false,
    updateRecommended: true
  });
  await controller.init();
  const { els } = controller;
  assert.equal(els.companionUpdate.classList.contains('hidden'), false);
  assert.equal(els.companionUpdateMsg.textContent, 'options_companion_update_recommended|1.2.0|1.3.0');
  assert.equal(els.companionUpdateMsg.classList.contains('is-blocking'), false);
});

test('options companion check keeps the warning hidden for a current host, a legacy payload, and an absent host', async () => {
  const payloads = [
    { ok: true, available: true, hostVersion: '1.3.0', outdated: false, updateRecommended: false },
    { ok: true, available: true },
    { ok: true, available: false, hostVersion: '', outdated: false, updateRecommended: false }
  ];
  for (const payload of payloads) {
    const { controller } = createCompanionNoticeController(payload);
    await controller.init();
    assert.equal(controller.els.companionUpdate.classList.contains('hidden'), true);
  }
});

test('options companion check shows the update warning even when yt-dlp is missing, and clears it on recheck', async () => {
  let status = {
    ok: true,
    available: false,
    hostVersion: '1.1.0',
    minHostVersion: '1.2.0',
    recommendedHostVersion: '1.3.0',
    outdated: true,
    updateRecommended: false,
    error: 'YTDLP_NOT_FOUND'
  };
  const doc = createFakeDocument();
  const { controller } = createController(doc, { sendMessageFn: async () => status });
  await controller.init();
  assert.equal(controller.els.companionStatus.textContent, 'popup_error_ytdlp_not_found');
  assert.equal(controller.els.companionUpdate.classList.contains('hidden'), false);

  status = { ok: true, available: true, hostVersion: '1.3.0', outdated: false, updateRecommended: false };
  await controller.checkCompanion();
  assert.equal(controller.els.companionUpdate.classList.contains('hidden'), true);
});

test('options companion status keeps the not-connected text for an absent host', async () => {
  const { controller } = createController(createFakeDocument(), {
    sendMessageFn: async () => ({ ok: true, available: false, error: 'COMPANION_UNAVAILABLE' })
  });
  await controller.init();
  assert.equal(controller.els.companionStatus.textContent, 'options_companion_not_connected');
  assert.equal(controller.els.companionStatus.classList.contains('is-connected'), false);
});

test('options shows the load error (not the save error) when loading settings fails', async () => {
  const doc = createFakeDocument();
  const { controller } = createController(doc, {
    loadSettingsFn: async () => { throw new Error('STORAGE_ERROR'); }
  });
  await controller.init();
  assert.equal(controller.els.statusBanner.textContent, 'options_error_load_failed');
  assert.equal(controller.els.statusBanner.classList.contains('status-error'), true);
});

test('options copy feedback appears only when the clipboard write succeeded', async () => {
  const doc = createFakeDocument();
  const { controller } = createController(doc, {
    writeClipboardFn: async () => { throw new Error('denied'); }
  });
  await controller.init();
  controller.els.companionCmd.textContent = 'cmd';
  await controller.handleCopyCompanionCmd();
  assert.equal(controller.els.copyCompanionCmdBtn.classList.contains('is-copied'), false);
  assert.equal(controller.els.statusBanner.textContent, 'popup_error_clipboard');
  assert.equal(controller.els.statusBanner.classList.contains('status-error'), true);
});

test('options shortcuts action uses the native API when present and hides itself when nothing can open it', async () => {
  // Native API (Firefox): used instead of the chrome:// page.
  let nativeCalls = 0;
  let tabCreates = 0;
  const native = createController(createFakeDocument(), {
    chromeCommandsApi: { openShortcutSettings: async () => { nativeCalls += 1; } },
    chromeTabsApi: { create: () => { tabCreates += 1; } }
  });
  await native.controller.init();
  await native.controller.els.openShortcutsBtn.dispatchEvent({ type: 'click' });
  assert.equal(nativeCalls, 1);
  assert.equal(tabCreates, 0);

  // No way to open settings: the action is hidden, not left dead.
  const none = createController(createFakeDocument(), { chromeCommandsApi: {}, chromeTabsApi: {} });
  await none.controller.init();
  assert.equal(none.controller.els.openShortcutsBtn.classList.contains('hidden'), true);

  // chrome:// page refused: caught, and the action is hidden.
  const refused = createController(createFakeDocument(), {
    chromeCommandsApi: {},
    chromeTabsApi: { create: async () => { throw new Error('Cannot open'); } }
  });
  await refused.controller.init();
  assert.equal(refused.controller.els.openShortcutsBtn.classList.contains('hidden'), false);
  await refused.controller.els.openShortcutsBtn.dispatchEvent({ type: 'click' });
  assert.equal(refused.controller.els.openShortcutsBtn.classList.contains('hidden'), true);
});

test('options companion command passes the extension id on Chromium and none on Firefox', async () => {
  const chromium = createController(createFakeDocument(), { chromeRuntimeId: CHROME_ID });
  await chromium.controller.init();
  assert.equal(
    chromium.controller.els.companionCmd.textContent,
    `powershell -ExecutionPolicy Bypass -File .\\companion\\install_companion.ps1 -ExtensionId ${CHROME_ID}`
  );

  const firefox = createController(createFakeDocument(), { chromeRuntimeId: FIREFOX_ID });
  await firefox.controller.init();
  assert.equal(firefox.controller.els.companionCmd.textContent, 'powershell -ExecutionPolicy Bypass -File .\\companion\\install_companion.ps1');
});

test('options companion install command and hint fit the operating system', async () => {
  const unixCases = [
    ['linux', CHROME_ID, `bash ./companion/install_companion.sh ${CHROME_ID}`],
    ['mac', CHROME_ID, `bash ./companion/install_companion.sh ${CHROME_ID}`],
    ['openbsd', FIREFOX_ID, 'bash ./companion/install_companion.sh']
  ];
  for (const [os, chromeRuntimeId, command] of unixCases) {
    let copied = '';
    const { controller } = createController(createFakeDocument(), {
      chromeRuntimeId,
      getPlatformInfoFn: async () => ({ os }),
      writeClipboardFn: async (text) => { copied = text; }
    });
    await controller.init();
    assert.equal(controller.els.companionCmd.textContent, command, os);
    assert.equal(controller.els.companionInstallHint.textContent, 'options_companion_install_hint_unix', os);
    await controller.handleCopyCompanionCmd();
    assert.equal(copied, command, os);
  }
});

test('options companion install command stays PowerShell on Windows and on an unknown platform', async () => {
  const lookups = [
    async () => ({ os: 'win' }),
    async () => ({ os: 'cros' }),
    async () => { throw new Error('UNAVAILABLE'); }
  ];
  for (const getPlatformInfoFn of lookups) {
    const { controller } = createController(createFakeDocument(), { getPlatformInfoFn });
    await controller.init();
    assert.equal(
      controller.els.companionCmd.textContent,
      `powershell -ExecutionPolicy Bypass -File .\\companion\\install_companion.ps1 -ExtensionId ${CHROME_ID}`
    );
    assert.equal(controller.els.companionInstallHint.textContent, '', 'the Windows hint from the markup stays');
  }
});

test('options page links the repository that holds the companion files', async () => {
  const { controller } = createController(createFakeDocument());
  await controller.init();
  assert.equal(controller.els.companionRepoLink.getAttribute('href'), PROJECT_REPOSITORY_URL);

  const { byId } = readOptionsMarkup();
  assert.equal(byId('companionRepoLink').attrs.rel, 'noopener noreferrer');
  assert.equal(byId('companionRepoLink').attrs.target, '_blank');
});

test('options Unix update steps drop the extension id argument on Firefox', async () => {
  const { controller } = createController(createFakeDocument(), {
    chromeRuntimeId: FIREFOX_ID,
    translateFn: (key, args) => (args ? `${key}|${args.join('|')}` : key),
    sendMessageFn: async () => ({
      ok: true, available: true, hostVersion: '1.1.0', minHostVersion: '1.2.0', outdated: true
    })
  });
  await controller.init();
  assert.equal(controller.els.companionUpdateUnix.textContent, 'options_companion_update_steps_unix_firefox');
});

test('options blocks Save after a failed settings load so defaults never overwrite real settings', async () => {
  const { controller, state } = createController(createFakeDocument(), {
    loadSettingsFn: async () => { throw new Error('STORAGE_ERROR'); }
  });
  await controller.init();
  assert.equal(controller.els.statusBanner.textContent, 'options_error_load_failed');
  await controller.handleSubmit({ preventDefault() {} });
  assert.equal(state.saveCalls, 0, 'no save is attempted');
  assert.equal(controller.els.statusBanner.textContent, 'options_error_load_failed');
  assert.equal(controller.els.statusBanner.classList.contains('status-error'), true);
});

test('options Reset after a failed load clears the load failure and unblocks Save', async () => {
  const { controller, state } = createController(createFakeDocument(), {
    loadSettingsFn: async () => { throw new Error('STORAGE_ERROR'); }
  });
  await controller.init();
  assert.equal(controller.els.saveBtn.disabled, true);
  await controller.handleReset();
  assert.equal(controller.els.saveBtn.disabled, false);
  const savesBefore = state.saveCalls;
  await controller.handleSubmit({ preventDefault() {} });
  assert.equal(state.saveCalls, savesBefore + 1, 'Save works again after a successful Reset');
});

function readMessage(lang, key) {
  const url = new URL(`../_locales/${lang}/messages.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'))[key]?.message || '';
}

test('options companion cookies hint states that the whole browser cookie store is read, off by default', () => {
  assert.equal(DEFAULT_SETTINGS.enableCompanionCookies, false);
  assert.match(readMessage('en', 'options_enable_companion_cookies_hint'), /^Off by default\b.*\bwhole cookie store\b/);
  assert.match(readMessage('fr', 'options_enable_companion_cookies_hint'), /^Désactivé par défaut\b.*tous les cookies/);
  for (const lang of ['en', 'fr']) {
    assert.doesNotMatch(readMessage(lang, 'options_enable_companion_cookies_hint'), /active tab|onglet actif uniquement|uniquement les cookies/);
  }
});

test('options companion section does not present the companion as Windows only', () => {
  for (const lang of ['en', 'fr']) {
    const title = readMessage(lang, 'options_companion_title');
    assert.doesNotMatch(title, /Windows/, lang);
    assert.match(title, /yt-dlp \+ ffmpeg/, lang);
  }
});

test('options generic overlay label says embedded frames get no button', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const overlay = manifest.content_scripts.find((entry) => entry.js.includes('src/content/site_overlay.js'));
  assert.ok(!overlay.all_frames, 'the label below assumes the button script runs in the top frame only');
  assert.match(readMessage('en', 'options_enable_generic_overlay'), /not in embedded frames/);
  assert.match(readMessage('fr', 'options_enable_generic_overlay'), /pas dans les cadres intégrés/);
});

test('options MSE capture hint states the memory caps of the page hook and how long videos are kept', () => {
  const hook = readFileSync(new URL('../src/content/mse_hook.js', import.meta.url), 'utf8');
  const readCapMb = (name) => hook.match(new RegExp(`\\b${name}: (\\d+) \\* 1024 \\* 1024`))[1];
  const perVideo = readCapMb('DEFAULT_BUFFER_CAP_BYTES');
  const perFrame = readCapMb('GLOBAL_BUFFER_CAP_BYTES');
  for (const [lang, unit, memory] of [['en', 'MB', /memory/], ['fr', 'Mo', /mémoire/]]) {
    const hint = readMessage(lang, 'options_enable_mse_capture_hint');
    assert.ok(hint.includes(`${perVideo} ${unit}`), `${lang} per video cap`);
    assert.ok(hint.includes(`${perFrame} ${unit}`), `${lang} per frame cap`);
    assert.match(hint, memory, lang);
  }
  const { byId } = readOptionsMarkup();
  assert.equal(byId('enableMseCapture').attrs['aria-describedby'], 'mseCaptureHint');
  assert.equal(byId('mseCaptureHint').attrs['data-i18n'], 'options_enable_mse_capture_hint');
});

// Structural guard of options.html: every setting stays in the form, under a titled section, and the
// save bar stays where a sticky bar can reach the whole page.
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'link', 'meta']);
const FORM_ID = 'optionsForm';
const SECTION_FIELDS = {
  options_section_downloads: ['defaultQuality', 'filenameTemplate', 'promptSaveAs', ...FOLDER_KEYS],
  options_section_images_audio: ['minImageDimensionPx', 'maxImageResizePx', 'jpgQualityPercent', 'audioExportFormat'],
  options_section_streams: [
    'hlsFetchConcurrency', 'largeStreamWarningMb', 'tabCaptureBitrateMbps', 'enableMseCapture', 'enableCompanionCookies'
  ],
  options_section_overlays: [
    'enableXOverlay', 'enableSocialOverlay', 'enableGenericVideoOverlay', 'disabledOverlayHosts'
  ]
};

// Elements of a well-formed HTML file in document order, each with a link to its parent.
function parseHtml(html) {
  const elements = [];
  const stack = [];
  const source = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const [, closing, name, rest] of source.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|[^">])*)>/g)) {
    const tag = name.toLowerCase();
    if (closing) {
      assert.equal(stack.pop()?.tag, tag, `unbalanced </${tag}>`);
      continue;
    }
    const attrs = Object.fromEntries(
      [...rest.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1], m[2] ?? ''])
    );
    const element = { tag, attrs, parent: stack.at(-1) || null };
    elements.push(element);
    if (!VOID_TAGS.has(tag)) {
      stack.push(element);
    }
  }
  assert.deepEqual(stack, [], 'unclosed elements');
  return elements;
}

function ancestors(element) {
  const chain = [];
  for (let node = element.parent; node; node = node.parent) {
    chain.push(node);
  }
  return chain;
}

function readOptionsMarkup() {
  const elements = parseHtml(readFileSync(new URL('../src/options/options.html', import.meta.url), 'utf8'));
  const byId = (id) => {
    const found = elements.find((element) => element.attrs.id === id);
    assert.ok(found, `#${id} is missing`);
    return found;
  };
  return { elements, byId };
}

test('options.html keeps every setting field inside the form, each under its titled section', () => {
  const { elements, byId } = readOptionsMarkup();
  const expected = Object.values(SECTION_FIELDS).flat();
  const controls = elements.filter((element) => ['input', 'select', 'textarea'].includes(element.tag));
  assert.deepEqual(controls.map((element) => element.attrs.id).sort(), [...expected].sort());

  const titles = [];
  for (const [titleKey, ids] of Object.entries(SECTION_FIELDS)) {
    const title = elements.find((element) => element.attrs['data-i18n'] === titleKey);
    assert.ok(title, `${titleKey} title is missing`);
    assert.equal(title.tag, 'h2', titleKey);
    const section = title.parent;
    assert.equal(section.tag, 'section', titleKey);
    assert.equal(section.attrs['aria-labelledby'], title.attrs.id, titleKey);
    titles.push(titleKey);
    for (const id of ids) {
      const chain = ancestors(byId(id));
      assert.ok(chain.includes(section), `#${id} belongs to ${titleKey}`);
      assert.ok(chain.includes(byId(FORM_ID)), `#${id} is inside the form`);
    }
  }
  const documentOrder = elements.map((element) => element.attrs['data-i18n']).filter((key) => titles.includes(key));
  assert.deepEqual(documentOrder, titles, 'sections keep their order');
});

test('options.html ends with a save bar holding the status, the badge, Reset, its confirmation and Save', () => {
  const { elements, byId } = readOptionsMarkup();
  const bar = elements.find((element) => (element.attrs.class || '').split(' ').includes('actions'));
  assert.ok(bar, 'save bar is missing');
  for (const id of ['statusBanner', 'dirtyIndicator', 'resetConfirmBar', 'resetBtn', 'saveBtn']) {
    assert.ok(ancestors(byId(id)).includes(bar), `#${id} is in the save bar`);
  }
  // A sticky bar only travels within its parent: it has to close <main> to stay visible over every card.
  assert.equal(bar.parent.tag, 'main');
  assert.equal(elements.filter((element) => element.parent === bar.parent).at(-1), bar);

  assert.equal(byId('statusBanner').attrs.role, 'status');
  assert.equal(byId('statusBanner').attrs['aria-live'], 'polite');
  assert.equal(byId('saveBtn').attrs.type, 'submit');
  assert.equal(byId('saveBtn').attrs.form, FORM_ID, 'Save sits outside the form and still submits it');

  const css = readFileSync(new URL('../src/options/options.css', import.meta.url), 'utf8');
  const barRule = css.match(/^\.actions \{([^}]*)\}/m)?.[1] || '';
  assert.match(barRule, /position:\s*sticky;/);
  assert.match(barRule, /bottom:\s*0;/);
  assert.match(css, /scroll-padding-bottom:/, 'focused fields are not hidden behind the bar');
});
