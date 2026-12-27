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
  const SITE_OVERLAY_CONFIG = Object.freeze({
    STORAGE_SETTINGS_KEY: 'user_settings',
    SOCIAL_SETTING_KEY: 'enableSocialOverlay',
    GENERIC_SETTING_KEY: 'enableGenericVideoOverlay',
    MESSAGE_TYPE: 'DOWNLOAD_SITE_VIDEO',
    CANCEL_MESSAGE_TYPE: 'CANCEL_DOWNLOAD',
    PROGRESS_MESSAGE_TYPE: 'DOWNLOAD_PROGRESS',
    HOST_CLASS: 'mh-site-overlay-host',
    BUTTON_CLASS: 'mh-site-download-btn',
    QUALITY_WRAP_CLASS: 'mh-site-quality-wrap',
    QUALITY_MENU_CLASS: 'mh-site-quality-menu',
    CLIPPED_CLASS: 'mh-is-clipped',
    BUTTON_ATTR: 'data-mh-site-attached',
    MIN_VIDEO_WIDTH_PX: 160,
    MIN_VIDEO_HEIGHT_PX: 90,
    GENERIC_MIN_VIDEO_WIDTH_PX: 220,
    GENERIC_MIN_VIDEO_HEIGHT_PX: 140,
    DEBOUNCE_MS: 300,
    // Upper bound on how long continuous DOM mutations may postpone attachButtons.
    DEBOUNCE_MAX_WAIT_MS: 2000,
    RESET_DELAY_MS: 2500,
    SCROLL_FALLBACK_FRAME_MS: 16,
    ICON_SIZE_PX: 14,
    BASE_OFFSET_TOP_PX: 10,
    BASE_WRAP_RIGHT_PX: 10,
    // Vertical and horizontal footprint of the corner controls inside their target box for scroll clipping checks.
    CORNER_CLIP_BOTTOM_PX: 36,
    CORNER_CLIP_LEFT_INSET_PX: 36,
    // Size difference under which a video is considered to fill its positioned parent: keep the plain corner placement
    FALLBACK_SIZE_TOLERANCE_PX: 16,
    // A page that keeps removing our nodes wins after this many re-insertions
    MAX_BUTTON_RESTORES: 3,
    // A video smaller than this cannot hold the button: keep the plain corner placement on a positioned parent
    MIN_BUTTON_VIDEO_WIDTH_PX: 160,
    MIN_BUTTON_VIDEO_HEIGHT_PX: 48,
    OFFSET_TOP_PROPERTY: '--mh-overlay-top',
    OFFSET_RIGHT_PROPERTY: '--mh-overlay-right',
    ENCRYPTED_EMPTY_SRC: '__encrypted__',
    BEST_QUALITY: 'best',
    // Ad videos of the common ad SDKs (Google IMA, its JW Player plugin, YouTube's ad layer). Taken
    // from the known structure of these SDKs, not from a check on live pages.
    AD_VIDEO_SELECTOR: 'video[title="Advertisement"], .ima-ad-container, .jw-plugin-googima, .video-ads',
    IMAGE_TAG_SELECTOR: 'img'
  });

  const X_EXCLUDED_HOSTS = new Set(['x.com', 'twitter.com']);

  const GENERIC_ADAPTER = Object.freeze({
    id: 'generic',
    isGeneric: true,
    hosts: [],
    containerSelectors: ['video-js', '.plyr', '.jwplayer', '.shaka-video-container', 'figure'],
    titleSelectors: ['h1', 'h2']
  });

  const SITE_ADAPTERS = Object.freeze([
    {
      id: 'instagram',
      hosts: ['instagram.com'],
      containerSelectors: ['article', 'div[role="dialog"]', 'main section'],
      titleSelectors: ['h1', 'header a']
    },
    {
      id: 'tiktok',
      hosts: ['tiktok.com'],
      containerSelectors: ['div[data-e2e="feed-video"]', 'div[class*="DivVideoWrapper"]', 'article'],
      titleSelectors: ['[data-e2e="browse-video-desc"]', 'h1']
    },
    {
      id: 'reddit',
      hosts: ['reddit.com', 'old.reddit.com'],
      containerSelectors: ['shreddit-player', 'shreddit-post', 'div[data-testid="post-container"]', 'article'],
      titleSelectors: ['h1', 'a[slot="title"]', '[data-adclicklocation="title"]']
    },
    {
      id: 'youtube',
      hosts: ['youtube.com', 'youtu.be'],
      containerSelectors: ['#movie_player', 'ytd-player', 'ytd-reel-video-renderer'],
      titleSelectors: ['h1.ytd-watch-metadata', '#title h1', 'h2.title']
    },
    {
      id: 'facebook',
      hosts: ['facebook.com', 'fb.watch'],
      containerSelectors: ['div[role="article"]', 'div[data-pagelet="WatchPermalinkVideo"]'],
      titleSelectors: ['h2', 'strong span']
    },
    {
      id: 'bluesky',
      hosts: ['bsky.app'],
      containerSelectors: ['div[data-testid="postThreadItem"]', 'div[data-testid^="feedItem"]'],
      titleSelectors: ['div[data-testid="postText"]']
    },
    {
      id: 'vimeo',
      hosts: ['vimeo.com', 'player.vimeo.com'],
      containerSelectors: ['.player_area', '.vp-player-ui-container', '.player'],
      titleSelectors: ['h1']
    },
    {
      id: 'dailymotion',
      hosts: ['dailymotion.com', 'geo.dailymotion.com'],
      containerSelectors: ['#player-wrapper', '.player-container', 'main'],
      titleSelectors: ['h1']
    },
    {
      id: 'twitch',
      hosts: ['twitch.tv', 'clips.twitch.tv'],
      containerSelectors: ['.video-player__container', '[data-a-target="video-player"]'],
      titleSelectors: ['h2[data-a-target="stream-title"]', 'h1']
    },
    {
      id: 'linkedin',
      hosts: ['linkedin.com'],
      containerSelectors: ['.feed-shared-update-v2', '.media-player', 'article'],
      titleSelectors: ['.update-components-text', 'h1']
    },
    {
      id: 'giphy',
      hosts: ['giphy.com'],
      supportsAnimatedImages: true,
      imageSelectors: ['img[src*="giphy.com/media/"]', 'picture img'],
      containerSelectors: ['picture', 'div[class*="giphy-gif"]', 'figure'],
      titleSelectors: ['h1', 'h2']
    },
    {
      id: 'tenor',
      hosts: ['tenor.com'],
      supportsAnimatedImages: true,
      imageSelectors: ['img[src*="tenor.com/"]', 'img[src*="media.tenor.com/"]'],
      containerSelectors: ['.Gif', 'figure'],
      titleSelectors: ['h1', 'h2']
    }
  ]);

  const OVERLAY_COMMON = typeof globalThis !== 'undefined' && globalThis.__mediaHarvestOverlayCommon
    ? globalThis.__mediaHarvestOverlayCommon
    : null;

  const msg = OVERLAY_COMMON ? OVERLAY_COMMON.msg : ((key, substitutions) => chrome.i18n.getMessage(key, substitutions) || key);

  function findSiteAdapter(hostname) {
    const cleanHost = (hostname || '').toLowerCase();
    if (!cleanHost) {
      return null;
    }
    for (const xHost of X_EXCLUDED_HOSTS) {
      if (cleanHost === xHost || cleanHost.endsWith(`.${xHost}`)) {
        return null;
      }
    }
    return SITE_ADAPTERS.find((adapter) =>
      adapter.hosts.some((host) => cleanHost === host || cleanHost.endsWith(`.${host}`))
    ) || GENERIC_ADAPTER;
  }

  function isOverlayEnabledForSettings(settings, adapter) {
    if (!adapter) {
      return false;
    }
    const currentHost = typeof window !== 'undefined' && window.location ? window.location.hostname : '';
    if (
      OVERLAY_COMMON &&
      typeof OVERLAY_COMMON.isHostDisabledInSettings === 'function' &&
      OVERLAY_COMMON.isHostDisabledInSettings(currentHost, settings)
    ) {
      return false;
    }
    const key = adapter.isGeneric
      ? SITE_OVERLAY_CONFIG.GENERIC_SETTING_KEY
      : SITE_OVERLAY_CONFIG.SOCIAL_SETTING_KEY;
    return !(settings && settings[key] === false);
  }

  const activeAdapter = typeof window !== 'undefined' && window.location
    ? findSiteAdapter(window.location.hostname)
    : null;
  if (!activeAdapter) {
    return;
  }

  const resetTimers = new WeakMap();
  // Pending request ids and idle labels live in script memory so the page cannot read or forge them
  const pendingRequestIds = new WeakMap();
  const idleLabels = new WeakMap();
  const activeButtonsByRequestId = new Map();
  // Source key recorded when an EME 'encrypted' event fires; cleared if the page reuses the <video> for clear media.
  const encryptedVideoSrcs = new WeakMap();
  const seenDrmVideos = new WeakSet();
  const drmListenersBound = new WeakSet();

  function createDownloadIcon() {
    return OVERLAY_COMMON.createDownloadIcon(SITE_OVERLAY_CONFIG.ICON_SIZE_PX);
  }

  function createChevronIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.5');
    svg.setAttribute('aria-hidden', 'true');
    const polyline = document.createElementNS(ns, 'polyline');
    polyline.setAttribute('points', '6 9 12 15 18 9');
    svg.appendChild(polyline);
    return svg;
  }

  const downloads = OVERLAY_COMMON.createDownloadTracker();

  function clearResetTimer(btn) {
    clearTimeout(resetTimers.get(btn));
    resetTimers.delete(btn);
  }

  /**
   * Shows a resting label at once: "Started" while the end state is unknown, or the idle label.
   */
  function showButtonLabel(btn, labelEl, text) {
    clearResetTimer(btn);
    labelEl.textContent = text;
    btn.title = '';
    btn.classList.remove('mh-is-cancelable', 'mh-is-error');
  }

  /**
   * Builds the callbacks through which the download tracker updates one button.
   */
  function createDownloadView(btn, labelEl) {
    return {
      started: () => showButtonLabel(btn, labelEl, msg('x_btn_started')),
      idle: () => showButtonLabel(btn, labelEl, idleLabels.get(btn) || msg('x_btn_download')),
      done: (note) => flashButtonState(btn, labelEl, msg(note ? 'x_btn_done_partial' : 'x_btn_done'), false, note),
      failed: (errorCode) => {
        const errInfo = formatOverlayError(errorCode);
        flashButtonState(btn, labelEl, errInfo.label, errInfo.isError, errInfo.tooltip);
      },
      cancelled: () => flashButtonState(btn, labelEl, msg('x_btn_cancelled'))
    };
  }

  function flashButtonState(btn, labelEl, text, isError = false, tooltip = '') {
    clearResetTimer(btn);
    labelEl.textContent = text;
    btn.title = tooltip || '';
    btn.classList.remove('mh-is-cancelable');
    btn.classList.toggle('mh-is-error', isError);
    const timerId = setTimeout(() => {
      labelEl.textContent = idleLabels.get(btn) || msg('x_btn_download');
      btn.title = '';
      btn.classList.remove('mh-is-error');
      resetTimers.delete(btn);
    }, SITE_OVERLAY_CONFIG.RESET_DELAY_MS);
    resetTimers.set(btn, timerId);
  }

  function formatOverlayError(errorCode) {
    const label = OVERLAY_COMMON.formatOverlayError(errorCode, msg);
    const isError = errorCode !== 'DOWNLOAD_CANCELLED';
    return { label, isError, tooltip: OVERLAY_COMMON.formatOverlayErrorTooltip(errorCode, msg) };
  }

  /**
   * Tells whether a host has `position: static`. We never mutate the host's position (which would
   * promote it in CSS painting order over sibling UI overlays or hijack absolute descendants); instead,
   * buttons inside a static host are positioned through CSS custom properties against their real
   * containing block.
   * @param {Element} host
   * @returns {boolean}
   */
  function isStaticHost(host) {
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
      return false;
    }
    try {
      return window.getComputedStyle(host).position === 'static';
    } catch {
      return false;
    }
  }

  /**
   * Realm-safe read of `HTMLMediaElement.mediaKeys` (guarded against restricted Xray wrappers).
   * @param {Element} video
   * @returns {boolean}
   */
  function hasMediaKeys(video) {
    try {
      return Boolean(video && video.mediaKeys);
    } catch {
      return false;
    }
  }

  /**
   * Tells whether a `<video>` uses EME DRM (`mediaKeys` attached or `'encrypted'` observed on its current source).
   * @param {Element} video
   * @returns {boolean}
   */
  function isDrmProtectedVideo(video) {
    if (!video) {
      return false;
    }
    if (hasMediaKeys(video)) {
      seenDrmVideos.add(video);
      return true;
    }
    if (!encryptedVideoSrcs.has(video)) {
      return false;
    }
    const recordedSrc = encryptedVideoSrcs.get(video);
    const currentSrc = video.currentSrc || video.src || '';
    if (currentSrc && recordedSrc !== SITE_OVERLAY_CONFIG.ENCRYPTED_EMPTY_SRC && currentSrc !== recordedSrc) {
      encryptedVideoSrcs.delete(video);
      return false;
    }
    seenDrmVideos.add(video);
    return true;
  }

  /**
   * Tells whether an element currently has a non-empty layout rectangle.
   * @param {Element} el
   * @returns {boolean}
   */
  function hasNonEmptyBox(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return Boolean(rect && rect.width > 0 && rect.height > 0);
  }

  /**
   * Checks the geometric eligibility of a `<video>` independently of DRM state.
   * A zero-size (`0x0` / `display: none`) video is ineligible unless it is the active Picture-in-Picture element.
   * @param {Element} video
   * @returns {boolean}
   */
  function isEligibleVideoSize(video) {
    if (!video) {
      return false;
    }
    if (typeof document !== 'undefined' && document.pictureInPictureElement === video) {
      return true;
    }
    const minWidth = activeAdapter && activeAdapter.isGeneric
      ? SITE_OVERLAY_CONFIG.GENERIC_MIN_VIDEO_WIDTH_PX
      : SITE_OVERLAY_CONFIG.MIN_VIDEO_WIDTH_PX;
    const minHeight = activeAdapter && activeAdapter.isGeneric
      ? SITE_OVERLAY_CONFIG.GENERIC_MIN_VIDEO_HEIGHT_PX
      : SITE_OVERLAY_CONFIG.MIN_VIDEO_HEIGHT_PX;
    if (typeof video.getBoundingClientRect === 'function') {
      const rect = video.getBoundingClientRect();
      if (rect && typeof rect.width === 'number' && typeof rect.height === 'number') {
        if (rect.width <= 0 || rect.height <= 0) {
          return false;
        }
        return rect.width >= minWidth && rect.height >= minHeight;
      }
    }
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      return video.videoWidth >= minWidth && video.videoHeight >= minHeight;
    }
    return true;
  }

  function isEligibleVideo(video) {
    return isEligibleVideoSize(video) && !isDrmProtectedVideo(video);
  }

  function countAnimatedImages(container) {
    if (!container || typeof container.querySelectorAll !== 'function') {
      return 0;
    }
    try {
      return container.querySelectorAll(SITE_OVERLAY_CONFIG.IMAGE_TAG_SELECTOR).length;
    } catch {
      return 0;
    }
  }

  function resolveOverlayHost(video, isAnimatedImage = false) {
    if (typeof video.closest === 'function') {
      for (const selector of activeAdapter.containerSelectors) {
        try {
          const match = video.closest(selector);
          if (match) {
            // A container shared by several GIFs would carry a single button: use the image's own parent instead
            if (isAnimatedImage && countAnimatedImages(match) > 1) {
              return { host: video.parentElement || match, isFallback: false };
            }
            return { host: match, isFallback: false };
          }
        } catch {
          // Ignore unsupported selector syntax
        }
      }
    }
    // A video's bare parent can be far larger than the video (body, column): the button is then offset onto it
    return { host: video.parentElement || null, isFallback: !isAnimatedImage };
  }

  // Videos equipped through the parent fallback: one button each, several may share a host
  const fallbackEntries = new Map();
  // Number of those videos per host, so that asking about a host costs the same whatever their number
  const fallbackHostCounts = new Map();
  // Dedicated adapter containers whose CSS position is static: buttons stay out of flow without mutating host position
  const staticHostEntries = new Map();
  // Reference-counted ResizeObserver targets, shared across fallback placements, static hosts, and pending 0x0 videos
  const observedCounts = new Map();
  const pendingVideos = new Set();

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => handleObservedResize())
    : null;

  function observeResize(target) {
    if (!resizeObserver || !target) {
      return;
    }
    const count = observedCounts.get(target) || 0;
    if (count === 0) {
      resizeObserver.observe(target);
    }
    observedCounts.set(target, count + 1);
  }

  function unobserveResize(target) {
    if (!resizeObserver || !target) {
      return;
    }
    const count = observedCounts.get(target) || 0;
    if (count <= 1) {
      observedCounts.delete(target);
      resizeObserver.unobserve(target);
    } else {
      observedCounts.set(target, count - 1);
    }
  }

  function trackPendingVideo(video) {
    if (!resizeObserver || !video || pendingVideos.has(video)) {
      return;
    }
    pendingVideos.add(video);
    observeResize(video);
  }

  function untrackPendingVideo(video) {
    if (!pendingVideos.delete(video)) {
      return;
    }
    unobserveResize(video);
  }

  function hasReadyPendingVideo() {
    for (const video of Array.from(pendingVideos)) {
      if (video.isConnected === false || isDrmProtectedVideo(video)) {
        untrackPendingVideo(video);
        continue;
      }
      if (hasNonEmptyBox(video)) {
        return true;
      }
    }
    return false;
  }

  function handleObservedResize() {
    if (pendingVideos.size > 0 && hasReadyPendingVideo()) {
      runPendingAttach();
      return;
    }
    positionTrackedEntries();
  }

  let scrollListenerBound = false;
  let scrollFrameId = null;
  let scrollFrameUsesRaf = false;

  function needsScrollTracking() {
    if (staticHostEntries.size > 0) {
      return true;
    }
    for (const entry of fallbackEntries.values()) {
      if (entry.isStaticHost) {
        return true;
      }
    }
    return false;
  }

  function cancelPendingScrollFrame() {
    if (scrollFrameId === null) {
      return;
    }
    if (scrollFrameUsesRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollFrameId);
    } else {
      clearTimeout(scrollFrameId);
    }
    scrollFrameId = null;
  }

  function onAnyScroll() {
    if (!isEnabled || scrollFrameId !== null) {
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      scrollFrameUsesRaf = true;
      scrollFrameId = requestAnimationFrame(() => {
        scrollFrameId = null;
        if (isEnabled) {
          positionTrackedEntries();
        }
      });
    } else {
      scrollFrameUsesRaf = false;
      scrollFrameId = setTimeout(() => {
        scrollFrameId = null;
        if (isEnabled) {
          positionTrackedEntries();
        }
      }, SITE_OVERLAY_CONFIG.SCROLL_FALLBACK_FRAME_MS);
    }
  }

  function syncScrollListener() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const want = isEnabled && needsScrollTracking();
    if (want && !scrollListenerBound) {
      scrollListenerBound = true;
      window.addEventListener('scroll', onAnyScroll, { capture: true, passive: true });
    } else if (!want && scrollListenerBound) {
      scrollListenerBound = false;
      cancelPendingScrollFrame();
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('scroll', onAnyScroll, { capture: true });
      }
    }
  }

  function isFallbackHost(host) {
    return fallbackHostCounts.has(host);
  }

  /**
   * Tells whether two videos are laid out on the same box, one over the other.
   * @param {Element} video
   * @param {Element} other
   * @returns {boolean}
   */
  function occupiesSameBox(video, other) {
    if (typeof video.getBoundingClientRect !== 'function' || typeof other.getBoundingClientRect !== 'function') {
      return false;
    }
    const rect = video.getBoundingClientRect();
    if (!rect || !(rect.width > 0 && rect.height > 0)) {
      return false;
    }
    const otherRect = other.getBoundingClientRect();
    const tolerance = SITE_OVERLAY_CONFIG.FALLBACK_SIZE_TOLERANCE_PX;
    return ['left', 'top', 'width', 'height']
      .every((side) => Math.abs((rect[side] || 0) - (otherRect[side] || 0)) <= tolerance);
  }

  /**
   * Tells whether an equipped video of the same host occupies the same box (stacked preload or
   * crossfade players): a second button would only cover the first one.
   * @param {Element} video
   * @param {Element} host
   * @returns {boolean}
   */
  function isStackedOnEquippedVideo(video, host) {
    return Array.from(fallbackEntries)
      .some(([other, entry]) => entry.host === host && occupiesSameBox(video, other));
  }

  /**
   * Checks whether an intermediate scrolling/clipping ancestor between a static host and the button's
   * containing block currently clips the top-right control corner out of view.
   * @param {Element} target
   * @param {{ top: number, left: number, width: number, height: number }} inner
   * @param {Element | null} containingParent
   * @returns {boolean}
   */
  function isClippedByIntermediateScroller(target, inner, containingParent) {
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
      return false;
    }
    const cornerTop = (inner.top || 0) + SITE_OVERLAY_CONFIG.BASE_OFFSET_TOP_PX;
    const cornerBottom = (inner.top || 0) + SITE_OVERLAY_CONFIG.CORNER_CLIP_BOTTOM_PX;
    const cornerRight = (inner.left || 0) + (inner.width || 0) - SITE_OVERLAY_CONFIG.BASE_WRAP_RIGHT_PX;
    const cornerLeft = (inner.left || 0) + (inner.width || 0) - SITE_OVERLAY_CONFIG.CORNER_CLIP_LEFT_INSET_PX;

    for (let anc = target ? target.parentElement : null; anc && anc !== containingParent; anc = anc.parentElement) {
      if (anc === document.body || anc === document.documentElement) {
        break;
      }
      let style;
      try {
        style = window.getComputedStyle(anc);
      } catch {
        continue;
      }
      if (!style) {
        continue;
      }
      const clipsX = Boolean(style.overflowX && style.overflowX !== 'visible');
      const clipsY = Boolean(style.overflowY && style.overflowY !== 'visible');
      if (!clipsX && !clipsY) {
        continue;
      }
      if (typeof anc.getBoundingClientRect !== 'function') {
        continue;
      }
      const ancRect = anc.getBoundingClientRect();
      if (!ancRect || ancRect.width <= 0 || ancRect.height <= 0) {
        continue;
      }
      const ancLeft = ancRect.left || 0;
      const ancTop = ancRect.top || 0;
      const ancRight = ancLeft + ancRect.width;
      const ancBottom = ancTop + ancRect.height;
      if (
        (clipsY && (cornerTop < ancTop || cornerBottom > ancBottom))
        || (clipsX && (cornerRight > ancRight || cornerLeft < ancLeft))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Fallback box arithmetic when the environment has no CSS layout engine (unit tests) so `qualityWrap`
   * exposes no viewport `top`/`left`.
   * @param {{ top?: number, left?: number, width: number, height: number }} inner
   * @param {Element} host
   * @param {boolean} hostIsStatic
   * @returns {{ skip: boolean, offsets: { top: number, right: number } | null, clipped: boolean }}
   */
  function computeHostBoxOffsets(inner, host, hostIsStatic) {
    if (typeof host.getBoundingClientRect !== 'function') {
      return { skip: false, offsets: null, clipped: false };
    }
    const outer = host.getBoundingClientRect();
    if (!hostIsStatic && (
      inner.width < SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_WIDTH_PX
      || inner.height < SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_HEIGHT_PX
    )) {
      return { skip: false, offsets: null, clipped: false };
    }
    const tolerance = SITE_OVERLAY_CONFIG.FALLBACK_SIZE_TOLERANCE_PX;
    if (!hostIsStatic && outer.width - inner.width <= tolerance && outer.height - inner.height <= tolerance) {
      return { skip: false, offsets: null, clipped: false };
    }
    const borderLeft = host.clientLeft || 0;
    const borderRight = host.offsetWidth > 0 ? host.offsetWidth - host.clientWidth - borderLeft : 0;
    // A scrolling host moves its absolute children with its content. The body's scroll is the page's own.
    const scrolls = host !== document.body && host !== document.documentElement;
    const scrollTop = scrolls ? host.scrollTop || 0 : 0;
    const scrollLeft = scrolls ? host.scrollLeft || 0 : 0;
    const top = Math.round((inner.top || 0) - (outer.top || 0) - (host.clientTop || 0) + scrollTop);
    const right = Math.round((outer.left || 0) + outer.width - (inner.left || 0) - inner.width - borderRight - scrollLeft);
    if (hostIsStatic && top === 0 && right === 0) {
      return { skip: false, offsets: null, clipped: false };
    }
    return { skip: false, offsets: { top, right }, clipped: false };
  }

  /**
   * Computes how far the target's top-right corner lies inside the real CSS containing block of the
   * out-of-flow controls, without ever mutating the page host's `position`.
   * @param {Element} target
   * @param {object} entry
   * @returns {{ skip: boolean, offsets: { top: number, right: number } | null, clipped: boolean }}
   */
  function computeEntryPlacement(target, entry) {
    if (!target || typeof target.getBoundingClientRect !== 'function') {
      return { skip: false, offsets: null, clipped: false };
    }
    const inner = target.getBoundingClientRect();
    const wrapRect = typeof entry.qualityWrap.getBoundingClientRect === 'function'
      ? entry.qualityWrap.getBoundingClientRect()
      : null;
    const hasWrapCoords = Boolean(wrapRect && typeof wrapRect.top === 'number' && typeof wrapRect.left === 'number');
    if (!hasWrapCoords) {
      return computeHostBoxOffsets(inner, entry.host, entry.isStaticHost);
    }
    if (wrapRect.width <= 0 || wrapRect.height <= 0 || inner.width <= 0 || inner.height <= 0) {
      // Hidden under display: none: keep the last offsets until layout returns.
      return { skip: true, offsets: null, clipped: false };
    }
    if (!entry.isStaticHost && (
      inner.width < SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_WIDTH_PX
      || inner.height < SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_HEIGHT_PX
    )) {
      return { skip: false, offsets: null, clipped: false };
    }
    const cbTop = wrapRect.top - (SITE_OVERLAY_CONFIG.BASE_OFFSET_TOP_PX + entry.appliedTop);
    const cbRight = wrapRect.left + wrapRect.width + (SITE_OVERLAY_CONFIG.BASE_WRAP_RIGHT_PX + entry.appliedRight);
    const top = Math.round((inner.top || 0) - cbTop);
    const right = Math.round(cbRight - ((inner.left || 0) + inner.width));
    const tolerance = SITE_OVERLAY_CONFIG.FALLBACK_SIZE_TOLERANCE_PX;

    if (!entry.isStaticHost && typeof entry.host.getBoundingClientRect === 'function') {
      const outer = entry.host.getBoundingClientRect();
      if (
        outer.width - inner.width <= tolerance
        && outer.height - inner.height <= tolerance
        && Math.abs(top) <= tolerance
        && Math.abs(right) <= tolerance
      ) {
        return { skip: false, offsets: null, clipped: false };
      }
    } else if (entry.isStaticHost && top === 0 && right === 0) {
      const clippedAtOrigin = isClippedByIntermediateScroller(target, inner, entry.qualityWrap.offsetParent || null);
      return { skip: false, offsets: null, clipped: clippedAtOrigin };
    }

    const clipped = entry.isStaticHost
      && isClippedByIntermediateScroller(target, inner, entry.qualityWrap.offsetParent || null);
    return { skip: false, offsets: { top, right }, clipped };
  }

  function resolveStaticHostTarget(entry) {
    const { host, mediaEl, isAnimatedImage } = entry;
    if (typeof host.getBoundingClientRect === 'function') {
      const rect = host.getBoundingClientRect();
      if (
        rect
        && rect.width >= SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_WIDTH_PX
        && rect.height >= SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_HEIGHT_PX
      ) {
        return host;
      }
    }
    return resolveClickedMedia(host, mediaEl, isAnimatedImage);
  }

  function syncContainingParentObservation(entry) {
    const nextParent = entry.isStaticHost
      ? (entry.qualityWrap.offsetParent || (typeof document !== 'undefined' ? document.documentElement : null) || null)
      : null;
    if (nextParent !== entry.observedParent) {
      unobserveResize(entry.observedParent);
      observeResize(nextParent);
      entry.observedParent = nextParent;
    }
  }

  function releaseEntryObservations(entry, observedVideo = null) {
    if (observedVideo) {
      unobserveResize(observedVideo);
    }
    unobserveResize(entry.host);
    unobserveResize(entry.observedParent);
    entry.observedParent = null;
  }

  function positionTrackedEntries() {
    // Refresh containing-block ResizeObserver targets and read every rectangle before writing any style.
    const placements = [];
    for (const [video, entry] of fallbackEntries) {
      syncContainingParentObservation(entry);
      placements.push({ entry, result: computeEntryPlacement(video, entry) });
    }
    for (const [, entry] of staticHostEntries) {
      syncContainingParentObservation(entry);
      const target = resolveStaticHostTarget(entry);
      placements.push({ entry, result: computeEntryPlacement(target, entry) });
    }

    for (const { entry, result } of placements) {
      if (result.skip) {
        continue;
      }
      const { offsets, clipped } = result;
      entry.appliedTop = offsets ? offsets.top : 0;
      entry.appliedRight = offsets ? offsets.right : 0;
      for (const node of [entry.btn, entry.qualityWrap]) {
        if (node.style) {
          if (offsets) {
            node.style.setProperty(SITE_OVERLAY_CONFIG.OFFSET_TOP_PROPERTY, `${offsets.top}px`);
            node.style.setProperty(SITE_OVERLAY_CONFIG.OFFSET_RIGHT_PROPERTY, `${offsets.right}px`);
          } else {
            node.style.removeProperty(SITE_OVERLAY_CONFIG.OFFSET_TOP_PROPERTY);
            node.style.removeProperty(SITE_OVERLAY_CONFIG.OFFSET_RIGHT_PROPERTY);
          }
        }
        if (node.classList && typeof node.classList.toggle === 'function') {
          node.classList.toggle(SITE_OVERLAY_CONFIG.CLIPPED_CLASS, Boolean(clipped));
        }
      }
    }
  }

  function unmarkHost(host) {
    host.removeAttribute(SITE_OVERLAY_CONFIG.BUTTON_ATTR);
    host.classList.remove(SITE_OVERLAY_CONFIG.HOST_CLASS);
  }

  /**
   * Drops buttons whose media left its host, whose static adapter host left the document, or whose video enabled DRM.
   */
  function pruneTrackedEntries() {
    for (const video of Array.from(pendingVideos)) {
      if (video.isConnected === false || isDrmProtectedVideo(video)) {
        untrackPendingVideo(video);
      }
    }
    for (const [video, entry] of fallbackEntries) {
      const { host, btn, qualityWrap, closeMenu } = entry;
      if (video.isConnected !== false && video.parentElement === host && !isDrmProtectedVideo(video)) {
        continue;
      }
      fallbackEntries.delete(video);
      const remaining = fallbackHostCounts.get(host) - 1;
      if (remaining > 0) {
        fallbackHostCounts.set(host, remaining);
      } else {
        fallbackHostCounts.delete(host);
      }
      closeMenu();
      downloads.drop(btn);
      btn.remove();
      qualityWrap.remove();
      releaseEntryObservations(entry, video);
      if (!isFallbackHost(host)) {
        unmarkHost(host);
      }
    }
    for (const [host, entry] of Array.from(staticHostEntries)) {
      if (host.isConnected !== false) {
        continue;
      }
      detachOwnedHost(host, ownedHosts.get(host) || entry);
    }
  }

  function extractSiteTitle(host) {
    if (host && typeof host.querySelector === 'function') {
      for (const selector of activeAdapter.titleSelectors) {
        try {
          const el = host.querySelector(selector);
          const text = el && (el.textContent || '').trim();
          if (text) {
            return text;
          }
        } catch {
          // Ignore selector error
        }
      }
    }
    return (document.title || '').trim();
  }

  function resolveAnimatedImageUrl(img) {
    if (!img) {
      return '';
    }
    const attrSrc = typeof img.getAttribute === 'function' ? (img.getAttribute('src') || '') : '';
    const propSrc = img.src || '';
    const curSrc = img.currentSrc || '';
    const candidates = [attrSrc, propSrc, curSrc].filter((u) => typeof u === 'string' && u.startsWith('http'));
    const gifMatch = candidates.find((u) => /\.gif(?:[?#]|$)/i.test(u));
    if (gifMatch) {
      return gifMatch;
    }
    const webpMatch = candidates.find((u) => /\.webp(?:[?#]|$)/i.test(u));
    if (webpMatch) {
      return webpMatch;
    }
    return '';
  }

  function isEligibleAnimatedImage(img) {
    if (!img || !resolveAnimatedImageUrl(img)) {
      return false;
    }
    const minWidth = SITE_OVERLAY_CONFIG.MIN_VIDEO_WIDTH_PX;
    const minHeight = SITE_OVERLAY_CONFIG.MIN_VIDEO_HEIGHT_PX;
    if (typeof img.getBoundingClientRect === 'function') {
      const rect = img.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        return rect.width >= minWidth && rect.height >= minHeight;
      }
    }
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      return img.naturalWidth >= minWidth && img.naturalHeight >= minHeight;
    }
    return true;
  }

  /**
   * @param {Document | Element} root
   * @returns {Element[]} the adapter's animated images under root, without duplicates
   */
  function findAnimatedImages(root) {
    const found = new Set();
    for (const selector of activeAdapter.imageSelectors || []) {
      try {
        for (const img of root.querySelectorAll(selector)) {
          found.add(img);
        }
      } catch {
        // Ignore unsupported selector syntax
      }
    }
    return Array.from(found);
  }

  function collectOverlayMediaTargets() {
    const targets = [];
    for (const video of document.querySelectorAll('video')) {
      targets.push({ el: video, isAnimatedImage: false });
    }
    if (activeAdapter.supportsAnimatedImages) {
      for (const img of findAnimatedImages(document)) {
        targets.push({ el: img, isAnimatedImage: true });
      }
    }
    return targets;
  }

  /**
   * @param {Element} host
   * @param {boolean} isAnimatedImage
   * @returns {Element[]} the eligible media whose own button host is this host, not one nested in it
   */
  function findHeldMedia(host, isAnimatedImage) {
    const held = isAnimatedImage
      ? findAnimatedImages(host).filter(isEligibleAnimatedImage)
      : Array.from(host.querySelectorAll('video')).filter(isEligibleVideo);
    return held.filter((element) => resolveOverlayHost(element, isAnimatedImage).host === host);
  }

  /**
   * @param {Element} video
   * @returns {boolean} whether an ad SDK marks the video as its own
   */
  function isAdVideo(video) {
    return typeof video.closest === 'function' && Boolean(video.closest(SITE_OVERLAY_CONFIG.AD_VIDEO_SELECTOR));
  }

  /**
   * A click during an ad means the content: ad videos count only when there is nothing else.
   * @param {Element[]} videos
   * @returns {Element[]}
   */
  function withoutAds(videos) {
    const content = videos.filter((video) => !isAdVideo(video));
    return content.length > 0 ? content : videos;
  }

  /**
   * @param {Element} ad
   * @returns {boolean} whether the ad is laid over a content video (DRM or clear), so the ad itself gets no button
   */
  function isAdOverContent(ad) {
    return isAdVideo(ad) && Array.from(document.querySelectorAll('video'))
      .some((video) => !isAdVideo(video) && isEligibleVideoSize(video) && occupiesSameBox(ad, video));
  }

  /**
   * Tells whether a dedicated video container currently holds at least one DRM-protected video and no
   * clear non-ad video: its overlay button can serve nothing downloadable and must be detached.
   * @param {Element} host
   * @returns {boolean}
   */
  function hostHasOnlyDrmVideos(host) {
    if (!host || typeof host.querySelectorAll !== 'function') {
      return false;
    }
    const ownVideos = Array.from(host.querySelectorAll('video'))
      .filter((video) => resolveOverlayHost(video, false).host === host);
    if (!ownVideos.some(isDrmProtectedVideo)) {
      return false;
    }
    return ownVideos.filter((video) => !isAdVideo(video) && isEligibleVideo(video)).length === 0;
  }

  /**
   * Finds, at click time, the media a container button stands for: players swap their elements and
   * stack an ad over the content video, so the element seen at creation may be the wrong one.
   * @param {Element} host
   * @param {Element} original
   * @param {boolean} isAnimatedImage
   * @returns {Element}
   */
  function resolveClickedMedia(host, original, isAnimatedImage) {
    const held = findHeldMedia(host, isAnimatedImage);
    return OVERLAY_COMMON.pickActiveElement(isAnimatedImage ? held : withoutAds(held)) || original;
  }

  /**
   * Chooses, at click time, among the videos stacked under a per video button.
   * @param {Element} host
   * @param {Element} video the button's own video, listed first so that it wins a tie
   * @returns {Element}
   */
  function resolveStackedVideo(host, video) {
    const stacked = findHeldMedia(host, false)
      .filter((other) => other !== video && occupiesSameBox(video, other));
    return OVERLAY_COMMON.pickActiveElement(withoutAds([video, ...stacked]));
  }

  // Dedicated containers we equipped. This map is the ownership, the attribute only a marker that the
  // page can copy or remove.
  let ownedHosts = new WeakMap();

  function detachOwnedHost(host, placement) {
    ownedHosts.delete(host);
    const staticEntry = staticHostEntries.get(host);
    if (staticEntry) {
      staticHostEntries.delete(host);
      releaseEntryObservations(staticEntry);
    }
    placement.closeMenu();
    downloads.drop(placement.btn);
    placement.btn.remove();
    placement.qualityWrap.remove();
    unmarkHost(host);
  }

  /**
   * Puts back the nodes of a placement that the page removed from its host.
   * @param {Element} host
   * @param {{ btn: Element, qualityWrap: Element, closeMenu: () => void, restores?: number }} placement
   */
  function restoreButtons(host, placement) {
    const { btn, qualityWrap } = placement;
    const isButtonGone = btn.parentNode !== host;
    const isMenuGone = qualityWrap.parentNode !== host;
    const restores = placement.restores || 0;
    if ((!isButtonGone && !isMenuGone) || restores >= SITE_OVERLAY_CONFIG.MAX_BUTTON_RESTORES) {
      return;
    }
    placement.restores = restores + 1;
    // Only what left is put back: moving a node in place would drop the focus inside it. The button
    // stays before its menu in the tab order.
    if (!isMenuGone) {
      host.insertBefore(btn, qualityWrap);
      return;
    }
    placement.closeMenu();
    host.append(...(isButtonGone ? [btn, qualityWrap] : [qualityWrap]));
  }

  /**
   * @param {Element} host
   */
  function markHost(host) {
    host.setAttribute(SITE_OVERLAY_CONFIG.BUTTON_ATTR, 'true');
    host.classList.add(SITE_OVERLAY_CONFIG.HOST_CLASS);
  }

  /**
   * Keeps a placement we own on its host, marker included.
   * @param {Element} host
   * @param {object} placement
   */
  function maintainPlacement(host, placement) {
    if (!host.hasAttribute(SITE_OVERLAY_CONFIG.BUTTON_ATTR)) {
      markHost(host);
    }
    restoreButtons(host, placement);
  }

  /**
   * Cleans a host that carries our marker without being ours (a cloned page restored from a cache):
   * its buttons have no listeners.
   * @param {Element} host
   */
  function removeDeadButtons(host) {
    for (const node of Array.from(host.children)) {
      if (node.classList.contains(SITE_OVERLAY_CONFIG.BUTTON_CLASS)
        || node.classList.contains(SITE_OVERLAY_CONFIG.QUALITY_WRAP_CLASS)) {
        node.remove();
      }
    }
    unmarkHost(host);
  }

  /**
   * Watches a `<video>` once for EME DRM transitions (`'encrypted'`, late `setMediaKeys()` on metadata/play,
   * and SPA reuse via `'emptied'`).
   * @param {Element} video
   */
  function watchVideoDrmState(video) {
    if (!video || typeof video.addEventListener !== 'function' || drmListenersBound.has(video)) {
      return;
    }
    drmListenersBound.add(video);
    const recheckDrm = () => {
      if (!isEnabled) {
        return;
      }
      if (isDrmProtectedVideo(video)) {
        runPendingAttach();
      } else if (seenDrmVideos.delete(video)) {
        scheduleAttach();
      }
    };
    video.addEventListener('encrypted', () => {
      encryptedVideoSrcs.set(video, video.currentSrc || video.src || SITE_OVERLAY_CONFIG.ENCRYPTED_EMPTY_SRC);
      seenDrmVideos.add(video);
      recheckDrm();
    });
    video.addEventListener('loadedmetadata', recheckDrm);
    video.addEventListener('play', recheckDrm);
    video.addEventListener('emptied', () => {
      encryptedVideoSrcs.delete(video);
      if (!isDrmProtectedVideo(video) && seenDrmVideos.delete(video) && isEnabled) {
        scheduleAttach();
      }
    });
  }

  let isEnabled = true;

  function attachButtons() {
    if (!isEnabled) {
      return;
    }
    pruneTrackedEntries();
    for (const { el: mediaEl, isAnimatedImage } of collectOverlayMediaTargets()) {
      if (!isAnimatedImage) {
        watchVideoDrmState(mediaEl);
      }
      const { host, isFallback } = resolveOverlayHost(mediaEl, isAnimatedImage);
      if (!host || host.isConnected === false || mediaEl.isConnected === false) {
        continue;
      }
      const owned = ownedHosts.get(host);
      if (owned) {
        if (!owned.isAnimatedImage && hostHasOnlyDrmVideos(host)) {
          detachOwnedHost(host, owned);
          continue;
        }
        maintainPlacement(host, owned);
        continue;
      }
      if (host.hasAttribute(SITE_OVERLAY_CONFIG.BUTTON_ATTR) && !isFallbackHost(host)) {
        removeDeadButtons(host);
      }
      if (isFallback) {
        const equipped = fallbackEntries.get(mediaEl);
        if (equipped) {
          maintainPlacement(equipped.host, equipped);
          continue;
        }
        if (isStackedOnEquippedVideo(mediaEl, host)) {
          continue;
        }
      } else if (isFallbackHost(host)) {
        continue;
      }
      if (!isAnimatedImage) {
        if (isDrmProtectedVideo(mediaEl)) {
          untrackPendingVideo(mediaEl);
          continue;
        }
        if (
          (typeof document === 'undefined' || document.pictureInPictureElement !== mediaEl)
          && typeof mediaEl.getBoundingClientRect === 'function'
        ) {
          const rect = mediaEl.getBoundingClientRect();
          if (rect && typeof rect.width === 'number' && typeof rect.height === 'number' && (rect.width <= 0 || rect.height <= 0)) {
            trackPendingVideo(mediaEl);
            continue;
          }
        }
        untrackPendingVideo(mediaEl);
      }
      if (
        isAnimatedImage
          ? !isEligibleAnimatedImage(mediaEl)
          : !isEligibleVideo(mediaEl) || isAdOverContent(mediaEl) || (!isFallback && hostHasOnlyDrmVideos(host))
      ) {
        continue;
      }
      markHost(host);

      const btn = document.createElement('button');
      OVERLAY_COMMON.applyOverlayLang(btn);
      OVERLAY_COMMON.markOverlayUi(btn);
      btn.type = 'button';
      btn.className = SITE_OVERLAY_CONFIG.BUTTON_CLASS;
      const idleLabel = isAnimatedImage ? msg('overlay_gif_btn_download') : msg('x_btn_download');
      const idleTitle = isAnimatedImage ? msg('overlay_gif_btn_aria') : msg('site_btn_aria_download');
      btn.title = idleTitle;
      // No fixed aria-label: the visible text (idle, progress, done, error) is the accessible name, like the video button.
      const labelEl = document.createElement('span');
      labelEl.textContent = idleLabel;
      idleLabels.set(btn, idleLabel);
      btn.append(createDownloadIcon(), labelEl);

      const triggerDownload = async (options = {}) => {
        const activeReqId = pendingRequestIds.get(btn);
        if (activeReqId) {
          btn.disabled = true;
          try {
            const cancelReq = chrome.runtime.sendMessage({
              type: SITE_OVERLAY_CONFIG.CANCEL_MESSAGE_TYPE,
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

        const requestId = `site_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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
          // A per video button keeps to its own box for as long as its video is on the page
          const media = isFallback && mediaEl.isConnected !== false
            ? resolveStackedVideo(host, mediaEl)
            : resolveClickedMedia(host, mediaEl, isAnimatedImage);
          const rawSrc = isAnimatedImage
            ? resolveAnimatedImageUrl(media)
            : (media.currentSrc || media.src || '');
          const payload = {
            requestId,
            siteId: activeAdapter.id,
            pageUrl: window.location.href,
            title: extractSiteTitle(host),
            directVideoUrl: rawSrc.startsWith('http') ? rawSrc : '',
            blobUrl: rawSrc.startsWith('blob:') ? rawSrc : '',
            isAnimatedImage,
            poster: (!isAnimatedImage && typeof media.getAttribute === 'function' ? media.getAttribute('poster') : '') || ''
          };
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
            type: SITE_OVERLAY_CONFIG.MESSAGE_TYPE,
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
      qualityWrap.className = SITE_OVERLAY_CONFIG.QUALITY_WRAP_CLASS;
      OVERLAY_COMMON.markOverlayUi(qualityWrap);

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'mh-site-quality-toggle';
      toggleBtn.setAttribute('aria-label', msg(isAnimatedImage ? 'overlay_gif_menu_aria' : 'overlay_quality_menu_aria'));
      toggleBtn.setAttribute('aria-expanded', 'false');
      toggleBtn.appendChild(createChevronIcon());

      const menu = document.createElement('div');
      menu.className = SITE_OVERLAY_CONFIG.QUALITY_MENU_CLASS;
      menu.setAttribute('role', 'menu');

      let closeMenu = () => {
        qualityWrap.classList.remove('mh-is-open');
        toggleBtn.setAttribute('aria-expanded', 'false');
      };

      const animatedPresets = [
        { key: 'overlay_gif_original', qualityPreference: '', audioOnly: false, animatedPreset: '' },
        { key: 'overlay_preset_gif', qualityPreference: '', audioOnly: false, animatedPreset: 'gif' },
        { key: 'overlay_preset_whatsapp', qualityPreference: '', audioOnly: false, animatedPreset: 'whatsapp_sticker' },
        { key: 'overlay_preset_signal', qualityPreference: '', audioOnly: false, animatedPreset: 'signal_sticker' }
      ];
      const videoPresets = [
        { key: 'overlay_quality_best', qualityPreference: SITE_OVERLAY_CONFIG.BEST_QUALITY, audioOnly: false, animatedPreset: '' },
        { key: 'overlay_quality_lowest', qualityPreference: 'lowest', audioOnly: false, animatedPreset: '' },
        { key: 'overlay_quality_audio', qualityPreference: '', audioOnly: true, animatedPreset: '' },
        { key: 'overlay_preset_gif', qualityPreference: '', audioOnly: false, animatedPreset: 'gif' },
        { key: 'overlay_preset_whatsapp', qualityPreference: '', audioOnly: false, animatedPreset: 'whatsapp_sticker' },
        { key: 'overlay_preset_signal', qualityPreference: '', audioOnly: false, animatedPreset: 'signal_sticker' }
      ];
      const presets = isAnimatedImage ? animatedPresets : videoPresets;
      for (const preset of presets) {
        const optionBtn = document.createElement('button');
        optionBtn.type = 'button';
        optionBtn.className = 'mh-site-quality-option';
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
      host.append(btn, qualityWrap);
      const hostIsStatic = isStaticHost(host);
      if (isFallback) {
        const entry = {
          host,
          btn,
          qualityWrap,
          closeMenu,
          isStaticHost: hostIsStatic,
          appliedTop: 0,
          appliedRight: 0,
          observedParent: null
        };
        fallbackEntries.set(mediaEl, entry);
        fallbackHostCounts.set(host, (fallbackHostCounts.get(host) || 0) + 1);
        observeResize(mediaEl);
        observeResize(host);
      } else {
        ownedHosts.set(host, { btn, qualityWrap, closeMenu, isAnimatedImage });
        if (hostIsStatic) {
          const entry = {
            host,
            mediaEl,
            isAnimatedImage,
            btn,
            qualityWrap,
            closeMenu,
            isStaticHost: true,
            appliedTop: 0,
            appliedRight: 0,
            observedParent: null
          };
          staticHostEntries.set(host, entry);
          observeResize(host);
        }
      }
    }
    positionTrackedEntries();
    syncScrollListener();
  }

  let debounceTimer = null;
  let maxWaitTimer = null;

  function cancelPendingAttach() {
    clearTimeout(debounceTimer);
    clearTimeout(maxWaitTimer);
    debounceTimer = null;
    maxWaitTimer = null;
  }

  function runPendingAttach() {
    cancelPendingAttach();
    attachButtons();
    syncScrollListener();
  }

  function scheduleAttach() {
    if (!isEnabled) {
      return;
    }
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runPendingAttach, SITE_OVERLAY_CONFIG.DEBOUNCE_MS);
    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(runPendingAttach, SITE_OVERLAY_CONFIG.DEBOUNCE_MAX_WAIT_MS);
    }
  }

  let observedBody = null;

  /**
   * Observes the current body, which some sites replace as a whole on navigation.
   */
  function observeBody() {
    observedBody = document.body;
    observer.observe(observedBody, { childList: true, subtree: true });
  }

  const observer = new MutationObserver(() => {
    if (document.body && document.body !== observedBody) {
      observeBody();
      runPendingAttach();
      return;
    }
    scheduleAttach();
  });

  function enableOverlay() {
    isEnabled = true;
    // Direct children only: enough to see a new body, and blind to our own insertions
    if (document.documentElement) {
      observer.observe(document.documentElement, { childList: true });
    }
    if (document.body) {
      observeBody();
      attachButtons();
    }
  }

  function disableOverlay() {
    isEnabled = false;
    cancelPendingAttach();
    observer.disconnect();
    observedBody = null;
    syncScrollListener();
    observedCounts.clear();
    pendingVideos.clear();
    resizeObserver?.disconnect();
    fallbackEntries.clear();
    fallbackHostCounts.clear();
    staticHostEntries.clear();
    ownedHosts = new WeakMap();
    downloads.clear();
    if (OVERLAY_COMMON && typeof OVERLAY_COMMON.closeAllMenus === 'function') {
      OVERLAY_COMMON.closeAllMenus();
    }
    for (const btn of document.querySelectorAll(`.${SITE_OVERLAY_CONFIG.BUTTON_CLASS}`)) {
      btn.remove();
    }
    for (const wrap of document.querySelectorAll(`.${SITE_OVERLAY_CONFIG.QUALITY_WRAP_CLASS}`)) {
      wrap.remove();
    }
    for (const host of document.querySelectorAll(`[${SITE_OVERLAY_CONFIG.BUTTON_ATTR}]`)) {
      unmarkHost(host);
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (downloads.receive(message)) {
      return;
    }
    if (!message || message.type !== SITE_OVERLAY_CONFIG.PROGRESS_MESSAGE_TYPE || !message.requestId) {
      return;
    }
    const active = activeButtonsByRequestId.get(message.requestId);
    if (!active) {
      return;
    }
    active.btn.disabled = false;
    active.btn.classList.add('mh-is-cancelable');
    active.btn.title = msg('popup_action_cancel');
    if (message.total > 0 && message.done >= message.total) {
      active.labelEl.textContent = msg('x_btn_muxing');
    } else if (message.total > 0) {
      active.labelEl.textContent = msg('x_btn_progress', [String(message.done), String(message.total)]);
    } else {
      active.labelEl.textContent = msg('x_btn_downloading');
    }
  });

  if (chrome.storage && chrome.storage.sync) {
    try {
      chrome.storage.sync.get(SITE_OVERLAY_CONFIG.STORAGE_SETTINGS_KEY, (data) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          return;
        }
        const settings = data && data[SITE_OVERLAY_CONFIG.STORAGE_SETTINGS_KEY];
        if (!isOverlayEnabledForSettings(settings, activeAdapter)) {
          disableOverlay();
        } else {
          enableOverlay();
        }
      });
    } catch {
      enableOverlay();
    }
  } else {
    enableOverlay();
  }

  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'sync' || !changes[SITE_OVERLAY_CONFIG.STORAGE_SETTINGS_KEY]) {
        return;
      }
      const next = changes[SITE_OVERLAY_CONFIG.STORAGE_SETTINGS_KEY].newValue;
      if (!isOverlayEnabledForSettings(next, activeAdapter)) {
        disableOverlay();
      } else {
        enableOverlay();
      }
    });
  }
})();
