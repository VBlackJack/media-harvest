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
  /**
   * Scans the current document for downloadable media elements.
   * Configuration values are injected by the caller to avoid hardcoded thresholds.
   * @param {{
   *   minImageDimensionPx: number,
   *   previewMaxWidthPx: number,
   *   previewFrameQuality: number,
   *   mediaTypes: { VIDEO: string, IMAGE: string, AUDIO: string, SUBTITLE?: string },
   *   sourceTag: string,
   *   directExtensions: Array<string>,
   *   subtitleExtensions?: Array<string>,
   *   maxJsonLdNodes?: number,
   *   maxCssBgElements?: number,
   *   maxShadowScanRoots?: number,
   *   maxScanCanvases?: number,
   *   maxScanCanvasPixels?: number,
   *   maxScanCanvasAttempts?: number,
   *   maxAlternateUrls?: number,
   *   lazyImageSrcAttributes?: Array<string>,
   *   lazyImageSrcsetAttributes?: Array<string>,
   *   lazySourceSrcsetAttributes?: Array<string>,
   *   maxRejectedImageUrls?: number
   * }} config
   * @returns {{ pageTitle: string, pageUrl: string, hasBlobVideo: boolean, videoElements: Array<object>, items: Array<object>, rejectedImageUrls: Array<string> }}
   */
  window.__mediaHarvestScan = function scanPageMedia(config) {
    const {
      minImageDimensionPx,
      previewMaxWidthPx,
      previewFrameQuality,
      mediaTypes,
      sourceTag,
      directExtensions,
      subtitleExtensions = [],
      maxJsonLdNodes = 50,
      maxCssBgElements = 250,
      maxShadowScanRoots = 250,
      // Local copies of LIMITS.MAX_SCAN_CANVASES / MAX_SCAN_CANVAS_PIXELS (content scripts cannot import).
      maxScanCanvases = 8,
      maxScanCanvasPixels = 4096 * 4096,
      // Local copy of LIMITS.MAX_SCAN_CANVAS_ATTEMPTS: tainted canvases that throw still count here.
      maxScanCanvasAttempts = 32,
      // Local copy of LIMITS.MAX_ALTERNATE_URLS_PER_IMAGE.
      maxAlternateUrls = 16,
      // Local copies of the LAZY_*_ATTRIBUTES lists: where script loaders keep the real address.
      lazyImageSrcAttributes = ['data-src', 'data-original', 'data-lazy-src'],
      lazyImageSrcsetAttributes = ['data-srcset', 'data-lazy-srcset'],
      lazySourceSrcsetAttributes = ['data-srcset'],
      // Local copy of LIMITS.MAX_REJECTED_IMAGE_URLS.
      maxRejectedImageUrls = 500,
      maxSvgItems = 80,
      minSvgDimensionPx = 12,
      minRasterDataUriLength = 200
    } = config;
    const extSet = new Set(directExtensions);
    const subtitleExtSet = new Set(subtitleExtensions);
    const seen = new Map();
    const seenSvgMarkup = new Set();
    const items = [];
    const videoElements = [];
    const rejectedImageUrls = new Set();
    let hasBlobVideo = false;

    const isSafeHttpUrl = (url) => typeof url === 'string'
      && (url.startsWith('http://') || url.startsWith('https://'));
    const isSvgDataUri = (url) => typeof url === 'string'
      && /^data:image\/svg\+xml[;,]/i.test(url.trim());
    const isRasterDataUri = (url) => typeof url === 'string'
      && /^data:image\/(png|jpeg|jpg|webp|gif|avif)[;,]/i.test(url.trim())
      && url.trim().length >= minRasterDataUriLength;

    const captureVideoFrame = (video) => {
      if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
        return '';
      }
      try {
        const targetWidth = Math.min(previewMaxWidthPx, video.videoWidth);
        const targetHeight = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * targetWidth));
        const canvas = document.createElement('canvas');
        canvas.width = targetWidth;
        canvas.height = targetHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          return '';
        }
        ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
        return canvas.toDataURL('image/jpeg', previewFrameQuality);
      } catch {
        return '';
      }
    };

    const toAbsoluteUrl = (raw) => {
      if (!raw || typeof raw !== 'string') {
        return '';
      }
      try {
        return new URL(raw, window.location.href).href;
      } catch {
        return '';
      }
    };

    // Image addresses resolve like the browser resolves them, so they compare with currentSrc.
    const toImageUrl = (raw) => {
      if (!raw || typeof raw !== 'string') {
        return '';
      }
      try {
        return new URL(raw, document.baseURI || window.location.href).href;
      } catch {
        return '';
      }
    };

    // Lazy attributes also carry templates, flags and inline placeholders, which are not addresses.
    const isTemplateValue = (raw) => /[{[]|%7b/i.test(raw);
    const isLazyAddress = (raw) => !/\s/.test(raw)
      && !isTemplateValue(raw)
      && !/^(?:data|blob|javascript):/i.test(raw)
      && /[/.]/.test(raw);

    const parseSrcset = (rawSrcset, accept = () => true) => {
      const candidates = [];
      if (!rawSrcset || typeof rawSrcset !== 'string') {
        return candidates;
      }
      let cursor = 0;
      let hasDensity = false;
      const len = rawSrcset.length;
      while (cursor < len) {
        while (cursor < len && /[\s,]/.test(rawSrcset[cursor])) {
          cursor += 1;
        }
        if (cursor >= len) {
          break;
        }
        const urlStart = cursor;
        while (cursor < len && !/\s/.test(rawSrcset[cursor])) {
          cursor += 1;
        }
        let candidateUrl = rawSrcset.slice(urlStart, cursor);
        while (cursor < len && /\s/.test(rawSrcset[cursor])) {
          cursor += 1;
        }
        let descriptor = '';
        if (candidateUrl.endsWith(',')) {
          candidateUrl = candidateUrl.slice(0, -1);
        } else if (cursor < len) {
          const descStart = cursor;
          while (cursor < len && rawSrcset[cursor] !== ',') {
            cursor += 1;
          }
          descriptor = rawSrcset.slice(descStart, cursor).trim();
        }
        // A candidate without descriptor counts as 1x.
        let score = 1;
        let width = 0;
        let density = 1;
        // An h descriptor only states the height that goes with the width.
        const wMatch = /^(\d+(?:\.\d+)?)w(?:\s+\d+h)?$/i.exec(descriptor.replace(/^(\d+h)\s+(\S+)$/i, '$2 $1'));
        const xMatch = /^(\d+(?:\.\d+)?)x$/i.exec(descriptor);
        if (wMatch) {
          width = Number.parseFloat(wMatch[1]);
          score = width;
        } else if (xMatch) {
          hasDensity = true;
          density = Number.parseFloat(xMatch[1]);
          score = density * 1000;
        }
        const resolved = toImageUrl(candidateUrl);
        if (accept(candidateUrl) && isSafeHttpUrl(resolved)) {
          // list tells the candidates of one attribute apart: descriptors only compare safely there.
          candidates.push({ url: resolved, score, width, density, bare: !wMatch && !xMatch, list: candidates });
        }
      }
      // Beside x descriptors, a candidate without one is the 1x of the HTML standard, on the same scale.
      if (hasDensity) {
        for (const candidate of candidates) {
          if (candidate.bare) {
            candidate.bare = false;
            candidate.score = 1000;
          }
        }
      }
      return candidates;
    };

    // Highest score first, one entry per address. The picture on screen wins a tie, then the first declared.
    const rankCandidates = (candidates, displayedUrl) => {
      const byUrl = new Map();
      // A candidate without descriptor is 1x: it ties with the 1x ones unless widths are also in play.
      const hasWidths = candidates.some((candidate) => candidate.width);
      const scoreOf = (candidate) => (candidate.bare && !candidate.lazy && !hasWidths ? 1000 : candidate.score);
      const onScreen = (candidate) => Number(candidate.url === displayedUrl);
      for (const candidate of [...candidates].sort((a, b) => scoreOf(b) - scoreOf(a) || onScreen(b) - onScreen(a))) {
        if (!byUrl.has(candidate.url)) {
          byUrl.set(candidate.url, candidate);
        }
      }
      return [...byUrl.values()];
    };


    const hasVideoMediaKeys = (video) => {
      try {
        return Boolean(video && video.mediaKeys);
      } catch {
        return false;
      }
    };

    const addItem = (url, type, meta = {}) => {
      if (!url) {
        return;
      }
      if (url.startsWith('blob:')) {
        if (type === mediaTypes.VIDEO && !meta.drmProtected) {
          hasBlobVideo = true;
        }
        return;
      }
      const allowDataImage = type === mediaTypes.IMAGE && (isSvgDataUri(url) || isRasterDataUri(url));
      if (!isSafeHttpUrl(url) && !allowDataImage) {
        return;
      }
      const listed = seen.get(url);
      if (listed) {
        addAlternates(listed, meta.alternateUrls);
        return;
      }
      const entry = {
        url,
        type,
        source: sourceTag,
        width: meta.width || 0,
        height: meta.height || 0,
        duration: meta.duration || 0,
        title: meta.title || document.title || '',
        poster: meta.poster || ''
      };
      if (meta.ext) {
        entry.ext = meta.ext;
      }
      if (meta.svgMarkup) {
        entry.svgMarkup = meta.svgMarkup;
      }
      if (meta.svgSpriteUrl) {
        entry.svgSpriteUrl = meta.svgSpriteUrl;
      }
      if (meta.svgSymbolId) {
        entry.svgSymbolId = meta.svgSymbolId;
      }
      if (meta.suggestedFilename) {
        entry.suggestedFilename = meta.suggestedFilename;
      }
      addAlternates(entry, meta.alternateUrls);
      seen.set(url, entry);
      items.push(entry);
    };

    // Other declared addresses of the same picture: the caller drops their network copies.
    const addAlternates = (entry, urls) => {
      if (!urls || urls.length === 0) {
        return;
      }
      const merged = new Set([...(entry.alternateUrls || []), ...urls]);
      merged.delete(entry.url);
      entry.alternateUrls = [...merged].slice(0, maxAlternateUrls);
    };

    const collectRoots = () => {
      const roots = [document];
      const visited = new Set([document]);
      for (let i = 0; i < roots.length && roots.length < maxShadowScanRoots; i += 1) {
        const root = roots[i];
        if (!root || typeof root.querySelectorAll !== 'function') {
          continue;
        }
        const candidates = root.querySelectorAll('*') || [];
        for (let j = 0; j < candidates.length && roots.length < maxShadowScanRoots; j += 1) {
          const sr = candidates[j].shadowRoot;
          if (sr && !visited.has(sr)) {
            visited.add(sr);
            roots.push(sr);
          }
        }
      }
      return roots;
    };

    const domRoots = collectRoots();
    const queryAllRoots = (selector) => {
      const results = [];
      for (const root of domRoots) {
        if (typeof root.querySelectorAll !== 'function') {
          continue;
        }
        const matched = root.querySelectorAll(selector) || [];
        for (const el of matched) {
          results.push(el);
        }
      }
      return results;
    };

    for (const video of queryAllRoots('video')) {
      const rawPosterUrl = toAbsoluteUrl(video.getAttribute('poster'));
      const posterUrl = isSafeHttpUrl(rawPosterUrl) ? rawPosterUrl : '';
      const frameDataUrl = posterUrl ? '' : captureVideoFrame(video);
      const duration = Number.isFinite(video.duration) ? Math.round(video.duration) : 0;
      const directSrc = toAbsoluteUrl(video.currentSrc || video.getAttribute('src'));
      const drmProtected = hasVideoMediaKeys(video);

      videoElements.push({
        src: directSrc,
        poster: posterUrl,
        frameDataUrl,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration
      });

      if (posterUrl) {
        addItem(posterUrl, mediaTypes.IMAGE, {
          width: video.videoWidth || 0,
          height: video.videoHeight || 0
        });
      }

      addItem(directSrc, mediaTypes.VIDEO, {
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        poster: posterUrl || frameDataUrl,
        duration,
        drmProtected
      });

      for (const sourceEl of video.querySelectorAll('source')) {
        addItem(toAbsoluteUrl(sourceEl.getAttribute('src')), mediaTypes.VIDEO, {
          width: video.videoWidth || 0,
          height: video.videoHeight || 0,
          poster: posterUrl || frameDataUrl,
          duration,
          drmProtected
        });
      }
    }

    for (const audio of queryAllRoots('audio')) {
      addItem(toAbsoluteUrl(audio.currentSrc || audio.getAttribute('src')), mediaTypes.AUDIO);
      for (const sourceEl of audio.querySelectorAll('source')) {
        addItem(toAbsoluteUrl(sourceEl.getAttribute('src')), mediaTypes.AUDIO);
      }
    }

    if (mediaTypes.SUBTITLE) {
      for (const track of queryAllRoots('track[src]')) {
        const trackUrl = toAbsoluteUrl(track.getAttribute('src'));
        const label = (track.getAttribute('label') || '').trim();
        const lang = (track.getAttribute('srclang') || '').trim();
        const trackTitle = [label, lang].filter(Boolean).join(' - ') || document.title || '';
        addItem(trackUrl, mediaTypes.SUBTITLE, { title: trackTitle });
      }
    }

    // The natural size describes the crop on screen, so it says nothing about another art-directed one.
    // shown is the declared candidate on screen, when the displayed address is one.
    const isSameCrop = (candidate, displayedUrl, shown) => candidate.url === displayedUrl
      || candidate.crop === (shown && shown.crop);

    // Densities carry the natural size over to a candidate, and one without descriptor is 1x everywhere.
    // Beside a w candidate the natural size is only a layout size.
    const isSameScale = (candidate, displayedUrl, shown) => !(shown && shown.width)
      && isSameCrop(candidate, displayedUrl, shown);

    // The natural size of a chosen candidate is divided by its density, so it is never reported as is.
    const candidateDimensions = (img, candidate, displayedUrl, shown) => {
      const naturalWidth = img.naturalWidth || 0;
      const naturalHeight = img.naturalHeight || 0;
      const unknown = { width: 0, height: 0 };
      if (!naturalWidth || !naturalHeight) {
        return unknown;
      }
      if (candidate.width) {
        return isSameCrop(candidate, displayedUrl, shown)
          ? { width: candidate.width, height: Math.round((candidate.width * naturalHeight) / naturalWidth) }
          : unknown;
      }
      if (!isSameScale(candidate, displayedUrl, shown)) {
        return unknown;
      }
      return {
        width: Math.round(naturalWidth * candidate.density),
        height: Math.round(naturalHeight * candidate.density)
      };
    };

    const collectImageSources = (img) => {
      const picture = typeof img.closest === 'function' ? img.closest('picture') : null;
      if (!picture || typeof picture.querySelectorAll !== 'function') {
        return [];
      }
      const sources = new Set();
      for (const attribute of ['srcset', ...lazySourceSrcsetAttributes]) {
        for (const sourceEl of picture.querySelectorAll(`source[${attribute}]`) || []) {
          sources.add(sourceEl);
        }
      }
      return [...sources];
    };

    const parseLazySrcsets = (element, attributes) => attributes.flatMap((attribute) => {
      const raw = element.getAttribute(attribute) || '';
      return isTemplateValue(raw)
        ? []
        : parseSrcset(raw, isLazyAddress).map((candidate) => ({ ...candidate, lazy: true }));
    });

    const lazySingleCandidates = (img) => {
      const urls = lazyImageSrcAttributes
        .map((attribute) => (img.getAttribute(attribute) || '').trim())
        .filter(isLazyAddress)
        .map(toImageUrl)
        .filter(isSafeHttpUrl);
      return [...new Set(urls)].map((url) => ({ url, score: 1, width: 0, density: 1, bare: true, lazy: true }));
    };

    // Nothing is loaded at a lazy address, so only the page can tell its size.
    const lazyDimensions = (img, candidate) => {
      const [attrWidth, attrHeight] = ['width', 'height'].map((name) => {
        const raw = (img.getAttribute(name) || '').trim();
        return /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : 0;
      });
      const known = attrWidth > 0 && attrHeight > 0;
      if (candidate.width) {
        return { width: candidate.width, height: known ? Math.round((candidate.width * attrHeight) / attrWidth) : 0 };
      }
      return known ? { width: attrWidth, height: attrHeight } : { width: 0, height: 0 };
    };

    // A vector image has its own, smaller minimum: the one applied to inline SVG.
    const isSvgAddress = (url) => isSvgDataUri(url) || /\.svg(?:$|[?#])/i.test(url);
    const minimumFor = (url) => (isSvgAddress(url) ? minSvgDimensionPx : minImageDimensionPx);

    const isBelowMinimum = (width, height, minimum) => width > 0 && height > 0
      && (width < minimum || height < minimum);

    // True only when the file is certainly too small: an unknown size never is. The natural size is
    // rounded after its division by the density, so a doubt of half a pixel plays for the picture.
    const isKnownBelow = (img, candidate, displayedUrl, shown) => {
      const minimum = minimumFor(candidate.url);
      const lazy = candidate.lazy && candidate.url !== displayedUrl;
      if (candidate.width && candidate.width < minimum) {
        return true;
      }
      // Nothing is loaded at a lazy address: only the page tells its size.
      if (lazy) {
        const { width, height } = lazyDimensions(img, candidate);
        return isBelowMinimum(width, height, minimum);
      }
      const naturalWidth = img.naturalWidth || 0;
      const naturalHeight = img.naturalHeight || 0;
      // A variant for another media that declares no width is the same picture at the size on screen,
      // unless an inline stand-in is what shows. A width on screen states that size itself.
      if (candidate.bare && candidate.crop && shown && shown.width && candidate.crop !== shown.crop) {
        return isKnownBelow(img, shown, displayedUrl, shown);
      }
      const comparable = candidate.width
        ? isSameCrop(candidate, displayedUrl, shown)
        : isSameScale(candidate, displayedUrl, shown)
          || (!(shown && shown.width) && !displayedUrl.startsWith('data:'));
      if (!comparable) {
        return false;
      }
      // Before anything has loaded, the layout box is all there is to judge a candidate without width.
      if (!naturalWidth || !naturalHeight) {
        return !candidate.width && isBelowMinimum(
          (img.width || 0) * candidate.density, (img.height || 0) * candidate.density, minimum);
      }
      if (candidate.width) {
        const exact = naturalWidth === candidate.width;
        const tallest = (candidate.width * (naturalHeight + (exact ? 0 : 0.5))) / (naturalWidth - (exact ? 0 : 0.5));
        return tallest < minimum;
      }
      const doubt = candidate.density === 1 ? 0 : 0.5;
      return (naturalWidth + doubt) * candidate.density < minimum
        || (naturalHeight + doubt) * candidate.density < minimum;
    };

    // Whether the descriptors say that other is no larger than best.
    const isCoveredBy = (other, best) => {
      if (Boolean(other.width) !== Boolean(best.width)) {
        return false;
      }
      if (other.width) {
        return other.width <= best.width;
      }
      // Nothing is loaded at a lazy address: without a descriptor it says nothing about another list.
      if ((other.lazy || best.lazy) && (other.bare || best.bare)
        && (other.list !== best.list || (other.bare && best.bare))) {
        return false;
      }
      return other.density <= best.density;
    };

    const coveredUrls = (group, best) => group
      .filter((other) => other !== best && isCoveredBy(other, best))
      .map((other) => other.url);

    // A candidate its own list beats adds nothing once a file at least as large as that winner is listed.
    const isOutdone = (img, other, group, best, displayedUrl, shown) => {
      const widthOf = (candidate) => candidate.width
        || candidateDimensions(img, candidate, displayedUrl, shown).width;
      return group.some((winner) => winner !== other && winner.list === other.list && isCoveredBy(other, winner)
        && (winner === best || isCoveredBy(winner, best)
          || (widthOf(winner) > 0 && widthOf(best) >= widthOf(winner))));
    };

    const addImageCandidate = (img, group, title, displayedUrl, shown) => {
      const best = group.find((candidate) => !isKnownBelow(img, candidate, displayedUrl, shown));
      if (!best) {
        return;
      }
      const add = (candidate, alternateUrls) => {
        const lazy = candidate.lazy && candidate.url !== displayedUrl;
        addItem(candidate.url, mediaTypes.IMAGE, {
          ...(lazy ? lazyDimensions(img, candidate) : candidateDimensions(img, candidate, displayedUrl, shown)),
          title,
          alternateUrls
        });
      };
      add(best, coveredUrls(group, best));
      // Another card for what the best one may not replace: the picture on screen, or a tie.
      for (const other of group) {
        const rival = other.url === displayedUrl
          || (other.score === best.score && !other.lazy && !best.lazy);
        if (other !== best && rival && !isCoveredBy(other, best)
          && !isOutdone(img, other, group, best, displayedUrl, shown)
          && !isKnownBelow(img, other, displayedUrl, shown)) {
          add(other, []);
        }
      }
    };

    // Only a loaded image proves what its address holds: the network capture can then drop it too.
    const rejectDisplayed = (img, url) => {
      if (img.complete !== false && img.naturalWidth > 0 && img.naturalHeight > 0 && !isSvgAddress(url)
        && isSafeHttpUrl(url) && rejectedImageUrls.size < maxRejectedImageUrls) {
        rejectedImageUrls.add(url);
      }
    };

    for (const img of queryAllRoots('img')) {
      const width = img.naturalWidth || img.width || 0;
      const height = img.naturalHeight || img.height || 0;
      const title = img.getAttribute('alt') || document.title || '';
      const displayedUrl = toImageUrl(img.currentSrc || img.getAttribute('src'));

      // Sources without media are the same picture in other sizes or formats; with media they are art direction.
      const ownSet = parseSrcset(img.getAttribute('srcset'));
      const declared = [...ownSet];
      const lazySet = parseLazySrcsets(img, lazyImageSrcsetAttributes);
      const artSources = [];
      const fromSources = [];
      const typed = new Set();
      for (const sourceEl of collectImageSources(img)) {
        const fromSrcset = parseSrcset(sourceEl.getAttribute('srcset'));
        const fromLazy = parseLazySrcsets(sourceEl, lazySourceSrcsetAttributes);
        if ((sourceEl.getAttribute('media') || '').trim()) {
          for (const candidate of [...fromSrcset, ...fromLazy]) {
            candidate.crop = sourceEl;
          }
          artSources.push({ fromSrcset, fromLazy });
        } else {
          declared.push(...fromSrcset);
          lazySet.push(...fromLazy);
          fromSources.push(...fromSrcset, ...fromLazy);
          if ((sourceEl.getAttribute('type') || '').trim()) {
            fromSrcset.forEach((candidate) => typed.add(candidate));
          }
        }
      }

      // Before anything has loaded, the browser may support none of the typed formats: the src is the safe one.
      if (!img.currentSrc && ownSet.length === 0 && isSafeHttpUrl(displayedUrl) && declared.length > 0
        && declared.every((candidate) => candidate.bare && typed.has(candidate))) {
        declared.push({ url: displayedUrl, score: 1, width: 0, density: 1, bare: true, list: declared });
      }

      // A lazy address the page already uses is no longer pending.
      const srcAddress = toImageUrl(img.getAttribute('src'));
      const inUse = new Set([displayedUrl, srcAddress, ...declared.map((candidate) => candidate.url),
        ...artSources.flatMap((source) => source.fromSrcset.map((candidate) => candidate.url))]);
      const lazyAddresses = lazySingleCandidates(img);
      let singles = lazyAddresses.filter((single) => !inUse.has(single.url));
      // The one lazy address of the <img> is the fallback format of a 1x source, unless a real src is already
      // there beside a source the loader leaves alone: it may then be a larger original.
      const isFallbackAddress = singles.length === 1 && lazyAddresses.length === 1 && ownSet.length === 0
        && parseLazySrcsets(img, lazyImageSrcsetAttributes).length === 0
        && fromSources.some((candidate) => !candidate.width && candidate.density === 1)
        && (!srcAddress || srcAddress.startsWith('data:') || fromSources.some((candidate) => candidate.lazy));
      if (isFallbackAddress) {
        singles = [];
      }

      const everyCandidate = [
        ...declared,
        ...lazySet,
        ...artSources.flatMap((source) => [...source.fromSrcset, ...source.fromLazy])
      ];
      const onScreen = everyCandidate.filter((candidate) => candidate.url === displayedUrl);
      const shown = onScreen.find((candidate) => candidate.width)
        || [...onScreen].sort((a, b) => b.density - a.density)[0];
      // A declared candidate on screen is judged by its descriptor, the plain src by its natural size.
      // With widths of its own that reach the minimum, an <img> never shows its src: that measure is stale.
      const srcIsDoubtful = img.naturalWidth > 0 && ownSet.some(
        (candidate) => candidate.width && candidate.width >= minimumFor(candidate.url)
      );
      const shownBelow = shown
        ? isKnownBelow(img, shown, displayedUrl, shown)
        : !srcIsDoubtful && isBelowMinimum(width, height, minimumFor(displayedUrl));
      // The picture is too small only when no other size of it reaches the minimum either.
      const tooSmall = shownBelow
        && everyCandidate.every((candidate) => isKnownBelow(img, candidate, displayedUrl, shown));
      // A raster data: image that is really large enough is a picture, not a stand-in.
      const isInlineStandIn = displayedUrl.startsWith('data:')
        && (isSvgDataUri(displayedUrl) || !img.naturalWidth || shownBelow);

      // A tiny or inline image standing in for a lazy address is not media of the page.
      const hasPendingAddress = [...lazySet, ...singles, ...artSources.flatMap((source) => source.fromLazy)]
        .some((candidate) => !inUse.has(candidate.url));
      const isPlaceholder = hasPendingAddress && (!displayedUrl || isInlineStandIn || shownBelow);
      if (shownBelow) {
        rejectDisplayed(img, displayedUrl);
      }
      if (tooSmall && !isPlaceholder) {
        continue;
      }

      const ranked = rankCandidates([...declared, ...lazySet], displayedUrl);
      singles = singles.filter((single) => !ranked.some((candidate) => candidate.url === single.url));
      // Without any size to compare, the lazy address is the picture itself.
      if (ranked.length === 0 && singles.length > 0) {
        ranked.push(singles.shift());
      }
      const current = ranked.find((candidate) => candidate.url === displayedUrl);
      addImageCandidate(img, ranked, title, displayedUrl, shown);

      // Media queries may only choose a size: the largest source is listed, and the one on screen.
      const artGroups = artSources
        .map(({ fromSrcset, fromLazy }) => rankCandidates([...fromSrcset, ...fromLazy], displayedUrl))
        .filter((group) => group.length > 0);
      const shownArt = artGroups.find((group) => group.some((candidate) => candidate.url === displayedUrl));
      const largestArt = [...artGroups].sort((a, b) => b[0].score - a[0].score)[0];
      for (const art of new Set([largestArt, shownArt].filter(Boolean))) {
        if (art === shownArt || art[0].lazy) {
          addImageCandidate(img, art, title, displayedUrl, shown);
          continue;
        }
        // Another crop than the one on screen: only a declared width tells anything about its size.
        const best = art.find((candidate) => !isKnownBelow(img, candidate, displayedUrl, shown));
        if (best) {
          addItem(best.url, mediaTypes.IMAGE, { title, alternateUrls: coveredUrls(art, best) });
        }
      }

      // A lazy address no declared candidate covers may be another original: it keeps its own card.
      for (const single of singles) {
        addImageCandidate(img, [single], title, displayedUrl, shown);
      }

      // So does an address that was not declared, such as a larger original in src. Before the browser has
      // chosen, the src behind 1x sources is only the same picture in the fallback format.
      const isFallbackFormat = !img.currentSrc && ownSet.length === 0
        && declared.some((candidate) => !candidate.width && candidate.density === 1);
      if (!isPlaceholder && !current && !shownArt && !shownBelow && !isFallbackFormat) {
        addItem(displayedUrl, mediaTypes.IMAGE, { width, height, title });
      }
    }

    let serializedCanvases = 0;
    let canvasAttempts = 0;
    for (const canvas of queryAllRoots('canvas')) {
      if (serializedCanvases >= maxScanCanvases || canvasAttempts >= maxScanCanvasAttempts) {
        break;
      }
      const cWidth = canvas.width || 0;
      const cHeight = canvas.height || 0;
      if (cWidth < minImageDimensionPx || cHeight < minImageDimensionPx || typeof canvas.toDataURL !== 'function') {
        continue;
      }
      if (cWidth * cHeight > maxScanCanvasPixels) {
        continue;
      }
      canvasAttempts += 1;
      try {
        const dataUrl = canvas.toDataURL('image/png');
        serializedCanvases += 1;
        if (isRasterDataUri(dataUrl)) {
          const label = (canvas.getAttribute && (canvas.getAttribute('aria-label') || canvas.getAttribute('id'))) || '';
          addItem(dataUrl, mediaTypes.IMAGE, {
            ext: 'png',
            width: cWidth,
            height: cHeight,
            title: label || document.title || ''
          });
        }
      } catch {
        // Ignore cross-origin tainted canvases
      }
    }

    for (const anchor of queryAllRoots('a[href]')) {
      const href = toAbsoluteUrl(anchor.getAttribute('href'));
      if (!href.startsWith('http://') && !href.startsWith('https://')) {
        continue;
      }
      try {
        const pathname = new URL(href).pathname;
        const dotIdx = pathname.lastIndexOf('.');
        const ext = dotIdx > 0 ? pathname.slice(dotIdx + 1).toLowerCase() : '';
        if (ext && (extSet.has(ext) || (mediaTypes.SUBTITLE && subtitleExtSet.has(ext)))) {
          const anchorType = mediaTypes.SUBTITLE && subtitleExtSet.has(ext)
            ? mediaTypes.SUBTITLE
            : mediaTypes.VIDEO;
          addItem(href, anchorType, {
            title: (anchor.textContent || '').trim() || document.title || ''
          });
        }
      } catch {
        // Ignore malformed anchor URLs
      }
    }

    const metaMediaSpec = [
      { key: 'og:video:secure_url', type: mediaTypes.VIDEO },
      { key: 'og:video:url', type: mediaTypes.VIDEO },
      { key: 'og:video', type: mediaTypes.VIDEO },
      { key: 'twitter:player:stream', type: mediaTypes.VIDEO },
      { key: 'og:audio:secure_url', type: mediaTypes.AUDIO },
      { key: 'og:audio', type: mediaTypes.AUDIO },
      { key: 'og:image:secure_url', type: mediaTypes.IMAGE },
      { key: 'og:image:url', type: mediaTypes.IMAGE },
      { key: 'og:image', type: mediaTypes.IMAGE },
      { key: 'twitter:image:src', type: mediaTypes.IMAGE },
      { key: 'twitter:image', type: mediaTypes.IMAGE }
    ];
    const metaKeyMap = new Map(metaMediaSpec.map((entry) => [entry.key, entry.type]));
    const ogTitleNodes = document.querySelectorAll('meta[property="og:title"], meta[name="twitter:title"]') || [];
    const ogTitleEl = ogTitleNodes[0] || null;
    const metaTitle = (ogTitleEl && ogTitleEl.getAttribute('content')) || document.title || '';

    for (const metaEl of (document.querySelectorAll('meta[property], meta[name]') || [])) {
      const prop = (metaEl.getAttribute('property') || metaEl.getAttribute('name') || '').toLowerCase().trim();
      const targetType = metaKeyMap.get(prop);
      if (!targetType) {
        continue;
      }
      const rawContent = metaEl.getAttribute('content');
      const absUrl = toAbsoluteUrl(rawContent);
      if (isSafeHttpUrl(absUrl)) {
        addItem(absUrl, targetType, { title: metaTitle });
      }
    }

    const ldStack = [];
    for (const scriptEl of (document.querySelectorAll('script[type="application/ld+json"]') || [])) {
      const rawJson = (scriptEl.textContent || '').trim();
      if (!rawJson) {
        continue;
      }
      try {
        ldStack.push(JSON.parse(rawJson));
      } catch {
        // Ignore invalid JSON-LD payloads
      }
    }
    let inspectedLdNodes = 0;
    while (ldStack.length > 0 && inspectedLdNodes < maxJsonLdNodes) {
      const node = ldStack.pop();
      inspectedLdNodes += 1;
      if (Array.isArray(node)) {
        for (const child of node) {
          if (child && typeof child === 'object') {
            ldStack.push(child);
          }
        }
        continue;
      }
      if (!node || typeof node !== 'object') {
        continue;
      }
      const rawLdType = Array.isArray(node['@type']) ? node['@type'][0] : node['@type'];
      const ldType = typeof rawLdType === 'string' ? rawLdType.toLowerCase() : '';
      const nodeTitle = (typeof node.name === 'string' && node.name.trim()) || metaTitle;
      const pushUrlField = (value, type) => {
        if (typeof value === 'string') {
          const absUrl = toAbsoluteUrl(value);
          if (isSafeHttpUrl(absUrl)) {
            addItem(absUrl, type, { title: nodeTitle });
          }
        } else if (value && typeof value === 'object' && typeof value.url === 'string') {
          const absUrl = toAbsoluteUrl(value.url);
          if (isSafeHttpUrl(absUrl)) {
            addItem(absUrl, type, { title: nodeTitle });
          }
        }
      };
      if (ldType === 'videoobject') {
        pushUrlField(node.contentUrl, mediaTypes.VIDEO);
        pushUrlField(node.thumbnailUrl, mediaTypes.IMAGE);
      } else if (ldType === 'audioobject') {
        pushUrlField(node.contentUrl, mediaTypes.AUDIO);
      } else if (ldType === 'imageobject') {
        pushUrlField(node.contentUrl || node.url, mediaTypes.IMAGE);
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') {
          ldStack.push(value);
        }
      }
    }

    if (typeof window.getComputedStyle === 'function') {
      const cssUrlRegex = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
      const extractCssUrlCandidates = (rawCssValue, rect) => {
        if (!rawCssValue || rawCssValue === 'none' || !rawCssValue.includes('url(')) {
          return;
        }
        cssUrlRegex.lastIndex = 0;
        let match;
        while ((match = cssUrlRegex.exec(rawCssValue)) !== null) {
          const rawCandidate = match[2];
          if (isSvgDataUri(rawCandidate)) {
            addItem(rawCandidate.trim(), mediaTypes.IMAGE, {
              ext: 'svg',
              width: rect ? Math.round(rect.width) : 0,
              height: rect ? Math.round(rect.height) : 0,
              title: document.title || ''
            });
            continue;
          }
          if (isRasterDataUri(rawCandidate)) {
            addItem(rawCandidate.trim(), mediaTypes.IMAGE, {
              width: rect ? Math.round(rect.width) : 0,
              height: rect ? Math.round(rect.height) : 0,
              title: document.title || ''
            });
            continue;
          }
          const candidate = toAbsoluteUrl(rawCandidate);
          if (isSafeHttpUrl(candidate)) {
            addItem(candidate, mediaTypes.IMAGE, {
              width: rect ? Math.round(rect.width) : 0,
              height: rect ? Math.round(rect.height) : 0,
              title: document.title || ''
            });
          }
        }
      };

      const bgCandidates = [
        ...queryAllRoots('div, section, article, figure, span, a'),
        ...queryAllRoots('button, i')
      ];
      const inspectLimit = Math.min(bgCandidates.length, maxCssBgElements);
      for (let i = 0; i < inspectLimit; i += 1) {
        const el = bgCandidates[i];
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        if (rect && (rect.width < minImageDimensionPx || rect.height < minImageDimensionPx)) {
          continue;
        }
        let computed;
        try {
          computed = window.getComputedStyle(el);
        } catch {
          continue;
        }
        if (!computed) {
          continue;
        }
        extractCssUrlCandidates(computed.backgroundImage || '', rect);
        extractCssUrlCandidates(computed.maskImage || computed.webkitMaskImage || '', rect);
      }
    }

    const svgCandidates = queryAllRoots('svg');
    let svgAddedCount = 0;
    const parseViewBoxDims = (rawViewBox) => {
      if (typeof rawViewBox !== 'string' || !rawViewBox.trim()) {
        return { width: 0, height: 0 };
      }
      const parts = rawViewBox.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3])) {
        return { width: Math.round(parts[2]), height: Math.round(parts[3]) };
      }
      return { width: 0, height: 0 };
    };
    const inlineUseSymbols = (svgClone) => {
      if (typeof svgClone.querySelectorAll !== 'function') {
        return;
      }
      const uses = svgClone.querySelectorAll('use') || [];
      const inlinedIds = new Set();
      let defsEl = null;
      for (const useEl of uses) {
        const rawHref = (useEl.getAttribute && (useEl.getAttribute('href') || useEl.getAttribute('xlink:href'))) || '';
        if (!rawHref) {
          continue;
        }
        if (!rawHref.startsWith('#')) {
          const hashIdx = rawHref.indexOf('#');
          const rawBase = hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref;
          const symbolId = hashIdx >= 0 ? rawHref.slice(hashIdx + 1).trim() : '';
          const externalBase = toAbsoluteUrl(rawBase);
          if (isSafeHttpUrl(externalBase) && /\.svg(?:$|[?#])/i.test(externalBase)) {
            addItem(externalBase, mediaTypes.IMAGE, {
              ext: 'svg',
              title: document.title || 'svg-sprite'
            });
            if (symbolId) {
              addItem(`${externalBase}#${symbolId}`, mediaTypes.IMAGE, {
                ext: 'svg',
                title: symbolId,
                svgSpriteUrl: externalBase,
                svgSymbolId: symbolId,
                suggestedFilename: `${symbolId}.svg`
              });
            }
          }
          continue;
        }
        if (typeof document.getElementById !== 'function') {
          continue;
        }
        const refId = rawHref.slice(1).trim();
        if (!refId || inlinedIds.has(refId)) {
          continue;
        }
        const refTarget = document.getElementById(refId);
        if (!refTarget || typeof refTarget.cloneNode !== 'function') {
          continue;
        }
        inlinedIds.add(refId);
        if (!defsEl && typeof document.createElementNS === 'function') {
          defsEl = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
          if (typeof svgClone.insertBefore === 'function') {
            svgClone.insertBefore(defsEl, svgClone.firstChild || null);
          }
        }
        if (defsEl && typeof defsEl.appendChild === 'function') {
          defsEl.appendChild(refTarget.cloneNode(true));
        }
      }
    };
    const serializeSvgElement = (svgEl, targetW, targetH) => {
      const clone = typeof svgEl.cloneNode === 'function' ? svgEl.cloneNode(true) : svgEl;
      if (typeof clone.setAttribute === 'function') {
        if (!clone.getAttribute('xmlns')) {
          clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        }
        if (!clone.getAttribute('viewBox') && targetW > 0 && targetH > 0) {
          clone.setAttribute('viewBox', `0 0 ${targetW} ${targetH}`);
        }
        if (!clone.getAttribute('width') && targetW > 0) {
          clone.setAttribute('width', String(targetW));
        }
        if (!clone.getAttribute('height') && targetH > 0) {
          clone.setAttribute('height', String(targetH));
        }
      }
      inlineUseSymbols(clone);
      if (typeof clone.querySelectorAll === 'function') {
        for (const tagName of ['script', 'foreignObject']) {
          for (const unsafeNode of (clone.querySelectorAll(tagName) || [])) {
            if (typeof unsafeNode.remove === 'function') {
              unsafeNode.remove();
            }
          }
        }
      }
      let markup = '';
      if (typeof XMLSerializer === 'function') {
        try {
          markup = new XMLSerializer().serializeToString(clone);
        } catch {
          markup = '';
        }
      }
      if (!markup && typeof clone.outerHTML === 'string') {
        markup = clone.outerHTML;
      }
      return markup
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, '')
        .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/\s+(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/gi, '')
        .trim();
    };

    for (const svg of svgCandidates) {
      if (svgAddedCount >= maxSvgItems) {
        break;
      }
      if (typeof svg.closest === 'function' && (svg.closest('defs') || svg.closest('[data-media-harvest-ui]'))) {
        continue;
      }
      const drawableNodes = typeof svg.querySelectorAll === 'function'
        ? (svg.querySelectorAll('path, circle, rect, polygon, polyline, line, ellipse, text, use') || [])
        : [];
      if (drawableNodes.length === 0) {
        continue;
      }
      const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
      const attrW = Number.parseFloat(svg.getAttribute && svg.getAttribute('width')) || 0;
      const attrH = Number.parseFloat(svg.getAttribute && svg.getAttribute('height')) || 0;
      const vbDims = parseViewBoxDims(svg.getAttribute && svg.getAttribute('viewBox'));
      const svgWidth = Math.round((rect && rect.width > 0 ? rect.width : 0) || attrW || vbDims.width || 0);
      const svgHeight = Math.round((rect && rect.height > 0 ? rect.height : 0) || attrH || vbDims.height || 0);
      if (svgWidth > 0 && svgHeight > 0 && (svgWidth < minSvgDimensionPx || svgHeight < minSvgDimensionPx)) {
        continue;
      }

      const markup = serializeSvgElement(svg, svgWidth, svgHeight);
      if (!markup || !markup.toLowerCase().includes('<svg') || seenSvgMarkup.has(markup)) {
        continue;
      }
      seenSvgMarkup.add(markup);
      const titleNode = typeof svg.querySelector === 'function' ? svg.querySelector('title') : null;
      const ariaTitle = svg.getAttribute ? (svg.getAttribute('aria-label') || svg.getAttribute('id') || '') : '';
      const svgTitle = (ariaTitle || (titleNode && titleNode.textContent) || '').trim() || 'svg-graphic';
      const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
      addItem(svgDataUrl, mediaTypes.IMAGE, {
        ext: 'svg',
        width: svgWidth,
        height: svgHeight,
        title: svgTitle,
        svgMarkup: markup
      });
      svgAddedCount += 1;
    }

    return {
      pageTitle: document.title || '',
      pageUrl: window.location.href,
      hasBlobVideo,
      videoElements,
      items,
      rejectedImageUrls: [...rejectedImageUrls]
    };
  };
})();
