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

(() => {
  if (typeof globalThis === 'undefined' || globalThis.__mediaHarvestOverlayCommon) {
    return;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SECONDS_PER_MINUTE = 60;
  const SECONDS_PER_HOUR = 3600;
  const CLOCK_FIELD_WIDTH = 2;
  // dom_scanner.js skips anything under this attribute, so our own icons are never listed as page media
  const OVERLAY_UI_ATTR = 'data-media-harvest-ui';
  // How long a started download may stay silent before the button goes back to its idle label
  const STATE_WAIT_MS = 30000;
  const MAX_TRACKED_DOWNLOADS = 20;
  // Local copies of MESSAGE_TYPES, DOWNLOAD_STATES and DOWNLOAD_ERROR_CODES (content scripts cannot import)
  const STATE_MESSAGE_TYPE = 'DOWNLOAD_STATE_CHANGED';
  const STATE_IN_PROGRESS = 'in_progress';
  const TERMINAL_STATES = new Set(['complete', 'interrupted', 'cancelled']);
  const DOWNLOAD_ERROR_TOOLTIP_KEYS = new Map([
    ['DOWNLOAD_FORBIDDEN', 'popup_error_download_forbidden'],
    ['DOWNLOAD_NETWORK_ERROR', 'popup_error_download_network'],
    ['DOWNLOAD_SERVER_ERROR', 'popup_error_download_server'],
    ['DOWNLOAD_DISK_ERROR', 'popup_error_download_disk']
  ]);
  // A video this many times larger than a silent choice outranks it: a preview or a thumbnail is at most
  // half as wide and half as high as the video beside it
  const PREVIEW_AREA_RATIO = 4;
  // Order of preference among videos nobody is listening to
  const SILENT_TIERS = Object.freeze({
    PLAYING: 1,
    STARTED: 2,
    FINISHED: 3,
    PLAYING_ANIMATION: 4,
    UNTOUCHED: 5
  });
  const openMenus = new Set();
  let globalDismissBound = false;

  /**
   * Translates an extension i18n message key safely in content script contexts.
   * @param {string} key
   * @param {string[]} [subs]
   * @returns {string}
   */
  function msg(key, subs) {
    try {
      if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
        const val = chrome.i18n.getMessage(key, subs);
        if (val) {
          return val;
        }
      }
    } catch {
      // Ignore invalidated extension context errors
    }
    return key;
  }

  /**
   * Maps internal error codes to localized overlay button labels consistently across overlays.
   * @param {string} errorCode
   * @param {(key: string, subs?: string[]) => string} [translateFn=msg]
   * @returns {string}
   */
  function formatOverlayError(errorCode, translateFn = msg) {
    switch (errorCode) {
      case 'PLAY_FIRST':
      case 'MSE_NOT_FOUND':
        return translateFn('x_btn_play_first');
      case 'ENCRYPTED_STREAM':
      case 'DRM_PROTECTED':
        return translateFn('x_btn_encrypted');
      case 'STREAM_TOO_LARGE':
      case 'MSE_BUFFER_LIMIT':
        return translateFn('x_btn_too_large');
      case 'FETCH_TIMEOUT':
      case 'MSE_TIMEOUT':
        return translateFn('x_btn_timeout');
      case 'DOWNLOAD_CANCELLED':
        return translateFn('x_btn_cancelled');
      case 'NO_AUDIO_TRACK':
        return translateFn('popup_error_no_audio_track');
      case 'ANIMATED_SOURCE_UNAVAILABLE':
        return translateFn('x_btn_animated_unavailable');
      default:
        return translateFn('x_btn_error');
    }
  }

  /**
   * Returns the tooltip of a failed download: the real reason when one is known, else the button label.
   * @param {string} errorCode
   * @param {(key: string, subs?: string[]) => string} [translateFn=msg]
   * @returns {string}
   */
  function formatOverlayErrorTooltip(errorCode, translateFn = msg) {
    const key = DOWNLOAD_ERROR_TOOLTIP_KEYS.get(errorCode);
    return key ? translateFn(key) : formatOverlayError(errorCode, translateFn);
  }

  /**
   * Follows each button's download from the click to its end state. A state message may arrive before
   * the response of the click, so it is kept until the response confirms the start.
   * @returns {{
   *   begin: (button: Element, requestId: string, view: object) => void,
   *   started: (requestId: string, note: string) => boolean,
   *   receive: (message: object) => boolean,
   *   drop: (button: Element) => void,
   *   clear: () => void
   * }} view callbacks: started(), idle(), done(note), failed(errorCode), cancelled()
   */
  function createDownloadTracker() {
    const entries = new Map();
    const requestIds = new WeakMap();

    function forget(requestId) {
      const entry = entries.get(requestId);
      if (!entry) {
        return;
      }
      clearTimeout(entry.timer);
      entries.delete(requestId);
      requestIds.delete(entry.button);
    }

    function apply(requestId, entry, { state, error }) {
      clearTimeout(entry.timer);
      if (state === STATE_IN_PROGRESS) {
        entry.view.started();
        return;
      }
      forget(requestId);
      if (state === 'complete') {
        entry.view.done(entry.note);
      } else if (state === 'interrupted') {
        entry.view.failed(error || '');
      } else {
        entry.view.cancelled();
      }
    }

    return Object.freeze({
      begin(button, requestId, view) {
        forget(requestIds.get(button));
        while (entries.size >= MAX_TRACKED_DOWNLOADS) {
          const [oldestId, oldest] = entries.entries().next().value;
          if (oldest.confirmed) {
            oldest.view.idle();
          }
          forget(oldestId);
        }
        entries.set(requestId, { button, view, note: '', confirmed: false, pending: null, timer: null });
        requestIds.set(button, requestId);
      },

      started(requestId, note) {
        const entry = entries.get(requestId);
        if (!entry) {
          return false;
        }
        entry.confirmed = true;
        entry.note = note;
        entry.view.started();
        if (entry.pending) {
          apply(requestId, entry, entry.pending);
        } else {
          // The entry stays: a late end state is still shown after the label went back to idle
          entry.timer = setTimeout(() => entry.view.idle(), STATE_WAIT_MS);
        }
        return true;
      },

      receive(message) {
        if (!message || message.type !== STATE_MESSAGE_TYPE) {
          return false;
        }
        const entry = entries.get(message.requestId);
        const { state, error } = message;
        if (!entry || (state !== STATE_IN_PROGRESS && !TERMINAL_STATES.has(state))) {
          return false;
        }
        if (entry.confirmed) {
          apply(message.requestId, entry, { state, error });
        } else if (!entry.pending || TERMINAL_STATES.has(state)) {
          entry.pending = { state, error };
        }
        return true;
      },

      drop(button) {
        forget(requestIds.get(button));
      },

      clear() {
        for (const requestId of Array.from(entries.keys())) {
          forget(requestId);
        }
      }
    });
  }

  /**
   * Formats a duration in seconds as m:ss, or h:mm:ss from one hour on.
   * @param {number} totalSec
   * @returns {string}
   */
  function formatClock(totalSec) {
    const whole = Math.round(totalSec);
    const hours = Math.floor(whole / SECONDS_PER_HOUR);
    const minutes = Math.floor((whole % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
    const seconds = whole % SECONDS_PER_MINUTE;
    const pad = (n) => String(n).padStart(CLOCK_FIELD_WIDTH, '0');
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
  }

  /**
   * Builds the note shown with a successful download that is incomplete: a stream saved only in part, or
   * periods left out for an incompatible encoding. Returns an empty string when the file is complete.
   * @param {{ segmentsTruncated?: unknown, excludedDurationSec?: unknown } | null | undefined} response
   * @param {(key: string, subs?: string[]) => string} [translateFn=msg]
   * @returns {string}
   */
  function formatCompletionNote(response, translateFn = msg) {
    if (!response || typeof response !== 'object') {
      return '';
    }
    if (response.segmentsTruncated === true) {
      return translateFn('overlay_note_stream_truncated');
    }
    const excluded = response.excludedDurationSec;
    if (typeof excluded === 'number' && Number.isFinite(excluded) && excluded > 0) {
      return translateFn('popup_status_periods_excluded', [formatClock(excluded)]);
    }
    return '';
  }

  /**
   * Returns the viewport size, or zeros where there is no window.
   * @returns {{ width: number, height: number }}
   */
  function readViewport() {
    const view = typeof window !== 'undefined' ? window : null;
    return { width: (view && view.innerWidth) || 0, height: (view && view.innerHeight) || 0 };
  }

  /**
   * @param {Element} element
   * @param {{ width: number, height: number }} viewport
   * @returns {number} area of the element's rectangle that lies inside the viewport
   */
  function visibleArea(element, viewport) {
    if (typeof element.getBoundingClientRect !== 'function') {
      return 0;
    }
    const rect = element.getBoundingClientRect();
    const left = rect.left || 0;
    const top = rect.top || 0;
    const width = Math.min(left + (rect.width || 0), viewport.width) - Math.max(left, 0);
    const height = Math.min(top + (rect.height || 0), viewport.height) - Math.max(top, 0);
    return width > 0 && height > 0 ? width * height : 0;
  }

  /**
   * @param {{ visible: number, box: number }[]} candidates
   * @param {'visible' | 'box'} [measure]
   * @returns {object | undefined} the largest one, the first among equals
   */
  function largestCandidate(candidates, measure = 'visible') {
    return candidates.reduce((best, item) => (item[measure] > best[measure] ? item : best), candidates[0]);
  }

  /**
   * @param {Element} element
   * @returns {number} area of the element's whole rectangle, on screen or not
   */
  function boxArea(element) {
    if (typeof element.getBoundingClientRect !== 'function') {
      return 0;
    }
    const rect = element.getBoundingClientRect();
    return (rect.width || 0) * (rect.height || 0);
  }

  /**
   * Ranks a candidate that nobody is listening to: the lower the tier, the likelier it is the one watched.
   * @param {{ element: Element, playing: boolean }} candidate
   * @param {(element: Element) => boolean} isAnimatedImage
   * @returns {number}
   */
  function silentTier({ element, playing }, isAnimatedImage) {
    if (playing) {
      // An animated image plays by itself, so playing says nothing about what the user watches
      return isAnimatedImage(element) ? SILENT_TIERS.PLAYING_ANIMATION : SILENT_TIERS.PLAYING;
    }
    if (element.ended) {
      return SILENT_TIERS.FINISHED;
    }
    return element.currentTime > 0 ? SILENT_TIERS.STARTED : SILENT_TIERS.UNTOUCHED;
  }

  /**
   * Chooses the media a shared button stands for. The picture in picture one is the user's own choice.
   * Else, among those on screen when any is: the largest one playing with sound; else the best silent
   * tier, then the largest visible area, then the first, unless another is so much larger that the
   * chosen one can only be its preview or thumbnail.
   * @param {Element[]} elements
   * @param {{ width: number, height: number }} [viewport]
   * @param {{ isAnimatedImage?: (element: Element) => boolean }} [options]
   * @returns {Element | null}
   */
  function pickActiveElement(elements, viewport = readViewport(), { isAnimatedImage = () => false } = {}) {
    const floating = typeof document !== 'undefined' ? document.pictureInPictureElement : null;
    if (floating && elements.includes(floating)) {
      return floating;
    }
    const measured = elements.map((element) => ({
      element,
      visible: visibleArea(element, viewport),
      box: boxArea(element),
      // Strictly false: an image has no playback state and must not count as playing
      playing: element.paused === false && !element.ended
    }));
    const onScreen = measured.filter((item) => item.visible > 0);
    const candidates = onScreen.length > 0 ? onScreen : measured;
    // An animated image has no sound to be heard, whatever its mute flag says
    const audible = largestCandidate(candidates.filter((item) => item.playing
      && item.element.muted !== true && item.element.volume !== 0 && !isAnimatedImage(item.element)));
    if (audible) {
      return audible.element;
    }
    const tiers = candidates.map((item) => silentTier(item, isAnimatedImage));
    const best = Math.min(...tiers);
    const chosen = largestCandidate(candidates.filter((_, index) => tiers[index] === best));
    if (!chosen) {
      return null;
    }
    const dominant = largestCandidate(candidates.filter((item) => item !== chosen && item.box > 0
      && item.box >= chosen.box * PREVIEW_AREA_RATIO), 'box');
    return (dominant || chosen).element;
  }

  /**
   * Tags an overlay element with the browser UI language so assistive tech reads its text correctly.
   * @param {Element} element
   * @returns {Element}
   */
  function applyOverlayLang(element) {
    try {
      if (element && typeof element.setAttribute === 'function'
        && typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getUILanguage === 'function') {
        const lang = chrome.i18n.getUILanguage();
        if (lang) {
          element.setAttribute('lang', lang);
        }
      }
    } catch {
      // Ignore invalidated extension context errors
    }
    return element;
  }

  /**
   * Marks a root node injected by the extension. Never call it on a page element: the scanner would
   * then skip that element's own media too.
   * @param {Element} element
   * @returns {Element}
   */
  function markOverlayUi(element) {
    element.setAttribute(OVERLAY_UI_ATTR, 'true');
    return element;
  }

  /**
   * Creates a standard inline download SVG icon.
   * @param {number} [size=16]
   * @returns {SVGElement}
   */
  function createDownloadIcon(size = 16) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute(
      'd',
      'M12 3a1 1 0 0 1 1 1v9.59l2.3-2.3a1 1 0 1 1 1.4 1.42l-4 4a1 1 0 0 1-1.4 0l-4-4a1 1 0 1 1 1.4-1.42l2.3 2.3V4a1 1 0 0 1 1-1zm-7 15a1 1 0 0 1 1 1v1h12v-1a1 1 0 1 1 2 0v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1z'
    );
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
  }

  /**
   * Creates a compact downward chevron SVG icon for overlay quality menus.
   * @param {number} [size=12]
   * @returns {SVGElement}
   */
  function createChevronIcon(size = 12) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M7 10l5 5 5-5z');
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
  }

  function closeMenuEntry(entry, restoreFocus = false) {
    if (!entry) {
      return;
    }
    entry.qualityWrap.classList.remove(entry.openClass);
    entry.toggleBtn.setAttribute('aria-expanded', 'false');
    openMenus.delete(entry);
    if (restoreFocus && typeof entry.toggleBtn.focus === 'function') {
      entry.toggleBtn.focus();
    }
  }

  function closeAllMenus(exceptEntry = null, restoreFocus = false) {
    for (const entry of Array.from(openMenus)) {
      if (entry !== exceptEntry) {
        closeMenuEntry(entry, restoreFocus);
      }
    }
  }

  function ensureGlobalMenuDismissal() {
    if (globalDismissBound || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return;
    }
    globalDismissBound = true;
    document.addEventListener('click', (event) => {
      if (openMenus.size === 0) {
        return;
      }
      const target = event && event.target;
      for (const entry of Array.from(openMenus)) {
        if (!target || typeof entry.qualityWrap.contains !== 'function' || !entry.qualityWrap.contains(target)) {
          closeMenuEntry(entry, false);
        }
      }
    });
    document.addEventListener('keydown', (event) => {
      if (!event || event.key !== 'Escape' || openMenus.size === 0) {
        return;
      }
      closeAllMenus(null, true);
    });
  }

  /**
   * Attaches accessible toggle, outside-click dismissal, Escape, and Arrow-key navigation
   * to an overlay quality/audio menu.
   * @param {{ qualityWrap: HTMLElement, toggleBtn: HTMLButtonElement, menu: HTMLElement, openClass?: string }} params
   * @returns {{ close: (restoreFocus?: boolean) => void }}
   */
  function bindQualityMenu({ qualityWrap, toggleBtn, menu, openClass = 'mh-is-open' }) {
    ensureGlobalMenuDismissal();
    applyOverlayLang(qualityWrap);
    applyOverlayLang(toggleBtn);
    applyOverlayLang(menu);
    toggleBtn.setAttribute('aria-haspopup', 'menu');
    toggleBtn.setAttribute('aria-expanded', 'false');

    const entry = { qualityWrap, toggleBtn, menu, openClass };

    const getMenuItems = () => {
      if (typeof menu.querySelectorAll === 'function') {
        return Array.from(menu.querySelectorAll('[role="menuitem"]'));
      }
      return Array.isArray(menu.children) ? menu.children : [];
    };

    toggleBtn.addEventListener('click', (event) => {
      if (!event.isTrusted) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const willOpen = !qualityWrap.classList.contains(openClass);
      closeAllMenus(entry, false);
      const isOpen = qualityWrap.classList.toggle(openClass);
      toggleBtn.setAttribute('aria-expanded', String(isOpen));
      if (isOpen && willOpen) {
        openMenus.add(entry);
        const items = getMenuItems();
        if (items[0] && typeof items[0].focus === 'function') {
          items[0].focus();
        }
      } else {
        openMenus.delete(entry);
      }
    });

    if (typeof menu.addEventListener === 'function') {
      menu.addEventListener('keydown', (event) => {
        if (!event) {
          return;
        }
        const items = getMenuItems();
        if (items.length === 0) {
          return;
        }
        const currentIdx = items.indexOf(document.activeElement);
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          const next = items[(currentIdx + 1) % items.length];
          if (next && typeof next.focus === 'function') next.focus();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          const prev = items[(currentIdx - 1 + items.length) % items.length];
          if (prev && typeof prev.focus === 'function') prev.focus();
        } else if (event.key === 'Home') {
          event.preventDefault();
          if (items[0] && typeof items[0].focus === 'function') items[0].focus();
        } else if (event.key === 'End') {
          event.preventDefault();
          const last = items[items.length - 1];
          if (last && typeof last.focus === 'function') last.focus();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          closeMenuEntry(entry, true);
        }
      });
    }

    return {
      close: (restoreFocus = false) => closeMenuEntry(entry, restoreFocus)
    };
  }

  /**
   * Checks whether a page hostname is listed in user_settings.disabledOverlayHosts.
   * Matches exact hostname or subdomains (e.g. "youtube.com" matches "www.youtube.com").
   * @param {string} hostname
   * @param {object | null | undefined} settings
   * @returns {boolean}
   */
  function isHostDisabledInSettings(hostname, settings) {
    const list = settings && Array.isArray(settings.disabledOverlayHosts) ? settings.disabledOverlayHosts : [];
    if (list.length === 0 || typeof hostname !== 'string' || !hostname) {
      return false;
    }
    const cleanHost = hostname.trim().toLowerCase().replace(/^www\./, '');
    for (const rawRule of list) {
      if (typeof rawRule !== 'string') {
        continue;
      }
      const rule = rawRule.trim().toLowerCase().replace(/^www\./, '');
      if (rule && (cleanHost === rule || cleanHost.endsWith(`.${rule}`))) {
        return true;
      }
    }
    return false;
  }

  globalThis.__mediaHarvestOverlayCommon = Object.freeze({
    msg,
    formatOverlayError,
    formatCompletionNote,
    formatOverlayErrorTooltip,
    createDownloadTracker,
    createDownloadIcon,
    createChevronIcon,
    pickActiveElement,
    applyOverlayLang,
    markOverlayUi,
    bindQualityMenu,
    closeAllMenus,
    isHostDisabledInSettings
  });
})();
