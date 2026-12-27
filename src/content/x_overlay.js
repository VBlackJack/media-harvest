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
  const OVERLAY_CONFIG = Object.freeze({
    TWEET_SELECTOR: 'article[data-testid="tweet"]',
    VIDEO_SELECTOR: 'video',
    // One per photo or video of a post
    MEDIA_SLOT_SELECTOR: '[data-testid="tweetPhoto"]',
    ACTION_GROUP_SELECTOR: '[role="group"]',
    STATUS_LINK_SELECTOR: 'a[href*="/status/"]',
    BUTTON_ATTR: 'data-media-harvest-attached',
    BUTTON_CLASS: 'mh-x-download-btn',
    QUALITY_WRAP_CLASS: 'mh-x-quality-wrap',
    QUALITY_MENU_CLASS: 'mh-x-quality-menu',
    SETTINGS_KEY: 'user_settings',
    MEDIA_ID_PATTERN: /(?:ext_tw_video|amplify_video)(?:_thumb)?\/(\d+)\//i,
    GIF_MEDIA_ID_PATTERN: /tweet_video(?:_thumb)?\/([A-Za-z0-9_-]+)/i,
    STATUS_PATH_PATTERN: /\/([A-Za-z0-9_]+)\/status\/(\d+)/,
    MESSAGE_TYPE: 'DOWNLOAD_TWEET_VIDEO',
    CANCEL_MESSAGE_TYPE: 'CANCEL_DOWNLOAD',
    PROGRESS_MESSAGE_TYPE: 'DOWNLOAD_PROGRESS',
    DEBOUNCE_MS: 300,
    // Upper bound on how long continuous DOM mutations may postpone attachButtons.
    DEBOUNCE_MAX_WAIT_MS: 2000,
    RESET_DELAY_MS: 3000,
    ICON_SIZE_PX: 13,
    BEST_QUALITY: 'best'
  });

  const OVERLAY_COMMON = typeof globalThis !== 'undefined' && globalThis.__mediaHarvestOverlayCommon
    ? globalThis.__mediaHarvestOverlayCommon
    : null;
  const msg = OVERLAY_COMMON ? OVERLAY_COMMON.msg : ((key, substitutions) => chrome.i18n.getMessage(key, substitutions) || key);

  /**
   * Creates the inline SVG download icon element via the shared overlay helper.
   * @returns {SVGElement}
   */
  function createDownloadIcon() {
    return OVERLAY_COMMON.createDownloadIcon(OVERLAY_CONFIG.ICON_SIZE_PX);
  }

  /**
   * Creates a compact downward chevron SVG icon for the quality menu toggle.
   * @returns {SVGSVGElement}
   */
  function createChevronIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '11');
    svg.setAttribute('height', '11');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.5');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', '6 9 12 15 18 9');
    svg.appendChild(poly);
    return svg;
  }

  /**
   * Finds the elements matching selector whose nearest tweet article is the given article,
   * avoiding elements nested inside quoted tweets.
   * @param {Element} article
   * @param {string} selector
   * @returns {Element[]}
   */
  function findDirectTweetElements(article, selector) {
    return Array.from(article.querySelectorAll(selector))
      .filter((candidate) => candidate.closest(OVERLAY_CONFIG.TWEET_SELECTOR) === article);
  }

  /**
   * @param {Element} article
   * @param {string} selector
   * @returns {Element | null} the first direct match
   */
  function findDirectTweetElement(article, selector) {
    return findDirectTweetElements(article, selector)[0] || null;
  }

  /**
   * Extracts tweet author, status ID, and video media ID from a tweet article element.
   * @param {Element} article
   * @param {HTMLVideoElement | null} video
   * @returns {{ mediaId: string, posterUrl: string, directSrc: string, authorHandle: string, tweetId: string }}
   */
  function extractTweetMetadata(article, video) {
    const posterUrl = video ? (video.getAttribute('poster') || '') : '';
    const sourceEl = video && typeof video.querySelector === 'function' ? video.querySelector('source[src]') : null;
    const sourceSrc = sourceEl ? (sourceEl.getAttribute('src') || '') : '';
    const rawSrc = video ? (video.currentSrc || video.getAttribute('src') || sourceSrc || '') : '';
    const httpSrc = rawSrc.startsWith('http') ? rawSrc : (sourceSrc.startsWith('http') ? sourceSrc : '');
    const blobUrl = rawSrc.startsWith('blob:') ? rawSrc : '';
    const mediaMatch = posterUrl.match(OVERLAY_CONFIG.MEDIA_ID_PATTERN)
      || httpSrc.match(OVERLAY_CONFIG.MEDIA_ID_PATTERN)
      || posterUrl.match(OVERLAY_CONFIG.GIF_MEDIA_ID_PATTERN)
      || httpSrc.match(OVERLAY_CONFIG.GIF_MEDIA_ID_PATTERN);

    let authorHandle = '';
    let tweetId = '';
    for (const anchor of article.querySelectorAll(OVERLAY_CONFIG.STATUS_LINK_SELECTOR)) {
      if (anchor.closest(OVERLAY_CONFIG.TWEET_SELECTOR) !== article) {
        continue;
      }
      const href = anchor.getAttribute('href') || '';
      const match = href.match(OVERLAY_CONFIG.STATUS_PATH_PATTERN);
      if (match) {
        authorHandle = match[1];
        tweetId = match[2];
        break;
      }
    }

    return {
      mediaId: mediaMatch ? mediaMatch[1] : '',
      posterUrl,
      directSrc: httpSrc,
      blobUrl,
      authorHandle,
      tweetId
    };
  }

  // What was seen of each post: the page unmounts videos and slots, the post still holds them
  const seenPosts = new Map();

  /**
   * Records the videos and media slots currently mounted in a post.
   * @param {Element} article
   * @param {Element[]} videos
   * @returns {{ videos: number, slots: number }} the most of each the post is known to hold
   */
  function rememberPost(article, videos) {
    const slotCount = findDirectTweetElements(article, OVERLAY_CONFIG.MEDIA_SLOT_SELECTOR).length;
    const known = { videos: videos.length, slots: slotCount };
    for (const video of videos) {
      const { tweetId, mediaId } = extractTweetMetadata(article, video);
      if (!tweetId) {
        continue;
      }
      const post = seenPosts.get(tweetId) || { ids: new Set(), slots: 0 };
      seenPosts.set(tweetId, post);
      if (mediaId) {
        post.ids.add(mediaId);
      }
      post.slots = Math.max(post.slots, slotCount);
      known.videos = Math.max(known.videos, post.ids.size);
      known.slots = Math.max(known.slots, post.slots);
    }
    return known;
  }

  /**
   * Describes which video of its post is being downloaded, without relying on what is mounted.
   * @param {Element} article
   * @param {Element} video
   * @param {{ videos: number, slots: number }} known what the post is known to hold
   * @returns {{ hasSeveralVideos?: boolean, videoIndex?: number, videoCount?: number, isPositionUnknown?: boolean }}
   */
  function describeVideoPosition(article, video, known) {
    const slots = findDirectTweetElements(article, OVERLAY_CONFIG.MEDIA_SLOT_SELECTOR);
    const position = slots.indexOf(video.closest(OVERLAY_CONFIG.MEDIA_SLOT_SELECTOR)) + 1;
    const several = known.videos > 1 ? { hasSeveralVideos: true } : {};
    // Fewer slots than were seen, or than known videos: the page dropped some, so positions have shifted
    const hasShrunk = slots.length < known.slots;
    if (position > 0 && !hasShrunk && slots.length >= known.videos) {
      return { ...several, videoIndex: position, videoCount: slots.length };
    }
    return hasShrunk || known.videos > 1 ? { ...several, isPositionUnknown: true } : several;
  }

  /**
   * Tells whether a video of a post is an animated GIF, which the page serves as a looping video.
   * @param {Element} article
   * @param {Element} video
   * @returns {boolean}
   */
  function isGifVideo(article, video) {
    const { directSrc, posterUrl } = extractTweetMetadata(article, video);
    return [directSrc, posterUrl].some((url) => OVERLAY_CONFIG.GIF_MEDIA_ID_PATTERN.test(url));
  }

  const resetTimers = new WeakMap();
  // Pending request ids live in script memory so the page cannot read or forge them
  const pendingRequestIds = new WeakMap();
  const activeButtonsByRequestId = new Map();

  const downloads = OVERLAY_COMMON.createDownloadTracker();

  /**
   * Cancels the pending restoration of a button's idle label.
   * @param {HTMLButtonElement} btn
   */
  function clearResetTimer(btn) {
    clearTimeout(resetTimers.get(btn));
    resetTimers.delete(btn);
  }

  /**
   * Shows a resting label at once: "Started" while the end state is unknown, or the idle label.
   * @param {HTMLButtonElement} btn
   * @param {HTMLSpanElement} labelEl
   * @param {string} text
   */
  function showButtonLabel(btn, labelEl, text) {
    clearResetTimer(btn);
    labelEl.textContent = text;
    btn.title = '';
    btn.classList.remove('mh-is-cancelable', 'mh-is-error');
  }

  /**
   * Builds the callbacks through which the download tracker updates one button.
   * @param {HTMLButtonElement} btn
   * @param {HTMLSpanElement} labelEl
   * @returns {{ started: Function, idle: Function, done: Function, failed: Function, cancelled: Function }}
   */
  function createDownloadView(btn, labelEl) {
    return {
      started: () => showButtonLabel(btn, labelEl, msg('x_btn_started')),
      idle: () => showButtonLabel(btn, labelEl, msg('x_btn_download')),
      done: (note) => flashButtonState(btn, labelEl, msg(note ? 'x_btn_done_partial' : 'x_btn_done'), false, note),
      failed: (errorCode) => {
        const errInfo = formatOverlayError(errorCode);
        flashButtonState(btn, labelEl, errInfo.label, errInfo.isError, errInfo.tooltip);
      },
      cancelled: () => flashButtonState(btn, labelEl, msg('x_btn_cancelled'), false)
    };
  }

  /**
   * Updates the button text and schedules automatic restoration to idle state.
   * @param {HTMLButtonElement} btn
   * @param {HTMLSpanElement} labelEl
   * @param {string} labelText
   * @param {boolean} isError
   * @param {string} [tooltipText='']
   */
  function flashButtonState(btn, labelEl, labelText, isError, tooltipText = '') {
    clearResetTimer(btn);
    labelEl.textContent = labelText;
    btn.title = tooltipText;
    btn.classList.toggle('mh-is-error', isError);
    const timerId = setTimeout(() => {
      resetTimers.delete(btn);
      labelEl.textContent = msg('x_btn_download');
      btn.title = '';
      btn.classList.remove('mh-is-error');
    }, OVERLAY_CONFIG.RESET_DELAY_MS);
    resetTimers.set(btn, timerId);
  }

  /**
   * Formats an inline error label and tooltip from a service worker error code.
   * @param {string} errorCode
   * @returns {{ label: string, isError: boolean, tooltip: string }}
   */
  function formatOverlayError(errorCode) {
    const label = OVERLAY_COMMON.formatOverlayError(errorCode, msg);
    const isError = errorCode !== 'DOWNLOAD_CANCELLED';
    return { label, isError, tooltip: OVERLAY_COMMON.formatOverlayErrorTooltip(errorCode, msg) };
  }

  let isEnabled = true;

  /**
   * Injects a download pill button into any tweet article containing a direct video.
   */
  function attachButtons() {
    if (!isEnabled) {
      return;
    }
    for (const article of document.querySelectorAll(OVERLAY_CONFIG.TWEET_SELECTOR)) {
      const mounted = findDirectTweetElements(article, OVERLAY_CONFIG.VIDEO_SELECTOR);
      if (mounted.length === 0) {
        continue;
      }
      rememberPost(article, mounted);
      const actionBar = findDirectTweetElement(article, OVERLAY_CONFIG.ACTION_GROUP_SELECTOR);
      if (!actionBar || actionBar.hasAttribute(OVERLAY_CONFIG.BUTTON_ATTR)) {
        continue;
      }
      actionBar.setAttribute(OVERLAY_CONFIG.BUTTON_ATTR, 'true');

      const btn = document.createElement('button');
      OVERLAY_COMMON.applyOverlayLang(btn);
      OVERLAY_COMMON.markOverlayUi(btn);
      btn.type = 'button';
      btn.className = OVERLAY_CONFIG.BUTTON_CLASS;
      const labelEl = document.createElement('span');
      labelEl.textContent = msg('x_btn_download');
      btn.append(createDownloadIcon(), labelEl);

      const triggerDownload = async (options = {}) => {
        const activeReqId = pendingRequestIds.get(btn);
        if (activeReqId) {
          btn.disabled = true;
          try {
            const cancelReq = chrome.runtime.sendMessage({
              type: OVERLAY_CONFIG.CANCEL_MESSAGE_TYPE,
              requestId: activeReqId
            });
            if (cancelReq && typeof cancelReq.catch === 'function') {
              cancelReq.catch(() => {});
            }
          } catch {
            // Ignore invalidated extension context
          }
          return;
        }

        const requestId = `x_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const view = createDownloadView(btn, labelEl);
        downloads.begin(btn, requestId, view);
        clearResetTimer(btn);
        pendingRequestIds.set(btn, requestId);
        activeButtonsByRequestId.set(requestId, { btn, labelEl });
        btn.disabled = true;
        btn.title = '';
        btn.classList.remove('mh-is-error', 'mh-is-cancelable');
        labelEl.textContent = msg('x_btn_downloading');

        try {
          // One button serves every video of the post: the one the user is on is chosen now
          const videos = findDirectTweetElements(article, OVERLAY_CONFIG.VIDEO_SELECTOR);
          const currentVideo = OVERLAY_COMMON.pickActiveElement(videos, undefined, {
            isAnimatedImage: (video) => isGifVideo(article, video)
          });
          const payload = extractTweetMetadata(article, currentVideo);
          payload.requestId = requestId;
          if (currentVideo) {
            Object.assign(payload, describeVideoPosition(article, currentVideo, rememberPost(article, videos)));
          }
          if (typeof options.qualityPreference === 'string' && options.qualityPreference) {
            payload.qualityPreference = options.qualityPreference;
          }
          if (options.audioOnly) {
            payload.audioOnly = true;
          }
          if (typeof options.animatedPreset === 'string' && options.animatedPreset) {
            payload.animatedPreset = options.animatedPreset;
          }
          const response = await chrome.runtime.sendMessage({
            type: OVERLAY_CONFIG.MESSAGE_TYPE,
            payload
          });

          if (!response || !response.ok) {
            downloads.drop(btn);
            view.failed(response && response.error ? response.error : '');
            return;
          }
          // "ok" only means the browser accepted the download: the end state comes in a later message
          if (!downloads.started(requestId, OVERLAY_COMMON.formatCompletionNote(response, msg))) {
            view.idle();
          }
        } catch (err) {
          downloads.drop(btn);
          view.failed(err && err.message ? err.message : '');
        } finally {
          activeButtonsByRequestId.delete(requestId);
          pendingRequestIds.delete(btn);
          btn.classList.remove('mh-is-cancelable');
          btn.disabled = false;
        }
      };

      btn.addEventListener('click', (event) => {
        if (!event.isTrusted) {
          return undefined;
        }
        event.preventDefault();
        event.stopPropagation();
        return triggerDownload();
      });

      const qualityWrap = document.createElement('div');
      qualityWrap.className = OVERLAY_CONFIG.QUALITY_WRAP_CLASS;
      OVERLAY_COMMON.markOverlayUi(qualityWrap);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'mh-x-quality-toggle';
      toggleBtn.setAttribute('aria-label', msg('overlay_quality_menu_aria'));
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleBtn.appendChild(createChevronIcon());

      const menu = document.createElement('div');
      menu.className = OVERLAY_CONFIG.QUALITY_MENU_CLASS;
      menu.setAttribute('role', 'menu');

      const presets = [
        { key: 'overlay_quality_best', qualityPreference: OVERLAY_CONFIG.BEST_QUALITY, audioOnly: false, animatedPreset: '' },
        { key: 'overlay_quality_lowest', qualityPreference: 'lowest', audioOnly: false, animatedPreset: '' },
        { key: 'overlay_quality_audio', qualityPreference: '', audioOnly: true, animatedPreset: '' },
        { key: 'overlay_preset_gif', qualityPreference: '', audioOnly: false, animatedPreset: 'gif' },
        { key: 'overlay_preset_whatsapp', qualityPreference: '', audioOnly: false, animatedPreset: 'whatsapp_sticker' },
        { key: 'overlay_preset_signal', qualityPreference: '', audioOnly: false, animatedPreset: 'signal_sticker' }
      ];
      let closeMenu = () => {
        qualityWrap.classList.remove('mh-is-open');
        toggleBtn.setAttribute('aria-expanded', 'false');
      };
      for (const preset of presets) {
        const optionBtn = document.createElement('button');
        optionBtn.type = 'button';
        optionBtn.className = 'mh-x-quality-option';
        optionBtn.setAttribute('role', 'menuitem');
        optionBtn.setAttribute('data-quality', preset.qualityPreference);
        optionBtn.setAttribute('data-audio-only', String(preset.audioOnly));
        if (preset.animatedPreset) {
          optionBtn.setAttribute('data-animated-preset', preset.animatedPreset);
        }
        optionBtn.textContent = msg(preset.key);
        optionBtn.addEventListener('click', (event) => {
          if (!event.isTrusted) {
            return undefined;
          }
          event.preventDefault();
          event.stopPropagation();
          closeMenu();
          return triggerDownload({
            qualityPreference: preset.qualityPreference,
            audioOnly: preset.audioOnly,
            animatedPreset: preset.animatedPreset
          });
        });
        menu.appendChild(optionBtn);
      }

      if (OVERLAY_COMMON && typeof OVERLAY_COMMON.bindQualityMenu === 'function') {
        const binding = OVERLAY_COMMON.bindQualityMenu({
          qualityWrap,
          toggleBtn,
          menu,
          openClass: 'mh-is-open'
        });
        closeMenu = () => binding.close(false);
      } else {
        toggleBtn.setAttribute('aria-haspopup', 'menu');
        toggleBtn.addEventListener('click', (event) => {
          if (!event.isTrusted) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          const isOpen = qualityWrap.classList.toggle('mh-is-open');
          toggleBtn.setAttribute('aria-expanded', String(isOpen));
        });
      }

      qualityWrap.append(toggleBtn, menu);
      actionBar.append(btn, qualityWrap);
    }
  }

  let debounceTimer = null;
  let maxWaitTimer = null;

  /**
   * Cancels the pending debounced attach and its max-wait guard.
   */
  function cancelPendingAttach() {
    clearTimeout(debounceTimer);
    clearTimeout(maxWaitTimer);
    debounceTimer = null;
    maxWaitTimer = null;
  }

  /**
   * Runs the attach pass and resets both timers.
   */
  function runPendingAttach() {
    cancelPendingAttach();
    attachButtons();
  }

  const observer = new MutationObserver(() => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runPendingAttach, OVERLAY_CONFIG.DEBOUNCE_MS);
    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(runPendingAttach, OVERLAY_CONFIG.DEBOUNCE_MAX_WAIT_MS);
    }
  });

  /**
   * Starts DOM observation and attaches inline download buttons.
   */
  function enableOverlay() {
    isEnabled = true;
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
      attachButtons();
    }
  }

  /**
   * Stops DOM observation and cleans up all injected download buttons.
   */
  function disableOverlay() {
    isEnabled = false;
    cancelPendingAttach();
    observer.disconnect();
    downloads.clear();
    if (OVERLAY_COMMON && typeof OVERLAY_COMMON.closeAllMenus === 'function') {
      OVERLAY_COMMON.closeAllMenus();
    }
    for (const btn of document.querySelectorAll(`.${OVERLAY_CONFIG.BUTTON_CLASS}`)) {
      btn.remove();
    }
    for (const wrap of document.querySelectorAll(`.${OVERLAY_CONFIG.QUALITY_WRAP_CLASS}`)) {
      wrap.remove();
    }
    for (const host of document.querySelectorAll(`[${OVERLAY_CONFIG.BUTTON_ATTR}]`)) {
      host.removeAttribute(OVERLAY_CONFIG.BUTTON_ATTR);
    }
  }

  let settingsResolvedFromChange = false;

  /**
   * Reads user settings and activates the overlay if enabled.
   */
  async function initOverlay() {
    try {
      if (chrome && chrome.storage && chrome.storage.sync) {
        const stored = await chrome.storage.sync.get(OVERLAY_CONFIG.SETTINGS_KEY);
        if (settingsResolvedFromChange) {
          return;
        }
        const settings = stored && stored[OVERLAY_CONFIG.SETTINGS_KEY];
        const currentHost = typeof window !== 'undefined' && window.location ? window.location.hostname : '';
        const hostExcluded = Boolean(
          OVERLAY_COMMON &&
          typeof OVERLAY_COMMON.isHostDisabledInSettings === 'function' &&
          OVERLAY_COMMON.isHostDisabledInSettings(currentHost, settings)
        );
        if ((settings && settings.enableXOverlay === false) || hostExcluded) {
          disableOverlay();
          return;
        }
      }
    } catch {
      // Fall back to enabled default when storage is unavailable
    }
    if (!settingsResolvedFromChange) {
      enableOverlay();
    }
  }

  if (chrome && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'sync' || !changes[OVERLAY_CONFIG.SETTINGS_KEY]) {
        return;
      }
      settingsResolvedFromChange = true;
      const nextSettings = changes[OVERLAY_CONFIG.SETTINGS_KEY].newValue;
      const currentHost = typeof window !== 'undefined' && window.location ? window.location.hostname : '';
      const hostExcluded = Boolean(
        OVERLAY_COMMON &&
        typeof OVERLAY_COMMON.isHostDisabledInSettings === 'function' &&
        OVERLAY_COMMON.isHostDisabledInSettings(currentHost, nextSettings)
      );
      if ((nextSettings && nextSettings.enableXOverlay === false) || hostExcluded) {
        disableOverlay();
      } else {
        enableOverlay();
      }
    });
  }

  if (chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (downloads.receive(message)) {
        return false;
      }
      if (!message || message.type !== OVERLAY_CONFIG.PROGRESS_MESSAGE_TYPE || !message.requestId) {
        return false;
      }
      const target = activeButtonsByRequestId.get(message.requestId);
      if (!target) {
        return false;
      }
      const { btn, labelEl } = target;
      btn.disabled = false;
      btn.classList.add('mh-is-cancelable');
      if (message.total > 0 && message.done >= message.total) {
        labelEl.textContent = msg('x_btn_muxing');
      } else if (message.total > 0) {
        labelEl.textContent = msg('x_btn_progress', [String(message.done), String(message.total)]);
      } else {
        labelEl.textContent = msg('x_btn_downloading');
      }
      return false;
    });
  }

  initOverlay();
})();
