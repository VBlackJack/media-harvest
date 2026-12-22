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

import {
  DEFAULT_SETTINGS,
  DOWNLOAD_FOLDER_ERRORS,
  DOWNLOAD_FOLDER_SETTING_KEYS,
  LIMITS,
  MESSAGE_TYPES,
  PROJECT_REPOSITORY_URL
} from '../config/constants.js';
import { applyTranslations, getUiLanguage, t } from '../shared/i18n.js';
import { loadSettingsStrict, normalizeSettings, saveSettings, validateDownloadFolder } from '../shared/settings.js';

const DOWNLOAD_FOLDER_KEYS = Object.freeze(Object.values(DOWNLOAD_FOLDER_SETTING_KEYS));
const ERROR_ELEMENT_SUFFIX = 'Error';
const ARIA_INVALID_ATTRIBUTE = 'aria-invalid';
const ARIA_INVALID_TRUE = 'true';
const HIDDEN_CLASS = 'hidden';
const EXTENSION_ID_PLACEHOLDER = '<EXTENSION_ID>';
// Chromium extension ids are 32 letters a-p; anything else (a Firefox gecko id) has no installer argument.
const CHROME_EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const SHORTCUT_SETTINGS_URL = 'chrome://extensions/shortcuts';
// runtime.PlatformOs values served by the shell installer; any other or unknown platform keeps PowerShell.
const UNIX_PLATFORMS = Object.freeze(['linux', 'mac', 'openbsd']);
// The bypass covers this process only: the default policy and downloaded files refuse a bare call.
const POWERSHELL_INSTALL_COMMAND = 'powershell -ExecutionPolicy Bypass -File .\\companion\\install_companion.ps1';
// Run through bash: the script is not executable in the repository.
const UNIX_INSTALL_COMMAND = 'bash ./companion/install_companion.sh';
// Error code of a host that answered but cannot find the yt-dlp executable.
const COMPANION_YTDLP_MISSING_ERROR = 'YTDLP_NOT_FOUND';

/**
 * Builds the id of the inline error element paired with a download folder input.
 * @param {string} key
 * @returns {string}
 */
function folderErrorId(key) {
  return `${key}${ERROR_ELEMENT_SUFFIX}`;
}

/**
 * Maps a download folder validation error code to its localized message.
 * @param {string} code
 * @param {(key: string) => string} translate
 * @returns {string}
 */
export function describeDownloadFolderError(code, translate) {
  switch (code) {
    case DOWNLOAD_FOLDER_ERRORS.ABSOLUTE:
      return translate('options_download_folder_error_absolute');
    case DOWNLOAD_FOLDER_ERRORS.TRAVERSAL:
      return translate('options_download_folder_error_traversal');
    case DOWNLOAD_FOLDER_ERRORS.INVALID_CHARS:
      return translate('options_download_folder_error_invalid_chars');
    case DOWNLOAD_FOLDER_ERRORS.RESERVED_NAME:
      return translate('options_download_folder_error_reserved');
    case DOWNLOAD_FOLDER_ERRORS.TOO_DEEP:
    case DOWNLOAD_FOLDER_ERRORS.TOO_LONG:
    default:
      return translate('options_download_folder_error_too_long', [
        String(LIMITS.DOWNLOAD_FOLDER_MAX_DEPTH),
        String(LIMITS.DOWNLOAD_FOLDER_MAX_LENGTH)
      ]);
  }
}

/**
 * Resolves DOM element references from an HTML document for the options page.
 * @param {Document} doc
 * @returns {object}
 */
export function collectOptionElements(doc) {
  const folderElements = {};
  for (const key of DOWNLOAD_FOLDER_KEYS) {
    folderElements[key] = doc.getElementById(key);
    folderElements[folderErrorId(key)] = doc.getElementById(folderErrorId(key));
  }
  return {
    ...folderElements,
    form: doc.getElementById('optionsForm'),
    statusBanner: doc.getElementById('statusBanner'),
    defaultQuality: doc.getElementById('defaultQuality'),
    filenameTemplate: doc.getElementById('filenameTemplate'),
    minImageDimensionPx: doc.getElementById('minImageDimensionPx'),
    hlsFetchConcurrency: doc.getElementById('hlsFetchConcurrency'),
    largeStreamWarningMb: doc.getElementById('largeStreamWarningMb'),
    jpgQualityPercent: doc.getElementById('jpgQualityPercent'),
    maxImageResizePx: doc.getElementById('maxImageResizePx'),
    audioExportFormat: doc.getElementById('audioExportFormat'),
    tabCaptureBitrateMbps: doc.getElementById('tabCaptureBitrateMbps'),
    enableXOverlay: doc.getElementById('enableXOverlay'),
    enableSocialOverlay: doc.getElementById('enableSocialOverlay'),
    enableGenericVideoOverlay: doc.getElementById('enableGenericVideoOverlay'),
    enableMseCapture: doc.getElementById('enableMseCapture'),
    enableCompanionCookies: doc.getElementById('enableCompanionCookies'),
    promptSaveAs: doc.getElementById('promptSaveAs'),
    disabledOverlayHosts: doc.getElementById('disabledOverlayHosts'),
    checkCompanionBtn: doc.getElementById('checkCompanionBtn'),
    companionStatus: doc.getElementById('companionStatus'),
    companionUpdate: doc.getElementById('companionUpdate'),
    companionUpdateMsg: doc.getElementById('companionUpdateMsg'),
    companionUpdateWindows: doc.getElementById('companionUpdateWindows'),
    companionUpdateUnix: doc.getElementById('companionUpdateUnix'),
    resetBtn: doc.getElementById('resetBtn'),
    resetConfirmBar: doc.getElementById('resetConfirmBar'),
    resetConfirmBtn: doc.getElementById('resetConfirmBtn'),
    resetCancelBtn: doc.getElementById('resetCancelBtn'),
    saveBtn: doc.getElementById('saveBtn'),
    dirtyIndicator: doc.getElementById('dirtyIndicator'),
    companionCmd: doc.getElementById('companionCmd'),
    companionInstallHint: doc.getElementById('companionInstallHint'),
    companionRepoLink: doc.getElementById('companionRepoLink'),
    copyCompanionCmdBtn: doc.getElementById('copyCompanionCmdBtn'),
    openShortcutsBtn: doc.getElementById('openShortcutsBtn')
  };
}

/**
 * Synchronizes numeric input min/max constraints with LIMITS constants.
 * @param {object} els
 */
export function applyInputBounds(els) {
  if (els.minImageDimensionPx) {
    els.minImageDimensionPx.min = String(LIMITS.MIN_IMAGE_DIMENSION_MIN_PX);
    els.minImageDimensionPx.max = String(LIMITS.MIN_IMAGE_DIMENSION_MAX_PX);
  }
  if (els.hlsFetchConcurrency) {
    els.hlsFetchConcurrency.min = String(LIMITS.MIN_HLS_CONCURRENCY);
    els.hlsFetchConcurrency.max = String(LIMITS.MAX_HLS_CONCURRENCY);
  }
  if (els.largeStreamWarningMb) {
    els.largeStreamWarningMb.min = String(LIMITS.LARGE_STREAM_WARNING_MIN_MB);
    els.largeStreamWarningMb.max = String(LIMITS.LARGE_STREAM_WARNING_MAX_MB);
  }
  if (els.jpgQualityPercent) {
    els.jpgQualityPercent.min = String(LIMITS.JPG_QUALITY_MIN_PERCENT);
    els.jpgQualityPercent.max = String(LIMITS.JPG_QUALITY_MAX_PERCENT);
  }
  if (els.tabCaptureBitrateMbps) {
    els.tabCaptureBitrateMbps.min = String(LIMITS.TAB_CAPTURE_BITRATE_MIN_MBPS);
    els.tabCaptureBitrateMbps.max = String(LIMITS.TAB_CAPTURE_BITRATE_MAX_MBPS);
  }
}

/**
 * Builds the controller managing options form state, persistence, and status feedback.
 * @param {object} deps
 * @returns {object}
 */
export function createOptionsController(deps = {}) {
  const doc = deps.documentRef || document;
  const loadFn = deps.loadSettingsFn || loadSettingsStrict;
  const saveFn = deps.saveSettingsFn || saveSettings;
  const translateFn = deps.translateFn || t;
  const getLangFn = deps.getUiLanguageFn || getUiLanguage;
  const applyI18nFn = deps.applyTranslationsFn || applyTranslations;
  const chromeRuntimeId = deps.chromeRuntimeId
    || ((typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) ? chrome.runtime.id : '');
  const writeClipboardFn = deps.writeClipboardFn
    || (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
      ? (text) => navigator.clipboard.writeText(text)
      : null);
  const getPlatformInfoFn = deps.getPlatformInfoFn
    || (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getPlatformInfo === 'function'
      ? () => chrome.runtime.getPlatformInfo()
      : null);
  const els = collectOptionElements(doc);
  let isUnixPlatform = false;
  let statusTimer = null;
  let baselineSettings = null;
  // True after a failed settings read: Save stays blocked so defaults never overwrite the real settings.
  let loadFailed = false;
  const isChromeExtensionId = CHROME_EXTENSION_ID_PATTERN.test(chromeRuntimeId);

  /**
   * Checks whether form controls have unsaved changes relative to baseline.
   * @returns {boolean}
   */
  function checkDirtyState() {
    if (!baselineSettings) {
      return false;
    }
    const current = readFormValues();
    const isDirty = Object.keys(baselineSettings).some((k) => {
      const a = baselineSettings[k];
      const b = current[k];
      if (Array.isArray(a) || Array.isArray(b)) {
        return JSON.stringify(a) !== JSON.stringify(b);
      }
      return a !== b;
    });
    if (els.dirtyIndicator) {
      els.dirtyIndicator.classList.toggle('hidden', !isDirty);
    }
    if (els.saveBtn) {
      els.saveBtn.classList.toggle('is-dirty', isDirty);
    }
    return isDirty;
  }

  /**
   * Detects whether the companion is installed with the shell script rather than PowerShell.
   * @returns {Promise<void>}
   */
  async function detectInstallPlatform() {
    if (!getPlatformInfoFn) {
      return;
    }
    try {
      const info = await getPlatformInfoFn();
      isUnixPlatform = UNIX_PLATFORMS.includes(info && info.os);
    } catch {
      isUnixPlatform = false;
    }
  }

  /**
   * Updates the companion installation hint and command for the platform and the runtime extension ID.
   */
  function updateCompanionSnippet() {
    if (els.companionInstallHint && isUnixPlatform) {
      els.companionInstallHint.textContent = translateFn('options_companion_install_hint_unix');
    }
    if (!els.companionCmd || !chromeRuntimeId) {
      return;
    }
    // The installer takes an extension id only for Chromium; without one it installs the Firefox host manifest.
    if (isUnixPlatform) {
      els.companionCmd.textContent = isChromeExtensionId
        ? `${UNIX_INSTALL_COMMAND} ${chromeRuntimeId}`
        : UNIX_INSTALL_COMMAND;
      return;
    }
    els.companionCmd.textContent = isChromeExtensionId
      ? `${POWERSHELL_INSTALL_COMMAND} -ExtensionId ${chromeRuntimeId}`
      : POWERSHELL_INSTALL_COMMAND;
  }

  /**
   * Copies the companion installation snippet to the clipboard with momentary feedback.
   */
  async function handleCopyCompanionCmd() {
    if (!els.companionCmd || !els.copyCompanionCmdBtn) {
      return;
    }
    const textToCopy = els.companionCmd.textContent || '';
    if (!textToCopy) {
      return;
    }
    try {
      if (!writeClipboardFn) {
        throw new Error('CLIPBOARD_UNAVAILABLE');
      }
      await writeClipboardFn(textToCopy);
      const labelSpan = (typeof els.copyCompanionCmdBtn.querySelector === 'function'
        ? els.copyCompanionCmdBtn.querySelector('span')
        : null) || els.copyCompanionCmdBtn;
      const originalText = labelSpan.textContent;
      labelSpan.textContent = translateFn('popup_action_copied');
      els.copyCompanionCmdBtn.classList.add('is-copied');
      setTimeout(() => {
        labelSpan.textContent = originalText;
        els.copyCompanionCmdBtn.classList.remove('is-copied');
      }, LIMITS.COPY_FEEDBACK_MS);
    } catch {
      showStatus(translateFn('popup_error_clipboard'), true);
    }
  }

  /**
   * Resolves the commands API (Firefox exposes openShortcutSettings there).
   * @returns {object|null}
   */
  function getCommandsApi() {
    return deps.chromeCommandsApi || (typeof chrome !== 'undefined' && chrome.commands) || null;
  }

  /**
   * Resolves the tabs API used to open the Chromium shortcuts page.
   * @returns {object|null}
   */
  function getTabsApi() {
    return deps.chromeTabsApi || (typeof chrome !== 'undefined' && chrome.tabs) || null;
  }

  /**
   * Feature-detects a way to reach the browser's shortcut settings.
   * @returns {boolean}
   */
  function canOpenShortcutSettings() {
    const commandsApi = getCommandsApi();
    if (commandsApi && typeof commandsApi.openShortcutSettings === 'function') {
      return true;
    }
    const tabsApi = getTabsApi();
    return Boolean(tabsApi && typeof tabsApi.create === 'function');
  }

  /**
   * Opens the browser's shortcut settings: the native API when present, else the
   * Chromium shortcuts page. When the page cannot be opened the action is hidden
   * instead of failing silently.
   */
  async function handleOpenShortcuts() {
    try {
      const commandsApi = getCommandsApi();
      if (commandsApi && typeof commandsApi.openShortcutSettings === 'function') {
        await commandsApi.openShortcutSettings();
        return;
      }
      await getTabsApi().create({ url: SHORTCUT_SETTINGS_URL });
    } catch {
      els.openShortcutsBtn.classList.add('hidden');
    }
  }

  /**
   * Handles keyboard navigation shortcuts like Escape to dismiss confirmation prompts.
   * @param {KeyboardEvent} event
   */
  function handleGlobalKeyDown(event) {
    if (event && event.key === 'Escape') {
      if (els.resetConfirmBar && !els.resetConfirmBar.classList.contains('hidden')) {
        hideResetConfirm();
      }
    }
  }

  /**
   * Displays temporary feedback in the status banner.
   * @param {string} message
   * @param {boolean} [isError=false]
   */
  function showStatus(message, isError = false) {
    els.statusBanner.textContent = message;
    els.statusBanner.classList.remove('hidden');
    els.statusBanner.classList.toggle('status-error', isError);
    clearTimeout(statusTimer);
    if (!isError) {
      statusTimer = setTimeout(() => {
        els.statusBanner.classList.add('hidden');
        els.statusBanner.classList.remove('status-error');
        els.statusBanner.textContent = '';
      }, LIMITS.COPY_FEEDBACK_MS * 2);
    }
  }

  /**
   * Hides the inline reset confirmation prompt.
   */
  function hideResetConfirm() {
    const focusWasInBar = Boolean(
      els.resetConfirmBar
      && doc
      && doc.activeElement
      && typeof els.resetConfirmBar.contains === 'function'
      && els.resetConfirmBar.contains(doc.activeElement)
    );
    if (els.resetConfirmBar) {
      els.resetConfirmBar.classList.add('hidden');
    }
    if (els.resetBtn) {
      els.resetBtn.disabled = false;
      if (focusWasInBar && typeof els.resetBtn.focus === 'function') {
        els.resetBtn.focus();
      }
    }
  }

  /**
   * Reveals inline confirmation before resetting saved preferences.
   */
  function requestReset() {
    if (!els.resetConfirmBar) {
      return handleReset();
    }
    els.resetConfirmBar.classList.remove('hidden');
    if (els.resetBtn) {
      els.resetBtn.disabled = true;
    }
    const nextFocus = els.resetCancelBtn || els.resetConfirmBtn;
    if (nextFocus && typeof nextFocus.focus === 'function') {
      nextFocus.focus();
    }
    return Promise.resolve();
  }

  /**
   * Validates one download folder input and updates its inline error and aria-invalid state.
   * @param {string} key
   * @returns {boolean} True when the field is valid.
   */
  function validateFolderField(key) {
    const input = els[key];
    if (!input) {
      return true;
    }
    const errorEl = els[folderErrorId(key)];
    const { error } = validateDownloadFolder(input.value);
    if (error) {
      if (typeof input.setAttribute === 'function') {
        input.setAttribute(ARIA_INVALID_ATTRIBUTE, ARIA_INVALID_TRUE);
      }
      if (errorEl) {
        errorEl.textContent = describeDownloadFolderError(error, translateFn);
        errorEl.classList.remove(HIDDEN_CLASS);
      }
      return false;
    }
    if (typeof input.removeAttribute === 'function') {
      input.removeAttribute(ARIA_INVALID_ATTRIBUTE);
    }
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.classList.add(HIDDEN_CLASS);
    }
    return true;
  }

  /**
   * Validates every download folder input and focuses the first invalid one.
   * @returns {boolean} True when all fields are valid.
   */
  function validateFolderFields() {
    let firstInvalid = null;
    for (const key of DOWNLOAD_FOLDER_KEYS) {
      if (!validateFolderField(key) && !firstInvalid) {
        firstInvalid = els[key];
      }
    }
    if (firstInvalid && typeof firstInvalid.focus === 'function') {
      firstInvalid.focus();
    }
    return !firstInvalid;
  }

  /**
   * Live-validates a download folder input when it is the target of an input event.
   * @param {Event} event
   */
  function handleFolderInput(event) {
    const target = event && event.target;
    const key = DOWNLOAD_FOLDER_KEYS.find((candidate) => els[candidate] && els[candidate] === target);
    if (key) {
      validateFolderField(key);
    }
  }

  /**
   * Populates form controls from a normalized settings object.
   * @param {object} settings
   */
  function renderForm(settings) {
    els.defaultQuality.value = settings.defaultQuality;
    els.filenameTemplate.value = settings.filenameTemplate;
    els.minImageDimensionPx.value = String(settings.minImageDimensionPx);
    els.hlsFetchConcurrency.value = String(settings.hlsFetchConcurrency);
    els.largeStreamWarningMb.value = String(settings.largeStreamWarningMb);
    if (els.jpgQualityPercent) {
      els.jpgQualityPercent.value = String(settings.jpgQualityPercent);
    }
    if (els.maxImageResizePx) {
      els.maxImageResizePx.value = String(settings.maxImageResizePx);
    }
    if (els.audioExportFormat) {
      els.audioExportFormat.value = settings.audioExportFormat;
    }
    if (els.tabCaptureBitrateMbps) {
      els.tabCaptureBitrateMbps.value = String(settings.tabCaptureBitrateMbps);
    }
    els.enableXOverlay.checked = Boolean(settings.enableXOverlay);
    if (els.enableSocialOverlay) {
      els.enableSocialOverlay.checked = Boolean(settings.enableSocialOverlay);
    }
    if (els.enableGenericVideoOverlay) {
      els.enableGenericVideoOverlay.checked = Boolean(settings.enableGenericVideoOverlay);
    }
    if (els.enableMseCapture) {
      els.enableMseCapture.checked = Boolean(settings.enableMseCapture);
    }
    if (els.enableCompanionCookies) {
      els.enableCompanionCookies.checked = Boolean(settings.enableCompanionCookies);
    }
    if (els.promptSaveAs) {
      els.promptSaveAs.checked = Boolean(settings.promptSaveAs);
    }
    if (els.disabledOverlayHosts) {
      els.disabledOverlayHosts.value = Array.isArray(settings.disabledOverlayHosts)
        ? settings.disabledOverlayHosts.join(', ')
        : '';
    }
    for (const key of DOWNLOAD_FOLDER_KEYS) {
      if (els[key]) {
        els[key].value = typeof settings[key] === 'string' ? settings[key] : '';
        validateFolderField(key);
      }
    }
    baselineSettings = { ...settings };
    checkDirtyState();
  }

  /**
   * Reads and normalizes form values into a settings object.
   * @returns {object}
   */
  function readFormValues() {
    const folderValues = {};
    for (const key of DOWNLOAD_FOLDER_KEYS) {
      folderValues[key] = els[key] ? els[key].value : DEFAULT_SETTINGS[key];
    }
    return normalizeSettings({
      ...folderValues,
      defaultQuality: els.defaultQuality.value,
      filenameTemplate: els.filenameTemplate.value,
      minImageDimensionPx: els.minImageDimensionPx.value,
      hlsFetchConcurrency: els.hlsFetchConcurrency.value,
      largeStreamWarningMb: els.largeStreamWarningMb.value,
      jpgQualityPercent: els.jpgQualityPercent ? els.jpgQualityPercent.value : DEFAULT_SETTINGS.jpgQualityPercent,
      maxImageResizePx: els.maxImageResizePx ? els.maxImageResizePx.value : DEFAULT_SETTINGS.maxImageResizePx,
      audioExportFormat: els.audioExportFormat ? els.audioExportFormat.value : DEFAULT_SETTINGS.audioExportFormat,
      tabCaptureBitrateMbps: els.tabCaptureBitrateMbps
        ? els.tabCaptureBitrateMbps.value
        : DEFAULT_SETTINGS.tabCaptureBitrateMbps,
      enableXOverlay: els.enableXOverlay.checked,
      enableSocialOverlay: els.enableSocialOverlay ? els.enableSocialOverlay.checked : true,
      enableGenericVideoOverlay: els.enableGenericVideoOverlay ? els.enableGenericVideoOverlay.checked : true,
      enableMseCapture: els.enableMseCapture ? els.enableMseCapture.checked : true,
      enableCompanionCookies: Boolean(els.enableCompanionCookies && els.enableCompanionCookies.checked),
      promptSaveAs: Boolean(els.promptSaveAs && els.promptSaveAs.checked),
      disabledOverlayHosts: els.disabledOverlayHosts ? els.disabledOverlayHosts.value : []
    });
  }

  const sendMessageFn = deps.sendMessageFn
    || ((msg) => (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function'
      ? chrome.runtime.sendMessage(msg)
      : Promise.resolve({ available: false })));

  /**
   * Queries optional local companion availability and updates status indicator.
   * @returns {Promise<void>}
   */
  async function checkCompanion() {
    if (!els.companionStatus) {
      return;
    }
    try {
      const res = await sendMessageFn({ type: MESSAGE_TYPES.CHECK_COMPANION });
      const available = Boolean(res && res.ok && res.available);
      els.companionStatus.classList.toggle('is-connected', available);
      if (available) {
        const version = res.ytDlpVersion || translateFn('options_companion_ok');
        els.companionStatus.textContent = translateFn('options_companion_connected', [version]);
      } else {
        // A host without yt-dlp is installed and registered: name what is actually missing.
        els.companionStatus.textContent = translateFn(res && res.error === COMPANION_YTDLP_MISSING_ERROR
          ? 'popup_error_ytdlp_not_found'
          : 'options_companion_not_connected');
      }
      renderCompanionUpdateNotice(res);
    } catch {
      els.companionStatus.classList.remove('is-connected');
      els.companionStatus.textContent = translateFn('options_companion_not_connected');
      renderCompanionUpdateNotice(null);
    }
  }

  /**
   * Shows or hides the outdated-companion warning with installed and required versions and update steps.
   * Only an explicit `outdated` or `updateRecommended` true from the status payload triggers it.
   * @param {{ ok?: boolean, outdated?: boolean, updateRecommended?: boolean, hostVersion?: string, minHostVersion?: string, recommendedHostVersion?: string } | null} res
   */
  function renderCompanionUpdateNotice(res) {
    if (!els.companionUpdate) {
      return;
    }
    const blocking = Boolean(res && res.ok && res.outdated === true);
    const recommended = Boolean(res && res.ok && !blocking && res.updateRecommended === true);
    els.companionUpdate.classList.toggle('hidden', !blocking && !recommended);
    if (!blocking && !recommended) {
      return;
    }
    const installed = res.hostVersion || translateFn('options_companion_version_unknown');
    const target = blocking ? res.minHostVersion : res.recommendedHostVersion;
    if (els.companionUpdateMsg) {
      els.companionUpdateMsg.classList.toggle('is-blocking', blocking);
      els.companionUpdateMsg.textContent = translateFn(
        blocking ? 'options_companion_outdated' : 'options_companion_update_recommended',
        [installed, target || '']
      );
    }
    if (els.companionUpdateWindows) {
      els.companionUpdateWindows.textContent = translateFn('options_companion_update_steps_windows');
    }
    if (els.companionUpdateUnix) {
      els.companionUpdateUnix.textContent = chromeRuntimeId && !isChromeExtensionId
        ? translateFn('options_companion_update_steps_unix_firefox')
        : translateFn('options_companion_update_steps_unix', [chromeRuntimeId || EXTENSION_ID_PLACEHOLDER]);
    }
  }

  /**
   * Saves the current form values and shows confirmation or error feedback.
   */
  async function handleSubmit(event) {
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    hideResetConfirm();
    if (loadFailed) {
      showStatus(translateFn('options_error_load_failed'), true);
      return;
    }
    if (!validateFolderFields()) {
      showStatus(translateFn('options_error_invalid_fields'), true);
      return;
    }
    try {
      const saved = await saveFn(readFormValues());
      renderForm(saved);
      showStatus(translateFn('options_status_saved'));
    } catch {
      showStatus(translateFn('options_error_save_failed'), true);
    }
  }

  /**
   * Restores default settings and persists them.
   */
  async function handleReset() {
    hideResetConfirm();
    try {
      const restored = await saveFn(DEFAULT_SETTINGS);
      // A successful save of the defaults replaces whatever failed to load: unblock Save.
      loadFailed = false;
      if (els.saveBtn) {
        els.saveBtn.disabled = false;
      }
      renderForm(restored);
      showStatus(translateFn('options_status_reset'));
    } catch {
      showStatus(translateFn('options_error_save_failed'), true);
    }
  }

  /**
   * Initializes translations, numeric bounds, event bindings, and initial settings load.
   * @returns {Promise<void>}
   */
  async function init() {
    doc.documentElement.lang = getLangFn();
    applyI18nFn(doc);
    applyInputBounds(els);
    els.form.addEventListener('submit', handleSubmit);
    els.form.addEventListener('input', (event) => {
      handleFolderInput(event);
      checkDirtyState();
    });
    els.form.addEventListener('change', checkDirtyState);
    els.resetBtn.addEventListener('click', requestReset);
    if (els.resetConfirmBtn) {
      els.resetConfirmBtn.addEventListener('click', handleReset);
    }
    if (els.resetCancelBtn) {
      els.resetCancelBtn.addEventListener('click', hideResetConfirm);
    }
    if (els.checkCompanionBtn) {
      els.checkCompanionBtn.addEventListener('click', checkCompanion);
    }
    if (els.copyCompanionCmdBtn) {
      els.copyCompanionCmdBtn.addEventListener('click', handleCopyCompanionCmd);
    }
    if (els.openShortcutsBtn) {
      if (canOpenShortcutSettings()) {
        els.openShortcutsBtn.addEventListener('click', handleOpenShortcuts);
      } else {
        els.openShortcutsBtn.classList.add('hidden');
      }
    }
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', handleGlobalKeyDown);
    }
    if (els.maxImageResizePx && els.maxImageResizePx.options) {
      for (const opt of els.maxImageResizePx.options) {
        if (opt && opt.value && opt.value !== '0') {
          opt.textContent = translateFn('options_resize_px_value', [opt.value]);
        }
      }
    }
    if (els.companionRepoLink) {
      els.companionRepoLink.setAttribute('href', PROJECT_REPOSITORY_URL);
    }
    await detectInstallPlatform();
    updateCompanionSnippet();
    try {
      const loaded = await loadFn();
      renderForm(loaded);
    } catch {
      loadFailed = true;
      if (els.saveBtn) {
        els.saveBtn.disabled = true;
      }
      renderForm(DEFAULT_SETTINGS);
      showStatus(translateFn('options_error_load_failed'), true);
    }
    await checkCompanion();
  }

  return {
    els,
    showStatus,
    renderForm,
    readFormValues,
    requestReset,
    hideResetConfirm,
    handleSubmit,
    handleReset,
    checkCompanion,
    updateCompanionSnippet,
    handleCopyCompanionCmd,
    handleGlobalKeyDown,
    validateFolderField,
    validateFolderFields,
    checkDirtyState,
    init
  };
}

if (typeof document !== 'undefined') {
  createOptionsController().init();
}
