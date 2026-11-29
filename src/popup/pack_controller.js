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

import { ANIMATED_EXPORT_PRESETS, MESSAGE_TYPES } from '../config/constants.js';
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
    if (els.packClearBtn) {
      els.packClearBtn.disabled = packItems.length === 0 || exporting;
    }
    if (els.packExportBtn) {
      els.packExportBtn.disabled = packItems.length === 0 || exporting;
    }
  }

  function renderPackItems(items) {
    packItems = Array.isArray(items) ? items : [];
    updateBadge();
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

      const info = doc.createElement('div');
      info.className = 'history-item-info';

      const nameEl = doc.createElement('span');
      nameEl.className = 'history-item-name';
      nameEl.textContent = formatPackItemLabel(item);
      nameEl.title = item.url || '';

      const metaEl = doc.createElement('span');
      metaEl.className = 'history-item-status';
      metaEl.textContent = (item.ext || item.type || '').toUpperCase();

      info.appendChild(nameEl);
      info.appendChild(metaEl);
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

  async function clearPack() {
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
    if (exporting || packItems.length === 0) {
      return;
    }
    const presetId = (els.packPresetSelect && els.packPresetSelect.value)
      || ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER;
    exporting = true;
    updateBadge();
    setStatusBanner(translateFn('popup_pack_status_exporting'));
    try {
      const response = await sendMessage({
        type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
        payload: {
          items: packItems,
          presetId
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
    exportPack,
    toggleDrawer,
    hasUrl,
    getItems
  };
}
