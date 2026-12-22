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
    HOST_POSITIONED_CLASS: 'mh-site-overlay-host-positioned',
    BUTTON_CLASS: 'mh-site-download-btn',
    QUALITY_WRAP_CLASS: 'mh-site-quality-wrap',
    QUALITY_MENU_CLASS: 'mh-site-quality-menu',
    BUTTON_ATTR: 'data-mh-site-attached',
    MIN_VIDEO_WIDTH_PX: 160,
    MIN_VIDEO_HEIGHT_PX: 90,
    GENERIC_MIN_VIDEO_WIDTH_PX: 220,
    GENERIC_MIN_VIDEO_HEIGHT_PX: 140,
    DEBOUNCE_MS: 300,
    // Upper bound on how long continuous DOM mutations may postpone attachButtons.
    DEBOUNCE_MAX_WAIT_MS: 2000,
    RESET_DELAY_MS: 2500,
    ICON_SIZE_PX: 14,
    // Size difference under which a video is considered to fill its parent: keep the plain corner placement
    FALLBACK_SIZE_TOLERANCE_PX: 16,
    // A page that keeps removing our nodes wins after this many re-insertions
    MAX_BUTTON_RESTORES: 3,
    // A video smaller than this cannot hold the button: keep the plain corner placement
    MIN_BUTTON_VIDEO_WIDTH_PX: 160,
    MIN_BUTTON_VIDEO_HEIGHT_PX: 48,
    OFFSET_TOP_PROPERTY: '--mh-overlay-top',
    OFFSET_RIGHT_PROPERTY: '--mh-overlay-right',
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
   * Tells whether the overlay host needs the extension to position it. A host that the page positions itself
   * (relative, absolute, fixed, sticky) keeps its own position. If the style cannot be read, the host is positioned.
   * @param {Element} host
   * @returns {boolean}
   */
  function needsHostPositioning(host) {
    try {
      return window.getComputedStyle(host).position === 'static';
    } catch {
      return true;
    }
  }

  function isEligibleVideo(video) {
    if (!video) {
      return false;
    }
    const minWidth = activeAdapter && activeAdapter.isGeneric
      ? SITE_OVERLAY_CONFIG.GENERIC_MIN_VIDEO_WIDTH_PX
      : SITE_OVERLAY_CONFIG.MIN_VIDEO_WIDTH_PX;
    const minHeight = activeAdapter && activeAdapter.isGeneric
      ? SITE_OVERLAY_CONFIG.GENERIC_MIN_VIDEO_HEIGHT_PX
      : SITE_OVERLAY_CONFIG.MIN_VIDEO_HEIGHT_PX;
    if (typeof video.getBoundingClientRect === 'function') {
      const rect = video.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        return rect.width >= minWidth && rect.height >= minHeight;
      }
    }
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      return video.videoWidth >= minWidth && video.videoHeight >= minHeight;
    }
    return true;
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
  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => positionFallbackEntries())
    : null;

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
   * Computes how far the video's top right corner lies inside the host's padding box.
   * @param {Element} video
   * @param {Element} host
   * @returns {{ top: number, right: number } | null} null when the plain corner placement applies
   */
  function computeFallbackOffsets(video, host) {
    if (typeof video.getBoundingClientRect !== 'function' || typeof host.getBoundingClientRect !== 'function') {
      return null;
    }
    const inner = video.getBoundingClientRect();
    const outer = host.getBoundingClientRect();
    if (inner.width < SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_WIDTH_PX
      || inner.height < SITE_OVERLAY_CONFIG.MIN_BUTTON_VIDEO_HEIGHT_PX) {
      return null;
    }
    const tolerance = SITE_OVERLAY_CONFIG.FALLBACK_SIZE_TOLERANCE_PX;
    if (outer.width - inner.width <= tolerance && outer.height - inner.height <= tolerance) {
      return null;
    }
    const borderLeft = host.clientLeft || 0;
    const borderRight = host.offsetWidth > 0 ? host.offsetWidth - host.clientWidth - borderLeft : 0;
    // A scrolling host moves its absolute children with its content. The body's scroll is the page's own.
    const scrolls = host !== document.body && host !== document.documentElement;
    const scrollTop = scrolls ? host.scrollTop || 0 : 0;
    const scrollLeft = scrolls ? host.scrollLeft || 0 : 0;
    return {
      top: Math.round((inner.top || 0) - (outer.top || 0) - (host.clientTop || 0) + scrollTop),
      right: Math.round((outer.left || 0) + outer.width - (inner.left || 0) - inner.width - borderRight - scrollLeft)
    };
  }

  function positionFallbackEntries() {
    // Every rectangle is read before the first style write, so the page lays out once, not once per video.
    const placements = Array.from(fallbackEntries, ([video, { host, btn, qualityWrap }]) => ({
      nodes: [btn, qualityWrap],
      offsets: computeFallbackOffsets(video, host)
    }));
    for (const { nodes, offsets } of placements) {
      for (const node of nodes) {
        if (!node.style) {
          continue;
        }
        if (offsets) {
          node.style.setProperty(SITE_OVERLAY_CONFIG.OFFSET_TOP_PROPERTY, `${offsets.top}px`);
          node.style.setProperty(SITE_OVERLAY_CONFIG.OFFSET_RIGHT_PROPERTY, `${offsets.right}px`);
        } else {
          node.style.removeProperty(SITE_OVERLAY_CONFIG.OFFSET_TOP_PROPERTY);
          node.style.removeProperty(SITE_OVERLAY_CONFIG.OFFSET_RIGHT_PROPERTY);
        }
      }
    }
  }

  function unmarkHost(host) {
    host.removeAttribute(SITE_OVERLAY_CONFIG.BUTTON_ATTR);
    host.classList.remove(SITE_OVERLAY_CONFIG.HOST_CLASS, SITE_OVERLAY_CONFIG.HOST_POSITIONED_CLASS);
  }

  /**
   * Drops the buttons of fallback videos that left their host (removed or replaced by the page).
   */
  function pruneFallbackEntries() {
    for (const [video, { host, btn, qualityWrap }] of fallbackEntries) {
      if (video.isConnected !== false && video.parentElement === host) {
        continue;
      }
      fallbackEntries.delete(video);
      const remaining = fallbackHostCounts.get(host) - 1;
      if (remaining > 0) {
        fallbackHostCounts.set(host, remaining);
      } else {
        fallbackHostCounts.delete(host);
      }
      downloads.drop(btn);
      btn.remove();
      qualityWrap.remove();
      resizeObserver?.unobserve(video);
      if (!isFallbackHost(host)) {
        resizeObserver?.unobserve(host);
        unmarkHost(host);
      }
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
   * @returns {boolean} whether the ad is laid over a content video, which then carries the button
   */
  function isAdOverContent(ad) {
    return isAdVideo(ad) && Array.from(document.querySelectorAll('video'))
      .some((video) => !isAdVideo(video) && isEligibleVideo(video) && occupiesSameBox(ad, video));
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
    if (needsHostPositioning(host)) {
      host.classList.add(SITE_OVERLAY_CONFIG.HOST_POSITIONED_CLASS);
    }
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

  let isEnabled = true;

  function attachButtons() {
    if (!isEnabled) {
      return;
    }
    pruneFallbackEntries();
    for (const { el: mediaEl, isAnimatedImage } of collectOverlayMediaTargets()) {
      const { host, isFallback } = resolveOverlayHost(mediaEl, isAnimatedImage);
      if (!host) {
        continue;
      }
      const owned = ownedHosts.get(host);
      if (owned) {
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
      if (isAnimatedImage ? !isEligibleAnimatedImage(mediaEl) : !isEligibleVideo(mediaEl) || isAdOverContent(mediaEl)) {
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
          qualityWrap.classList.remove('mh-is-open');
          toggleBtn.setAttribute('aria-expanded', 'false');
          return triggerDownload({
            qualityPreference: preset.qualityPreference,
            audioOnly: preset.audioOnly,
            animatedPreset: preset.animatedPreset
          });
        });
        menu.appendChild(optionBtn);
      }

      let closeMenu = () => {
        qualityWrap.classList.remove('mh-is-open');
        toggleBtn.setAttribute('aria-expanded', 'false');
      };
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
      if (isFallback) {
        fallbackEntries.set(mediaEl, { host, btn, qualityWrap, closeMenu });
        fallbackHostCounts.set(host, (fallbackHostCounts.get(host) || 0) + 1);
        resizeObserver?.observe(mediaEl);
        resizeObserver?.observe(host);
      } else {
        ownedHosts.set(host, { btn, qualityWrap, closeMenu });
      }
    }
    positionFallbackEntries();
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
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runPendingAttach, SITE_OVERLAY_CONFIG.DEBOUNCE_MS);
    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(runPendingAttach, SITE_OVERLAY_CONFIG.DEBOUNCE_MAX_WAIT_MS);
    }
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
    resizeObserver?.disconnect();
    fallbackEntries.clear();
    fallbackHostCounts.clear();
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
