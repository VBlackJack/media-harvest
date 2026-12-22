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
  ANIMATED_EXPORT_PRESETS,
  ANIMATED_FIT_MODES,
  LIMITS,
  MEDIA_TYPES,
  MESSAGE_TYPES
} from '../config/constants.js';
import { isAriaDisabled, isCancelledErrorCode, localizeError, setAriaDisabled } from './popup_helpers.js';

function formatPackItemLabel(item) {
  if (item && typeof item.filename === 'string' && item.filename.trim()) {
    const clean = item.filename.replace(/\\/g, '/');
    const parts = clean.split('/').filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  if (item && typeof item.url === 'string' && item.url) {
    try {
      const parsed = new URL(item.url);
      const tail = parsed.pathname.split('/').filter(Boolean).pop();
      return tail || parsed.hostname;
    } catch {
      return item.url.slice(0, 48);
    }
  }
  return '';
}

/**
 * Creates the popup cross-tab Sticker / GIF Pack drawer controller.
 * @param {{
 *   doc: Document,
 *   els: object,
 *   sendMessage: (msg: object) => Promise<any>,
 *   translateFn: (key: string, subs?: string[]) => string,
 *   setStatusBanner: (msg: string, isError?: boolean) => void,
 *   onPackChanged?: (items: Array<object>) => void
 * }} deps
 * @returns {object}
 */
export function createPackController({
  doc,
  els,
  sendMessage,
  translateFn,
  setStatusBanner,
  onPackChanged
}) {
  let packItems = [];
  let exporting = false;

  function updateBadge() {
    if (els.packCountBadge) {
      els.packCountBadge.textContent = String(packItems.length);
      els.packCountBadge.classList.toggle('hidden', packItems.length === 0);
    }
    if (els.packToggleBtn) {
      // The visible badge is inside the button, so the accessible name must carry the count.
      els.packToggleBtn.setAttribute('aria-label', packItems.length > 0
        ? translateFn('popup_header_pack_title_count', [String(packItems.length)])
        : translateFn('popup_header_pack_title'));
    }
    if (els.packClearBtn) {
      // aria-disabled (not disabled): the focused Clear button must keep keyboard focus after a clear.
      setAriaDisabled(els.packClearBtn, packItems.length === 0 || exporting);
    }
    if (els.packExportBtn) {
      // While an export runs the button is the Cancel control: it must stay usable
      // whatever the pack contents do in the meantime.
      els.packExportBtn.disabled = exporting ? false : packItems.length === 0;
    }
  }

  function syncPresetOptionsVisibility() {
    if (!els.packWastickersLabel || !els.packPresetSelect) {
      return;
    }
    const isWhatsApp = els.packPresetSelect.value === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER;
    els.packWastickersLabel.classList.toggle('hidden', !isWhatsApp);
  }

  function setCompanionAvailable(available) {
    if (els.packUseCompanionLabel) {
      els.packUseCompanionLabel.classList.toggle('hidden', !available);
    }
    if (els.packUseCompanionCheckbox) {
      els.packUseCompanionCheckbox.checked = Boolean(available);
    }
  }

  function getExportOptions() {
    const fitMode = (els.packFitSelect && els.packFitSelect.value === ANIMATED_FIT_MODES.COVER)
      ? ANIMATED_FIT_MODES.COVER
      : ANIMATED_FIT_MODES.CONTAIN;
    const useCompanion = Boolean(
      els.packUseCompanionLabel
      && !els.packUseCompanionLabel.classList.contains('hidden')
      && els.packUseCompanionCheckbox
      && els.packUseCompanionCheckbox.checked
    );
    return { fitMode, useCompanion };
  }

  /** Row controls keyed to their item and field, so focus can survive a full re-render. */
  const controlMeta = new WeakMap();
  const PACK_FIELDS = Object.freeze({ START: 'start', DURATION: 'duration', REMOVE: 'remove' });

  /**
   * Remembers which row control holds focus (item URL, field and text selection).
   * @returns {{ url: string, field: string, selStart: ?number, selEnd: ?number } | null}
   */
  function capturePackFocus() {
    const active = doc && doc.activeElement;
    const meta = active ? controlMeta.get(active) : null;
    if (!meta) {
      return null;
    }
    let selStart = null;
    let selEnd = null;
    try {
      selStart = typeof active.selectionStart === 'number' ? active.selectionStart : null;
      selEnd = typeof active.selectionEnd === 'number' ? active.selectionEnd : null;
    } catch {
      // Number inputs refuse the selection API: nothing to preserve.
    }
    return { ...meta, selStart, selEnd };
  }

  /**
   * Restores focus after a re-render: same control of the same item, else the same control of
   * the next surviving item, else the previous one, else a stable control of the drawer.
   * @param {{ url: string, field: string, selStart: ?number, selEnd: ?number } | null} snapshot
   * @param {string[]} previousUrls Item order before the re-render.
   * @param {Map<string, object>} controls Rendered controls keyed by item URL then field.
   */
  function restorePackFocus(snapshot, previousUrls, controls) {
    if (!snapshot) {
      return;
    }
    const pick = (url) => {
      const row = controls.get(url);
      return row ? (row[snapshot.field] || row[PACK_FIELDS.REMOVE] || null) : null;
    };
    let target = pick(snapshot.url);
    if (!target) {
      const idx = previousUrls.indexOf(snapshot.url);
      const after = idx >= 0 ? previousUrls.slice(idx + 1) : [];
      const before = idx >= 0 ? previousUrls.slice(0, idx).reverse() : [];
      for (const url of [...after, ...before]) {
        target = pick(url);
        if (target) {
          break;
        }
      }
    }
    if (!target) {
      target = els.packToggleBtn || null;
    }
    if (!target || typeof target.focus !== 'function') {
      return;
    }
    target.focus();
    if (
      target !== els.packToggleBtn
      && snapshot.selStart !== null
      && snapshot.selEnd !== null
      && controlMeta.get(target)
      && controlMeta.get(target).url === snapshot.url
      && controlMeta.get(target).field === snapshot.field
      && typeof target.setSelectionRange === 'function'
    ) {
      try {
        target.setSelectionRange(snapshot.selStart, snapshot.selEnd);
      } catch {
        // Not every input type supports a selection range.
      }
    }
  }

  function renderPackItems(items) {
    const focusSnapshot = capturePackFocus();
    const previousUrls = packItems.map((entry) => entry.url);
    const controls = new Map();
    packItems = Array.isArray(items) ? items : [];
    updateBadge();
    syncPresetOptionsVisibility();
    if (typeof onPackChanged === 'function') {
      onPackChanged(packItems);
    }
    if (!els.packList || !els.packEmpty) {
      return;
    }
    if (typeof els.packList.replaceChildren === 'function') {
      els.packList.replaceChildren();
    } else {
      while (els.packList.firstChild) {
        els.packList.removeChild(els.packList.firstChild);
      }
    }
    els.packEmpty.classList.toggle('hidden', packItems.length > 0);

    for (const item of packItems) {
      const li = doc.createElement('li');
      const rowControls = {};
      controls.set(item.url, rowControls);
      li.className = 'history-item pack-item';
      if (item.isMse) {
        // A captured stream is read from its tab at export time, so the row explains that dependency.
        li.title = translateFn('popup_pack_item_mse_hint');
      }

      const info = doc.createElement('div');
      info.className = 'history-item-info';

      const nameEl = doc.createElement('span');
      nameEl.className = 'history-item-name';
      const label = formatPackItemLabel(item);
      nameEl.textContent = label;
      nameEl.title = item.url || '';

      const metaEl = doc.createElement('span');
      metaEl.className = 'history-item-status';
      metaEl.textContent = item.isMse
        ? translateFn('popup_badge_mse')
        : (item.ext || item.type || '').toUpperCase();

      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const isVideoLike = item.isStream || item.type === MEDIA_TYPES.VIDEO || item.type === MEDIA_TYPES.STREAM;
      if (isVideoLike) {
        const trimRow = doc.createElement('div');
        trimRow.className = 'pack-trim-inputs';

        const startInput = doc.createElement('input');
        startInput.type = 'number';
        startInput.min = '0';
        startInput.step = '0.5';
        startInput.className = 'pack-trim-input';
        startInput.placeholder = translateFn('popup_pack_trim_start');
        startInput.title = translateFn('popup_pack_trim_start_title');
        startInput.setAttribute('aria-label', translateFn('popup_pack_trim_start_named', [label]));
        startInput.value = item.startSec > 0 ? String(item.startSec) : '';
        controlMeta.set(startInput, { url: item.url, field: PACK_FIELDS.START });
        rowControls[PACK_FIELDS.START] = startInput;
        startInput.addEventListener('change', () => {
          const val = Number(startInput.value);
          item.startSec = Number.isFinite(val) && val > 0 ? val : 0;
          sendMessage({
            type: MESSAGE_TYPES.UPDATE_STICKER_PACK_ITEM,
            url: item.url,
            patch: { startSec: item.startSec }
          }).catch(() => {});
        });

        const durInput = doc.createElement('input');
        durInput.type = 'number';
        durInput.min = '0.5';
        durInput.max = '10';
        durInput.step = '0.5';
        durInput.className = 'pack-trim-input';
        durInput.placeholder = translateFn('popup_pack_trim_duration');
        durInput.title = translateFn('popup_pack_trim_duration_title');
        durInput.setAttribute('aria-label', translateFn('popup_pack_trim_duration_named', [label]));
        durInput.value = item.durationSec > 0 ? String(item.durationSec) : '';
        controlMeta.set(durInput, { url: item.url, field: PACK_FIELDS.DURATION });
        rowControls[PACK_FIELDS.DURATION] = durInput;
        durInput.addEventListener('change', () => {
          const val = Number(durInput.value);
          item.durationSec = Number.isFinite(val) && val > 0 ? val : 0;
          sendMessage({
            type: MESSAGE_TYPES.UPDATE_STICKER_PACK_ITEM,
            url: item.url,
            patch: { durationSec: item.durationSec }
          }).catch(() => {});
        });

        trimRow.appendChild(startInput);
        trimRow.appendChild(durInput);
        info.appendChild(trimRow);
      }

      li.appendChild(info);

      const removeBtn = doc.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn btn-secondary btn-compact pack-remove-btn';
      removeBtn.textContent = translateFn('popup_pack_remove');
      removeBtn.setAttribute('aria-label', translateFn('popup_pack_remove_named', [label]));
      removeBtn.addEventListener('click', () => removeItem(item.url));
      controlMeta.set(removeBtn, { url: item.url, field: PACK_FIELDS.REMOVE });
      rowControls[PACK_FIELDS.REMOVE] = removeBtn;
      li.appendChild(removeBtn);

      els.packList.appendChild(li);
    }
    restorePackFocus(focusSnapshot, previousUrls, controls);
  }

  async function refreshPack() {
    try {
      const response = await sendMessage({ type: MESSAGE_TYPES.GET_STICKER_PACK });
      renderPackItems(response && response.ok && Array.isArray(response.items) ? response.items : []);
    } catch {
      renderPackItems([]);
    }
  }

  async function addItem(item) {
    try {
      const response = await sendMessage({
        type: MESSAGE_TYPES.ADD_TO_STICKER_PACK,
        item
      });
      if (response && response.ok) {
        renderPackItems(response.items || []);
        setStatusBanner(
          translateFn(response.added ? 'popup_pack_status_added' : 'popup_pack_status_exists')
        );
      } else {
        setStatusBanner(localizeError(response && response.error, translateFn), true);
      }
    } catch (err) {
      setStatusBanner(localizeError(err && err.message, translateFn), true);
    }
  }

  async function removeItem(url) {
    try {
      const response = await sendMessage({
        type: MESSAGE_TYPES.REMOVE_FROM_STICKER_PACK,
        url
      });
      if (response && response.ok) {
        renderPackItems(response.items || []);
      }
    } catch (err) {
      setStatusBanner(localizeError(err && err.message, translateFn), true);
    }
  }

  let pendingClearConfirm = false;
  let activeExportRequestId = '';

  let clearConfirmTimer = null;

  function resetClearConfirm({ keepBanner = false } = {}) {
    const hadArmedBanner = pendingClearConfirm && !keepBanner;
    pendingClearConfirm = false;
    if (clearConfirmTimer !== null) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    if (els.packClearBtn) {
      els.packClearBtn.textContent = translateFn('popup_pack_clear');
      els.packClearBtn.classList.remove('btn-danger');
    }
    // Drop the "click again" prompt only when it is still the banner on screen.
    if (hadArmedBanner && els.statusBanner
      && els.statusBanner.textContent === translateFn('popup_status_confirm_clear')) {
      setStatusBanner('');
    }
  }

  async function clearPack() {
    if (packItems.length === 0 || exporting || isAriaDisabled(els.packClearBtn)) {
      return;
    }
    if (!pendingClearConfirm) {
      pendingClearConfirm = true;
      if (els.packClearBtn) {
        els.packClearBtn.textContent = translateFn('popup_confirm_clear_action');
        els.packClearBtn.classList.add('btn-danger');
      }
      // An armed confirmation must not wait forever for a second click.
      clearConfirmTimer = setTimeout(resetClearConfirm, LIMITS.CLEAR_CONFIRM_TIMEOUT_MS);
      if (clearConfirmTimer && typeof clearConfirmTimer.unref === 'function') {
        clearConfirmTimer.unref();
      }
      setStatusBanner(translateFn('popup_status_confirm_clear'));
      return;
    }
    resetClearConfirm({ keepBanner: true });
    try {
      const response = await sendMessage({ type: MESSAGE_TYPES.CLEAR_STICKER_PACK });
      if (response && response.ok) {
        renderPackItems([]);
        setStatusBanner(translateFn('popup_pack_cleared'));
      } else {
        setStatusBanner(localizeError(response && response.error, translateFn), true);
      }
    } catch (err) {
      setStatusBanner(localizeError(err && err.message, translateFn), true);
    }
  }

  async function exportPack() {
    if (exporting && activeExportRequestId) {
      sendMessage({
        type: MESSAGE_TYPES.CANCEL_DOWNLOAD,
        requestId: activeExportRequestId
      }).catch(() => {});
      return;
    }
    if (exporting || packItems.length === 0) {
      return;
    }
    const presetId = (els.packPresetSelect && els.packPresetSelect.value)
      || ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER;
    const { fitMode } = getExportOptions();
    const packName = els.packNameInput && typeof els.packNameInput.value === 'string'
      ? els.packNameInput.value.trim()
      : '';
    const exportWastickers = presetId === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER
      && Boolean(els.packWastickersCheckbox && els.packWastickersCheckbox.checked);
    const requestId = `pack_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    exporting = true;
    activeExportRequestId = requestId;
    const prevExportLabel = els.packExportBtn ? els.packExportBtn.textContent : '';
    updateBadge();
    if (els.packExportBtn) {
      els.packExportBtn.disabled = false;
      els.packExportBtn.textContent = translateFn('popup_action_cancel');
    }
    setStatusBanner(translateFn('popup_pack_status_exporting'));
    try {
      const response = await sendMessage({
        type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
        payload: {
          items: packItems,
          presetId,
          fitMode,
          packName,
          exportWastickers,
          requestId
        }
      });
      if (!response || !response.ok) {
        const code = response && response.error;
        setStatusBanner(localizeError(code, translateFn), !isCancelledErrorCode(code));
        return;
      }
      setStatusBanner(translateFn('popup_pack_status_exported'));
    } catch (err) {
      const code = err && err.message;
      setStatusBanner(localizeError(code, translateFn), !isCancelledErrorCode(code));
    } finally {
      exporting = false;
      activeExportRequestId = '';
      if (els.packExportBtn && prevExportLabel) {
        els.packExportBtn.textContent = prevExportLabel;
      }
      updateBadge();
    }
  }

  async function toggleDrawer() {
    if (!els.packDrawer || !els.packToggleBtn) {
      return;
    }
    const willOpen = els.packDrawer.classList.contains('hidden');
    els.packDrawer.classList.toggle('hidden', !willOpen);
    els.packToggleBtn.setAttribute('aria-expanded', String(willOpen));
    els.packToggleBtn.classList.toggle('is-active', willOpen);
    if (willOpen) {
      await refreshPack();
    } else {
      resetClearConfirm();
    }
  }

  function hasUrl(url) {
    return packItems.some((entry) => entry.url === url);
  }

  function getItems() {
    return packItems;
  }

  return {
    refreshPack,
    renderPackItems,
    addItem,
    removeItem,
    clearPack,
    resetClearConfirm,
    exportPack,
    toggleDrawer,
    syncPresetOptionsVisibility,
    setCompanionAvailable,
    getExportOptions,
    hasUrl,
    getItems
  };
}
