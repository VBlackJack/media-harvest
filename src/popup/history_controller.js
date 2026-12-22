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

import { DOWNLOAD_STATES, LIMITS, MESSAGE_TYPES } from '../config/constants.js';
import { isAriaDisabled, localizeError, setAriaDisabled } from './popup_helpers.js';

const ARIA_DISABLED_ATTR = 'aria-disabled';
const ARIA_TRUE = 'true';

/** Several state changes arriving together redraw the open drawer once. */
export const HISTORY_REFRESH_COALESCE_MS = 150;

/**
 * Chooses the status line of a history entry. Entries written before states existed only have `ok`.
 * @param {object} entry
 * @param {(key: string, subs?: string[]) => string} translateFn
 * @returns {{ tone: string, text: string }}
 */
function describeHistoryStatus(entry, translateFn) {
  if (entry.state === DOWNLOAD_STATES.IN_PROGRESS) {
    return { tone: '', text: translateFn('popup_history_status_in_progress') };
  }
  if (entry.state === DOWNLOAD_STATES.UNKNOWN) {
    return { tone: '', text: translateFn('popup_history_status_unknown') };
  }
  const done = entry.state ? entry.state === DOWNLOAD_STATES.COMPLETE : Boolean(entry.ok);
  if (done) {
    return { tone: 'is-done', text: translateFn('popup_history_status_done') };
  }
  return {
    tone: 'is-error',
    text: entry.error
      ? translateFn('popup_history_status_error_detail', [localizeError(entry.error, translateFn)])
      : translateFn('popup_history_status_error')
  };
}

/**
 * Extracts compact display basename from a saved download filename path.
 * @param {string} filename
 * @param {string} url
 * @returns {string}
 */
function formatHistoryLabel(filename, url) {
  if (typeof filename === 'string' && filename.trim()) {
    const clean = filename.replace(/\\/g, '/');
    const parts = clean.split('/').filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  if (typeof url === 'string' && url) {
    try {
      const parsed = new URL(url);
      const tail = parsed.pathname.split('/').filter(Boolean).pop();
      return tail || parsed.hostname;
    } catch {
      return url.slice(0, 48);
    }
  }
  return '';
}

/**
 * Creates the popup recent download history drawer controller.
 * @param {{
 *   doc: Document,
 *   els: object,
 *   sendMessage: (msg: object) => Promise<any>,
 *   translateFn: (key: string, subs?: string[]) => string,
 *   setStatusBanner: (msg: string, isError?: boolean) => void
 * }} deps
 * @returns {object}
 */
export function createHistoryController({ doc, els, sendMessage, translateFn, setStatusBanner }) {
  /** Row buttons mapped to their entry key, url and kind, so focus survives a full re-render. */
  const retryButtonKeys = new WeakMap();
  /** Entry keys whose retry is in flight; guards double submits across re-renders. */
  const retryInFlightKeys = new Set();
  /** Currently rendered retry button per entry key, so the in-flight mark can be cleared after a re-render. */
  const visibleRetryButtons = new Map();
  let queuedRefresh = null;

  /**
   * Stable identity of a history entry across refreshes.
   * @param {object} entry
   * @returns {string}
   */
  function historyEntryKey(entry) {
    return String(entry && (entry.id || entry.url) || '');
  }

  /**
   * Builds the button revealing a completed download in its folder. The entry id is sent, not the
   * download id, which Firefox reuses after a restart.
   * @param {object} entry
   * @param {string} name
   * @returns {HTMLElement}
   */
  function createShowButton(entry, name) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-compact history-show-btn';
    button.textContent = translateFn('popup_history_show');
    button.setAttribute('aria-label', translateFn('popup_history_show_named', [name]));
    button.addEventListener('click', async () => {
      try {
        const response = await sendMessage({ type: MESSAGE_TYPES.SHOW_DOWNLOAD, historyId: entry.id });
        if (!response || !response.ok) {
          setStatusBanner(localizeError(response && response.error, translateFn), true);
        }
      } catch (err) {
        setStatusBanner(localizeError(err && err.message, translateFn), true);
      }
    });
    retryButtonKeys.set(button, { key: historyEntryKey(entry), url: entry.url, kind: 'show' });
    return button;
  }

  /**
   * Renders the given history entries inside the drawer list.
   * @param {Array<object>} entries
   */
  function renderHistoryEntries(entries) {
    if (!els.historyList || !els.historyEmpty) {
      return;
    }
    const activeEl = doc && doc.activeElement;
    const focused = activeEl && retryButtonKeys.has(activeEl) ? retryButtonKeys.get(activeEl) : null;
    const focusedKey = focused ? focused.key : null;
    let restoreTarget = null;
    let sameEntryTarget = null;
    // A retried download is recorded under a new id, so the first same-url button is the fallback match.
    let sameUrlTarget = null;
    visibleRetryButtons.clear();
    if (typeof els.historyList.replaceChildren === 'function') {
      els.historyList.replaceChildren();
    } else {
      while (els.historyList.firstChild) {
        els.historyList.removeChild(els.historyList.firstChild);
      }
    }
    const list = Array.isArray(entries) ? entries : [];
    els.historyEmpty.classList.toggle('hidden', list.length > 0);
    if (els.historyClearBtn) {
      // aria-disabled (not disabled): the focused Clear button must keep keyboard focus after a clear.
      setAriaDisabled(els.historyClearBtn, list.length === 0);
    }

    for (const entry of list) {
      const li = doc.createElement('li');
      li.className = 'history-item';

      const info = doc.createElement('div');
      info.className = 'history-item-info';

      const nameEl = doc.createElement('span');
      nameEl.className = 'history-item-name';
      nameEl.textContent = formatHistoryLabel(entry.filename, entry.url);
      nameEl.title = entry.filename || entry.url || '';

      const status = describeHistoryStatus(entry, translateFn);
      const statusEl = doc.createElement('span');
      statusEl.className = `history-item-status ${status.tone}`.trim();
      statusEl.textContent = status.text;

      info.appendChild(nameEl);
      info.appendChild(statusEl);
      li.appendChild(info);

      if (entry.url && !entry.isMse) {
        const retryBtn = doc.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-secondary btn-compact history-retry-btn';
        retryBtn.textContent = translateFn('popup_history_retry');
        const entryKey = historyEntryKey(entry);
        if (retryInFlightKeys.has(entryKey)) {
          retryBtn.setAttribute(ARIA_DISABLED_ATTR, ARIA_TRUE);
        }
        retryBtn.addEventListener('click', async () => {
          if (retryInFlightKeys.has(entryKey)) {
            return;
          }
          retryInFlightKeys.add(entryKey);
          // aria-disabled (not disabled) keeps the button focusable so keyboard focus survives the retry.
          retryBtn.setAttribute(ARIA_DISABLED_ATTR, ARIA_TRUE);
          try {
            // Without these the retry would save the original bytes under the converted name.
            const replayed = {};
            for (const field of ['convertTo', 'rasterSizePx', 'svgSymbolId', 'tabId']) {
              if (entry[field] !== undefined && entry[field] !== '') {
                replayed[field] = entry[field];
              }
            }
            const response = await sendMessage({
              type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
              payload: {
                url: entry.url,
                playlistUrl: entry.playlistUrl || entry.url,
                audioUrl: entry.audioUrl || '',
                referer: entry.referer || '',
                filename: entry.filename || '',
                isStream: Boolean(entry.isStream),
                audioOnly: Boolean(entry.audioOnly),
                qualityPreference: entry.qualityPreference || '',
                mediaType: entry.mediaType || '',
                downloadCategory: entry.downloadCategory || '',
                ...replayed,
                requestId: `retry_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
              }
            });
            if (!response || !response.ok) {
              setStatusBanner(localizeError(response && response.error, translateFn), true);
            } else {
              setStatusBanner(translateFn('popup_status_download_started'));
            }
          } catch (err) {
            setStatusBanner(localizeError(err && err.message, translateFn), true);
          } finally {
            try {
              await refreshHistory();
            } finally {
              retryInFlightKeys.delete(entryKey);
              const visibleBtn = visibleRetryButtons.get(entryKey);
              if (visibleBtn) {
                visibleBtn.removeAttribute(ARIA_DISABLED_ATTR);
              }
            }
          }
        });
        li.appendChild(retryBtn);
        retryButtonKeys.set(retryBtn, { key: entryKey, url: entry.url, kind: 'retry' });
        visibleRetryButtons.set(entryKey, retryBtn);
        if (focusedKey !== null && entryKey === focusedKey) {
          sameEntryTarget = retryBtn;
          if (focused.kind === 'retry') {
            restoreTarget = retryBtn;
          }
        } else if (focused && !sameUrlTarget && entry.url === focused.url) {
          sameUrlTarget = retryBtn;
        }
      }

      if (entry.state === DOWNLOAD_STATES.COMPLETE && typeof entry.downloadId === 'number') {
        const showBtn = createShowButton(entry, nameEl.textContent);
        li.appendChild(showBtn);
        if (focused && focused.kind === 'show' && historyEntryKey(entry) === focusedKey) {
          restoreTarget = showBtn;
        }
      }

      els.historyList.appendChild(li);
    }
    if (focusedKey !== null) {
      // The entry may be gone (or no longer retryable): fall back to a control that always exists.
      const target = restoreTarget || sameEntryTarget || sameUrlTarget || els.historyToggleBtn;
      if (target && typeof target.focus === 'function') {
        target.focus();
      }
    }
  }

  /**
   * Fetches and renders recorded recent downloads from the service worker.
   * @returns {Promise<void>}
   */
  async function refreshHistory() {
    if (!els.historyDrawer) {
      return;
    }
    try {
      const response = await sendMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
      if (!response || !response.ok) {
        throw new Error('HISTORY_LOAD_FAILED');
      }
      renderHistoryEntries(response.history);
    } catch {
      // An empty list would read as "no history"; tell the user the load failed instead.
      renderHistoryEntries([]);
      setStatusBanner(translateFn('popup_error_history_load'), true);
    }
  }

  /**
   * Redraws the open drawer shortly, once for any number of calls made meanwhile.
   * @returns {Promise<void>}
   */
  function scheduleRefresh() {
    if (!els.historyDrawer || els.historyDrawer.classList.contains('hidden')) {
      return Promise.resolve();
    }
    if (!queuedRefresh) {
      queuedRefresh = new Promise((resolve) => setTimeout(resolve, HISTORY_REFRESH_COALESCE_MS))
        .then(() => {
          queuedRefresh = null;
          return refreshHistory();
        });
    }
    return queuedRefresh;
  }

  let pendingClearConfirm = false;

  let clearConfirmTimer = null;

  function resetClearConfirm({ keepBanner = false } = {}) {
    const hadArmedBanner = pendingClearConfirm && !keepBanner;
    pendingClearConfirm = false;
    if (clearConfirmTimer !== null) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    if (els.historyClearBtn) {
      els.historyClearBtn.textContent = translateFn('popup_history_clear');
      els.historyClearBtn.classList.remove('btn-danger');
    }
    // Drop the "click again" prompt only when it is still the banner on screen.
    if (hadArmedBanner && els.statusBanner
      && els.statusBanner.textContent === translateFn('popup_status_confirm_clear')) {
      setStatusBanner('');
    }
  }

  /**
   * Binds drawer toggle and clear button events.
   */
  function bindHistoryEvents() {
    if (els.historyToggleBtn && els.historyDrawer) {
      els.historyToggleBtn.addEventListener('click', async () => {
        const isHidden = els.historyDrawer.classList.toggle('hidden');
        els.historyToggleBtn.setAttribute('aria-expanded', String(!isHidden));
        els.historyToggleBtn.classList.toggle('is-active', !isHidden);
        if (isHidden) {
          resetClearConfirm();
        } else {
          await refreshHistory();
        }
      });
    }
    if (els.historyClearBtn) {
      els.historyClearBtn.addEventListener('click', async () => {
        if (isAriaDisabled(els.historyClearBtn)) {
          return;
        }
        if (!pendingClearConfirm) {
          pendingClearConfirm = true;
          els.historyClearBtn.textContent = translateFn('popup_confirm_clear_action');
          els.historyClearBtn.classList.add('btn-danger');
          setStatusBanner(translateFn('popup_status_confirm_clear'));
          // An armed confirmation must not wait forever for a second click.
          clearConfirmTimer = setTimeout(resetClearConfirm, LIMITS.CLEAR_CONFIRM_TIMEOUT_MS);
          if (clearConfirmTimer && typeof clearConfirmTimer.unref === 'function') {
            clearConfirmTimer.unref();
          }
          return;
        }
        resetClearConfirm({ keepBanner: true });
        try {
          const res = await sendMessage({ type: MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY });
          if (res && res.ok === false) {
            setStatusBanner(translateFn('popup_history_clear_failed'), true);
            return;
          }
          renderHistoryEntries([]);
          setStatusBanner(translateFn('popup_history_cleared'));
        } catch {
          // Keep existing entries visible on failure, and say so.
          setStatusBanner(translateFn('popup_history_clear_failed'), true);
        }
      });
    }
  }

  return {
    renderHistoryEntries,
    refreshHistory,
    scheduleRefresh,
    bindHistoryEvents,
    resetClearConfirm
  };
}
