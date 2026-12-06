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

import { DEFAULT_FILENAMES, LIGHTBOX_BG_MODES, LIMITS } from '../config/constants.js';
import { isSvgDataUrl } from '../shared/media_classifier.js';
import {
  convertSvgToCurrentColor,
  extractSvgPalette,
  replaceSvgColor
} from '../shared/svg_utils.js';
import { resolveSvgMarkup } from './media_card.js';
import { getLeafFileName, localizeError } from './popup_helpers.js';

/**
 * Creates a controller managing the popup modal Lightbox Pro preview and SVG recoloring.
 * @param {object} deps
 * @returns {{
 *   applyLightboxBg: (mode: string) => void,
 *   applyRecoloredSvgToLightbox: (updatedSvg: string) => void,
 *   renderLightboxPalette: (svgMarkup: string) => void,
 *   copyLightboxContent: () => Promise<void>,
 *   showLightboxStatus: (text: string, isError?: boolean) => void,
 *   openLightbox: (entry: object) => void,
 *   closeLightbox: () => void,
 *   bindLightboxEvents: (onDownloadEntry: (entry: object) => void) => void
 * }}
 */
export function createLightboxController({
  doc,
  els,
  state,
  translateFn,
  setStatusBanner,
  writeClipboardFn
}) {
  let copyResetTimer = null;

  /**
   * Writes a message to the live status line inside the lightbox panel (the global status
   * banner sits under the lightbox backdrop and cannot be seen while the modal is open).
   * @param {string} text
   * @param {boolean} [isError=false]
   */
  function showLightboxStatus(text, isError = false) {
    if (!els.lightboxStatus) {
      return;
    }
    els.lightboxStatus.textContent = text || '';
    els.lightboxStatus.classList.toggle('hidden', !text);
    els.lightboxStatus.classList.toggle('is-error', Boolean(text) && isError);
  }

  function reportStatus(text, isError = false) {
    if (els.lightboxStatus) {
      showLightboxStatus(text, isError);
    } else {
      setStatusBanner(text, isError);
    }
  }

  function getCopyLabelKey(item) {
    return isSvgItemEntry(item) ? 'popup_lightbox_copy_svg' : 'popup_lightbox_copy_url';
  }

  function flashCopiedLabel(item) {
    if (!els.lightboxCopyBtn) {
      return;
    }
    els.lightboxCopyBtn.textContent = translateFn('popup_action_copied');
    els.lightboxCopyBtn.classList.add('is-copied');
    clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null;
      els.lightboxCopyBtn.textContent = translateFn(getCopyLabelKey(item));
      els.lightboxCopyBtn.classList.remove('is-copied');
    }, LIMITS.COPY_FEEDBACK_MS);
  }

  function resetCopyLabel() {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
    if (els.lightboxCopyBtn && els.lightboxCopyBtn.classList) {
      els.lightboxCopyBtn.classList.remove('is-copied');
    }
  }

  function applyLightboxBg(mode) {
    const safeMode = Object.values(LIGHTBOX_BG_MODES).includes(mode)
      ? mode
      : LIGHTBOX_BG_MODES.CHECKER;
    state.lightboxBg = safeMode;
    if (els.lightboxStage) {
      els.lightboxStage.classList.toggle('is-bg-checker', safeMode === LIGHTBOX_BG_MODES.CHECKER);
      els.lightboxStage.classList.toggle('is-bg-light', safeMode === LIGHTBOX_BG_MODES.LIGHT);
      els.lightboxStage.classList.toggle('is-bg-dark', safeMode === LIGHTBOX_BG_MODES.DARK);
    }
    const toggleActive = (btn, active) => {
      if (btn) {
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    };
    toggleActive(els.lightboxBgCheckerBtn, safeMode === LIGHTBOX_BG_MODES.CHECKER);
    toggleActive(els.lightboxBgLightBtn, safeMode === LIGHTBOX_BG_MODES.LIGHT);
    toggleActive(els.lightboxBgDarkBtn, safeMode === LIGHTBOX_BG_MODES.DARK);
  }

  function isSvgItemEntry(item) {
    return Boolean(
      item
      && (
        item.svgMarkup
        || (item.ext || '').toLowerCase() === DEFAULT_FILENAMES.SVG_EXT
        || isSvgDataUrl(item.url)
      )
    );
  }

  function renderLightboxPalette(svgMarkup) {
    if (!els.lightboxPaletteBar || !els.lightboxPaletteSwatches) {
      return;
    }
    const colors = svgMarkup ? extractSvgPalette(svgMarkup) : [];
    els.lightboxPaletteSwatches.replaceChildren();
    if (!svgMarkup || colors.length === 0) {
      els.lightboxPaletteBar.classList.add('hidden');
      return;
    }
    for (const color of colors) {
      const swatch = doc.createElement('label');
      swatch.className = 'lightbox-swatch-item';
      swatch.title = translateFn('popup_lightbox_recolor_title', [color]);

      const dot = doc.createElement('span');
      dot.className = 'lightbox-swatch-dot';
      if (dot.style) {
        dot.style.backgroundColor = color;
      }

      const code = doc.createElement('span');
      code.textContent = color;

      const input = doc.createElement('input');
      input.type = 'color';
      input.className = 'lightbox-swatch-input';
      input.setAttribute('aria-label', translateFn('popup_lightbox_recolor_title', [color]));
      if (/^#[0-9a-f]{6}$/i.test(color)) {
        input.value = color;
      }
      input.addEventListener('change', () => {
        if (!state.lightboxSvgMarkup || !input.value) {
          return;
        }
        const recolored = replaceSvgColor(state.lightboxSvgMarkup, color, input.value);
        applyRecoloredSvgToLightbox(recolored);
      });

      swatch.appendChild(dot);
      swatch.appendChild(code);
      swatch.appendChild(input);
      els.lightboxPaletteSwatches.appendChild(swatch);
    }
    if (els.lightboxCurrentColorBtn) {
      els.lightboxCurrentColorBtn.classList.toggle(
        'hidden',
        colors.every((c) => c === 'currentcolor')
      );
    }
    els.lightboxPaletteBar.classList.remove('hidden');
  }

  function updateResetColorsButton() {
    if (!els.lightboxResetColorsBtn) {
      return;
    }
    const entry = state.lightboxEntry;
    const isModified = Boolean(
      entry &&
      typeof entry._originalSvgMarkup === 'string' &&
      entry._originalSvgMarkup &&
      entry.item &&
      entry.item.svgMarkup !== entry._originalSvgMarkup
    );
    els.lightboxResetColorsBtn.classList.toggle('hidden', !isModified);
  }

  function applyRecoloredSvgToLightbox(updatedSvg) {
    if (!state.lightboxEntry || !state.lightboxEntry.item || !updatedSvg) {
      return;
    }
    if (typeof state.lightboxEntry._originalSvgMarkup !== 'string') {
      state.lightboxEntry._originalSvgMarkup = state.lightboxSvgMarkup || state.lightboxEntry.item.svgMarkup || '';
      state.lightboxEntry._originalUrl = state.lightboxEntry.item.url || '';
      state.lightboxEntry._originalSvgSymbolId = state.lightboxEntry.item.svgSymbolId || '';
    }
    state.lightboxSvgMarkup = updatedSvg;
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(updatedSvg)}`;
    state.lightboxEntry.item.svgMarkup = updatedSvg;
    state.lightboxEntry.item.svgSymbolId = '';
    state.lightboxEntry.recoloredSvgUrl = dataUrl;
    state.lightboxEntry._recoloredSvgMarkup = updatedSvg;
    if (els.lightboxImg) {
      els.lightboxImg.src = dataUrl;
    }
    if (state.lightboxEntry.thumbEl) {
      const thumbImg = state.lightboxEntry.thumbEl.tagName === 'IMG'
        ? state.lightboxEntry.thumbEl
        : (typeof state.lightboxEntry.thumbEl.querySelector === 'function'
          ? state.lightboxEntry.thumbEl.querySelector('img')
          : null);
      if (thumbImg) {
        thumbImg.src = dataUrl;
      }
    }
    renderLightboxPalette(updatedSvg);
    updateResetColorsButton();
  }

  function resetLightboxSvgColors() {
    const entry = state.lightboxEntry;
    if (!entry || !entry.item || typeof entry._originalSvgMarkup !== 'string') {
      return;
    }
    entry.item.svgMarkup = entry._originalSvgMarkup;
    entry.item.svgSymbolId = entry._originalSvgSymbolId || '';
    entry.recoloredSvgUrl = '';
    entry._recoloredSvgMarkup = '';
    const originalUrl = entry._originalUrl || entry.item.url || '';
    state.lightboxSvgMarkup = entry._originalSvgMarkup;
    if (els.lightboxImg) {
      els.lightboxImg.src = originalUrl;
    }
    if (entry.thumbEl) {
      const thumbImg = entry.thumbEl.tagName === 'IMG'
        ? entry.thumbEl
        : (typeof entry.thumbEl.querySelector === 'function'
          ? entry.thumbEl.querySelector('img')
          : null);
      if (thumbImg) {
        thumbImg.src = originalUrl;
      }
    }
    renderLightboxPalette(entry._originalSvgMarkup);
    updateResetColorsButton();
  }

  async function copyLightboxContent() {
    if (!state.lightboxEntry || !state.lightboxEntry.item) {
      return;
    }
    const { item } = state.lightboxEntry;
    const isSvgItem = isSvgItemEntry(item);
    let payloadText = item.url || '';
    if (isSvgItem) {
      try {
        payloadText = state.lightboxSvgMarkup || (await resolveSvgMarkup(item)) || payloadText;
      } catch {
        payloadText = item.url || '';
      }
    }
    const writeFn = writeClipboardFn
      || (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
        ? (text) => navigator.clipboard.writeText(text)
        : null);
    if (!payloadText) {
      return;
    }
    if (!writeFn) {
      reportStatus(translateFn('popup_error_clipboard'), true);
      return;
    }
    try {
      await writeFn(payloadText);
      flashCopiedLabel(item);
      reportStatus(translateFn('popup_action_copied'));
    } catch {
      reportStatus(translateFn('popup_error_clipboard'), true);
    }
  }

  let lastFocusedEl = null;

  function openLightbox(entry) {
    if (!entry || !entry.item || !els.imageLightbox || !els.lightboxImg) {
      return;
    }
    if (!lastFocusedEl && doc && doc.activeElement && typeof doc.activeElement.focus === 'function') {
      lastFocusedEl = doc.activeElement;
    }
    const { item } = entry;
    state.lightboxEntry = entry;
    state.lightboxSvgMarkup = '';
    els.lightboxImg.src = entry.recoloredSvgUrl || item.url || '';
    const displayName = getLeafFileName(item.suggestedFilename);
    els.lightboxImg.alt = displayName;
    if (els.lightboxTitle) {
      els.lightboxTitle.textContent = displayName || item.url || '';
    }
    resetCopyLabel();
    showLightboxStatus('');
    if (els.lightboxMeta) {
      const parts = [];
      if (item.width && item.height) {
        parts.push(translateFn('popup_lightbox_dimensions', [String(item.width), String(item.height)]));
      }
      if (item.ext) {
        parts.push(String(item.ext).toUpperCase());
      }
      els.lightboxMeta.textContent = parts.join(' - ');
      els.lightboxMeta.classList.toggle('hidden', parts.length === 0);
    }
    const isSvgItem = isSvgItemEntry(item);
    if (els.lightboxCopyBtn) {
      els.lightboxCopyBtn.textContent = translateFn(getCopyLabelKey(item));
    }
    renderLightboxPalette('');
    if (isSvgItem) {
      if (item.svgMarkup) {
        state.lightboxSvgMarkup = item.svgMarkup;
        renderLightboxPalette(item.svgMarkup);
      } else {
        resolveSvgMarkup(item)
          .then((markup) => {
            if (state.lightboxEntry === entry && markup) {
              state.lightboxSvgMarkup = markup;
              renderLightboxPalette(markup);
            }
          })
          .catch((err) => {
            // Without markup the palette stays hidden; say why instead of failing silently.
            if (state.lightboxEntry === entry) {
              reportStatus(localizeError(err && err.message, translateFn), true);
            }
          });
      }
    }
    applyLightboxBg(state.lightboxBg);
    updateResetColorsButton();
    els.imageLightbox.classList.remove('hidden');
    if (els.lightboxCloseBtn && typeof els.lightboxCloseBtn.focus === 'function') {
      els.lightboxCloseBtn.focus();
    }
  }

  function closeLightbox() {
    if (!els.imageLightbox) {
      return;
    }
    state.lightboxEntry = null;
    state.lightboxSvgMarkup = '';
    resetCopyLabel();
    showLightboxStatus('');
    renderLightboxPalette('');
    els.imageLightbox.classList.add('hidden');
    if (els.lightboxImg) {
      els.lightboxImg.src = '';
    }
    const returnFocus = lastFocusedEl;
    lastFocusedEl = null;
    if (returnFocus && typeof returnFocus.focus === 'function') {
      returnFocus.focus();
    }
  }

  function trapLightboxFocus(event) {
    if (
      !event ||
      event.key !== 'Tab' ||
      !els.imageLightbox ||
      els.imageLightbox.classList.contains('hidden') ||
      typeof els.imageLightbox.querySelectorAll !== 'function'
    ) {
      return;
    }
    const focusables = Array.from(
      els.imageLightbox.querySelectorAll('button:not([disabled]):not(.hidden), input:not([disabled]):not(.hidden)')
    ).filter((el) => !el.closest || !el.closest('.hidden'));
    if (focusables.length === 0) {
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && doc.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && doc.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function bindLightboxEvents(onDownloadEntry) {
    if (els.imageLightbox) {
      els.imageLightbox.addEventListener('keydown', trapLightboxFocus);
    }
    if (els.lightboxCloseBtn) {
      els.lightboxCloseBtn.addEventListener('click', closeLightbox);
    }
    if (els.lightboxBackdrop) {
      els.lightboxBackdrop.addEventListener('click', closeLightbox);
    }
    if (els.lightboxBgCheckerBtn) {
      els.lightboxBgCheckerBtn.addEventListener('click', () => applyLightboxBg(LIGHTBOX_BG_MODES.CHECKER));
    }
    if (els.lightboxBgLightBtn) {
      els.lightboxBgLightBtn.addEventListener('click', () => applyLightboxBg(LIGHTBOX_BG_MODES.LIGHT));
    }
    if (els.lightboxBgDarkBtn) {
      els.lightboxBgDarkBtn.addEventListener('click', () => applyLightboxBg(LIGHTBOX_BG_MODES.DARK));
    }
    if (els.lightboxCopyBtn) {
      els.lightboxCopyBtn.addEventListener('click', copyLightboxContent);
    }
    if (els.lightboxCurrentColorBtn) {
      els.lightboxCurrentColorBtn.addEventListener('click', () => {
        if (!state.lightboxSvgMarkup) {
          return;
        }
        applyRecoloredSvgToLightbox(convertSvgToCurrentColor(state.lightboxSvgMarkup));
      });
    }
    if (els.lightboxResetColorsBtn) {
      els.lightboxResetColorsBtn.addEventListener('click', resetLightboxSvgColors);
    }
    if (els.lightboxDownloadBtn) {
      els.lightboxDownloadBtn.addEventListener('click', () => {
        if (state.lightboxEntry) {
          onDownloadEntry(state.lightboxEntry);
        }
      });
    }
  }

  return {
    applyLightboxBg,
    applyRecoloredSvgToLightbox,
    renderLightboxPalette,
    copyLightboxContent,
    showLightboxStatus,
    openLightbox,
    closeLightbox,
    bindLightboxEvents
  };
}
