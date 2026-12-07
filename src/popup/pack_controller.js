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
import { localizeError } from './popup_helpers.js';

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
      els.packClearBtn.disabled = packItems.length === 0 || exporting;
    }
    if (els.packExportBtn) {
      els.packExportBtn.disabled = packItems.length === 0 || exporting;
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

  function renderPackItems(items) {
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
      li.className = 'history-item pack-item';
      if (item.isMse) {
        // A captured stream is read from its tab at export time, so the row explains that dependency.
        li.title = translateFn('popup_pack_item_mse_hint');
      }

      const info = doc.createElement('div');
      info.className = 'history-item-info';

      const nameEl = doc.createElement('span');
      nameEl.className = 'history-item-name';
      nameEl.textContent = formatPackItemLabel(item);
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
        startInput.setAttribute('aria-label', translateFn('popup_pack_trim_start_title'));
        startInput.value = item.startSec > 0 ? String(item.startSec) : '';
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
        durInput.setAttribute('aria-label', translateFn('popup_pack_trim_duration_title'));
        durInput.value = item.durationSec > 0 ? String(item.durationSec) : '';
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
      removeBtn.addEventListener('click', () => removeItem(item.url));
      li.appendChild(removeBtn);

      els.packList.appendChild(li);
    }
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

  function resetClearConfirm() {
    pendingClearConfirm = false;
    if (clearConfirmTimer !== null) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    if (els.packClearBtn) {
      els.packClearBtn.textContent = translateFn('popup_pack_clear');
      els.packClearBtn.classList.remove('btn-danger');
    }
  }

  async function clearPack() {
    if (packItems.length === 0) {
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
    resetClearConfirm();
    try {
      const response = await sendMessage({ type: MESSAGE_TYPES.CLEAR_STICKER_PACK });
      if (response && response.ok) {
        renderPackItems([]);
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
        setStatusBanner(localizeError(response && response.error, translateFn), true);
        return;
      }
      setStatusBanner(translateFn('popup_pack_status_exported'));
    } catch (err) {
      setStatusBanner(localizeError(err && err.message, translateFn), true);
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
