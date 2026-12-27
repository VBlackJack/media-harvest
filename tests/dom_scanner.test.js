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

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '../src/config/constants.js';

const prevWindow = globalThis.window;
const prevDocument = globalThis.document;

let mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };

function withAttrs(attrs, extra = {}) {
  return {
    ...extra,
    getAttribute: (name) => (Object.hasOwn(attrs, name) ? attrs[name] : null),
    querySelectorAll: extra.querySelectorAll || (() => [])
  };
}

globalThis.window = {
  location: { href: 'https://example.com/gallery' }
};
globalThis.document = {
  title: 'Sample Gallery',
  querySelectorAll: (selector) => mockElementsBySelector[selector] || [],
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => null
  })
};

beforeEach(() => {
  mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };
});

after(() => {
  globalThis.window = prevWindow;
  globalThis.document = prevDocument;
});

const { deduplicateMedia, pruneDomCoveredImages } = await import('../src/shared/media_classifier.js');
await import('../src/content/dom_scanner.js');

const DEFAULT_CFG = {
  minImageDimensionPx: 100,
  previewMaxWidthPx: 240,
  previewFrameQuality: 0.72,
  mediaTypes: { VIDEO: 'video', IMAGE: 'image', AUDIO: 'audio' },
  sourceTag: 'dom',
  directExtensions: ['mp4', 'jpg', 'png', 'mp3']
};

test('dom_scanner collects valid images above threshold, skips tiny tracking pixels, and flags blob videos', () => {
  mockElementsBySelector.img = [
    withAttrs(
      { alt: 'Hero Photo', src: 'https://cdn.example.com/photo.jpg' },
      {
        currentSrc: 'https://cdn.example.com/photo.jpg',
        naturalWidth: 1200,
        naturalHeight: 800,
        width: 600,
        height: 400
      }
    ),
    withAttrs(
      { alt: 'Tiny Icon' },
      {
        currentSrc: 'https://cdn.example.com/pixel.png',
        naturalWidth: 16,
        naturalHeight: 16,
        width: 16,
        height: 16
      }
    ),
    withAttrs(
      {},
      {
        currentSrc: 'data:image/png;base64,AAAA',
        naturalWidth: 500,
        naturalHeight: 500
      }
    )
  ];

  mockElementsBySelector.video = [
    withAttrs(
      { poster: 'https://cdn.example.com/poster.jpg' },
      {
        currentSrc: 'blob:https://example.com/abc',
        videoWidth: 1280,
        videoHeight: 720,
        duration: 42
      }
    ),
    withAttrs(
      { poster: 'javascript:alert(1)' },
      {
        currentSrc: 'https://cdn.example.com/clip.mp4',
        videoWidth: 1920,
        videoHeight: 1080,
        duration: 15
      }
    )
  ];

  mockElementsBySelector.audio = [
    withAttrs(
      {},
      {
        currentSrc: 'https://cdn.example.com/track.mp3',
        duration: 180
      }
    )
  ];

  mockElementsBySelector['a[href]'] = [
    withAttrs({ href: 'https://cdn.example.com/download/archive.mp4' }, { textContent: 'Archive MP4' }),
    withAttrs({ href: 'https://cdn.example.com/page.html' }, { textContent: 'HTML Link' })
  ];

  const result = globalThis.window.__mediaHarvestScan(DEFAULT_CFG);
  assert.equal(result.pageTitle, 'Sample Gallery');
  assert.equal(result.hasBlobVideo, true);
  assert.deepEqual(
    result.items.map((i) => i.url),
    [
      'https://cdn.example.com/poster.jpg',
      'https://cdn.example.com/clip.mp4',
      'https://cdn.example.com/track.mp3',
      'https://cdn.example.com/photo.jpg',
      'https://cdn.example.com/download/archive.mp4'
    ]
  );

  assert.equal(result.videoElements.length, 2);
  assert.equal(result.videoElements[0].poster, 'https://cdn.example.com/poster.jpg');
  // Unsafe javascript: poster URL must be dropped from videoElements metadata
  assert.equal(result.videoElements[1].poster, '');
});

test('dom_scanner extracts highest-resolution candidate from srcset and picture sources including URL commas', () => {
  const pictureSources = [
    withAttrs({
      srcset: 'https://cdn.example.com/img/w_400,q_80/hero.avif 400w, https://cdn.example.com/img/w_1600,q_80/hero.avif 1600w'
    })
  ];
  const fakePicture = {
    querySelectorAll: (sel) => (sel === 'source[srcset]' ? pictureSources : [])
  };

  mockElementsBySelector.img = [
    withAttrs(
      {
        alt: 'Responsive Hero',
        srcset: 'https://cdn.example.com/img/low.jpg 1x, https://cdn.example.com/img/hd.jpg 2x'
      },
      {
        currentSrc: 'https://cdn.example.com/img/low.jpg',
        naturalWidth: 400,
        naturalHeight: 300,
        closest: (sel) => (sel === 'picture' ? fakePicture : null)
      }
    )
  ];

  const result = globalThis.window.__mediaHarvestScan(DEFAULT_CFG);
  // low.jpg is the displayed declared candidate: an alternate of the one card, not a card of its own.
  assert.deepEqual(result.items.map((i) => i.url), ['https://cdn.example.com/img/hd.jpg']);
  assert.ok(result.items[0].alternateUrls.includes('https://cdn.example.com/img/low.jpg'));

  // When picture source uses w descriptor exceeding 2000 (3000w > 2x*1000=2000), picture source wins
  pictureSources[0] = withAttrs({
    srcset: 'https://cdn.example.com/img/ultra.avif 3000w'
  });
  const ultraResult = globalThis.window.__mediaHarvestScan(DEFAULT_CFG);
  assert.equal(ultraResult.items[0].url, 'https://cdn.example.com/img/ultra.avif');
});

test('dom_scanner captures subtitle <track> elements and subtitle anchor links', () => {
  mockElementsBySelector['track[src]'] = [
    withAttrs({ src: '/subs/en.vtt', srclang: 'en', label: 'English' })
  ];
  mockElementsBySelector['a[href]'] = [
    withAttrs({ href: '/captions/movie.srt' }, { textContent: 'French Subtitles' })
  ];

  const result = globalThis.window.__mediaHarvestScan({
    ...DEFAULT_CFG,
    mediaTypes: {
      ...DEFAULT_CFG.mediaTypes,
      SUBTITLE: 'subtitle'
    },
    subtitleExtensions: ['vtt', 'srt']
  });

  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].type, 'subtitle');
  assert.equal(result.items[0].url, 'https://example.com/subs/en.vtt');
  assert.equal(result.items[0].title, 'English - en');
  assert.equal(result.items[1].type, 'subtitle');
  assert.equal(result.items[1].url, 'https://example.com/captions/movie.srt');
});

test('dom_scanner traverses open Shadow DOM, meta tags, JSON-LD, and CSS background-image URLs', () => {
  const shadowImg = withAttrs(
    { src: 'https://cdn.example.com/shadow-pic.png', alt: 'Shadow Image' },
    { naturalWidth: 320, naturalHeight: 240 }
  );
  const shadowHost = {
    shadowRoot: {
      querySelectorAll: (sel) => {
        if (sel === 'img') {
          return [shadowImg];
        }
        return [];
      }
    }
  };
  const bgElement = {
    getBoundingClientRect: () => ({ width: 400, height: 300 }),
    __bg: 'url("https://cdn.example.com/bg-hero.webp")'
  };
  const prevGetComputedStyle = globalThis.window.getComputedStyle;
  globalThis.window.getComputedStyle = (el) => ({ backgroundImage: el.__bg || 'none' });

  mockElementsBySelector['*'] = [shadowHost];
  mockElementsBySelector['meta[property], meta[name]'] = [
    withAttrs({ property: 'og:video', content: 'https://cdn.example.com/og-clip.mp4' }),
    withAttrs({ name: 'twitter:image', content: 'https://cdn.example.com/og-thumb.jpg' })
  ];
  mockElementsBySelector['script[type="application/ld+json"]'] = [
    {
      textContent: JSON.stringify({
        '@type': 'VideoObject',
        name: 'LD Sample Title',
        contentUrl: 'https://cdn.example.com/ld-video.mp4',
        thumbnailUrl: 'https://cdn.example.com/ld-thumb.jpg'
      })
    }
  ];
  mockElementsBySelector['div, section, article, figure, span, a'] = [bgElement];

  try {
    const result = globalThis.window.__mediaHarvestScan(DEFAULT_CFG);
    const urls = result.items.map((item) => item.url);
    assert.ok(urls.includes('https://cdn.example.com/shadow-pic.png'));
    assert.ok(urls.includes('https://cdn.example.com/og-clip.mp4'));
    assert.ok(urls.includes('https://cdn.example.com/og-thumb.jpg'));
    assert.ok(urls.includes('https://cdn.example.com/ld-video.mp4'));
    assert.ok(urls.includes('https://cdn.example.com/ld-thumb.jpg'));
    assert.ok(urls.includes('https://cdn.example.com/bg-hero.webp'));
  } finally {
    globalThis.window.getComputedStyle = prevGetComputedStyle;
    mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };
  }
});

test('dom_scanner extracts inline <svg> with <use> symbol resolution and CSS svg data URIs', () => {
  const clonedDefs = {
    children: [],
    appendChild(node) { this.children.push(node); }
  };
  const symbolDefNode = {
    tagName: 'SYMBOL',
    cloneNode: () => ({ tagName: 'SYMBOL', outerHTML: '<symbol id="brand-mark"><path d="M1 1"/></symbol>' })
  };
  const svgAttrs = { viewBox: '0 0 48 48', 'aria-label': 'Brand Icon', onclick: 'evil()' };
  const svgUseEl = withAttrs({ href: '#brand-mark' });
  const scriptEl = { removed: false, remove() { this.removed = true; } };
  const inlineSvgEl = {
    getAttribute: (name) => (Object.hasOwn(svgAttrs, name) ? svgAttrs[name] : null),
    setAttribute: (name, val) => { svgAttrs[name] = String(val); },
    querySelectorAll: (sel) => {
      if (sel.includes('path')) {
        return [svgUseEl];
      }
      if (sel === 'use') {
        return [svgUseEl];
      }
      if (sel === 'script') {
        return [scriptEl];
      }
      return [];
    },
    querySelector: () => null,
    getBoundingClientRect: () => ({ width: 48, height: 48 }),
    insertBefore: () => {},
    cloneNode: () => ({
      ...inlineSvgEl,
      outerHTML: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" onclick="evil()"><defs><symbol id="brand-mark"><path d="M1 1"/></symbol></defs><use href="#brand-mark"/></svg>'
    })
  };
  const bgSvgEl = {
    getBoundingClientRect: () => ({ width: 120, height: 120 }),
    __bg: 'url("data:image/svg+xml;charset=utf-8,%3Csvg%3E%3Crect%20width%3D%2210%22%2F%3E%3C%2Fsvg%3E")'
  };

  const prevGetById = globalThis.document.getElementById;
  const prevCreateNs = globalThis.document.createElementNS;
  const prevGetComputedStyle = globalThis.window.getComputedStyle;
  globalThis.document.getElementById = (id) => (id === 'brand-mark' ? symbolDefNode : null);
  globalThis.document.createElementNS = () => clonedDefs;
  globalThis.window.getComputedStyle = (el) => ({ backgroundImage: el.__bg || 'none' });

  mockElementsBySelector.svg = [inlineSvgEl];
  mockElementsBySelector['div, section, article, figure, span, a'] = [bgSvgEl];

  try {
    const result = globalThis.window.__mediaHarvestScan(DEFAULT_CFG);
    const svgItems = result.items.filter((i) => i.ext === 'svg');
    assert.equal(svgItems.length, 2);
    const inlineItem = svgItems.find((i) => i.title === 'Brand Icon');
    assert.ok(inlineItem);
    assert.ok(inlineItem.url.startsWith('data:image/svg+xml;charset=utf-8,'));
    assert.equal(inlineItem.svgMarkup.includes('onclick='), false);
    assert.equal(scriptEl.removed, true);
    assert.equal(clonedDefs.children.length, 1);
    assert.ok(svgItems.some((i) => i.url.includes('%3Crect')));
  } finally {
    globalThis.document.getElementById = prevGetById;
    globalThis.document.createElementNS = prevCreateNs;
    globalThis.window.getComputedStyle = prevGetComputedStyle;
    mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };
  }
});

test('dom_scanner captures non-tainted canvas, CSS mask-image, and external <use href> SVG sprites', () => {
  const longPngDataUrl = `data:image/png;base64,${'A'.repeat(220)}`;
  const validCanvas = withAttrs(
    { 'aria-label': 'Chart Snapshot' },
    {
      width: 320,
      height: 200,
      toDataURL: () => longPngDataUrl
    }
  );
  const taintedCanvas = {
    width: 300,
    height: 300,
    toDataURL: () => {
      throw new Error('SecurityError');
    }
  };
  const maskBtnEl = {
    getBoundingClientRect: () => ({ width: 128, height: 128 }),
    __mask: 'url("https://cdn.example.com/icons/mask-logo.svg")'
  };
  const externalUseEl = withAttrs({ href: '/sprites/ui.svg#arrow-right' });
  const spriteSvgAttrs = { viewBox: '0 0 120 120' };
  const externalUseSvgEl = {
    getAttribute: (name) => (Object.hasOwn(spriteSvgAttrs, name) ? spriteSvgAttrs[name] : null),
    setAttribute: (name, val) => { spriteSvgAttrs[name] = String(val); },
    querySelectorAll: (sel) => {
      if (sel.includes('path') || sel === 'use') {
        return [externalUseEl];
      }
      return [];
    },
    querySelector: () => null,
    getBoundingClientRect: () => ({ width: 120, height: 120 }),
    cloneNode: () => ({
      ...externalUseSvgEl,
      outerHTML: '<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg"><use href="/sprites/ui.svg#arrow-right"/></svg>'
    })
  };

  const prevGetComputedStyle = globalThis.window.getComputedStyle;
  globalThis.window.getComputedStyle = (el) => ({ backgroundImage: 'none', maskImage: el.__mask || 'none' });
  mockElementsBySelector.canvas = [validCanvas, taintedCanvas];
  mockElementsBySelector['button, i'] = [maskBtnEl];
  mockElementsBySelector.svg = [externalUseSvgEl];

  try {
    const result = globalThis.window.__mediaHarvestScan({
      ...DEFAULT_CFG,
      minRasterDataUriLength: 200
    });
    const urls = result.items.map((item) => item.url);
    assert.ok(urls.includes(longPngDataUrl));
    assert.ok(urls.includes('https://cdn.example.com/icons/mask-logo.svg'));
    assert.ok(urls.includes('https://example.com/sprites/ui.svg'));
    assert.ok(urls.includes('https://example.com/sprites/ui.svg#arrow-right'));
    const symbolItem = result.items.find((item) => item.url === 'https://example.com/sprites/ui.svg#arrow-right');
    assert.equal(symbolItem.svgSpriteUrl, 'https://example.com/sprites/ui.svg');
    assert.equal(symbolItem.svgSymbolId, 'arrow-right');
    assert.equal(symbolItem.suggestedFilename, 'arrow-right.svg');
    const canvasItem = result.items.find((item) => item.url === longPngDataUrl);
    assert.equal(canvasItem.ext, 'png');
    assert.equal(canvasItem.title, 'Chart Snapshot');
  } finally {
    globalThis.window.getComputedStyle = prevGetComputedStyle;
    mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };
  }
});

test('dom_scanner local canvas defaults equal LIMITS and cap count and pixel size', () => {
  const serialized = [];
  const makeCanvas = (id, width, height) => ({
    width,
    height,
    toDataURL: () => {
      serialized.push(id);
      return `data:image/png;base64,${'A'.repeat(220)}${id}`;
    }
  });
  const oversize = makeCanvas('big', 4097, 4096);
  const atLimit = makeCanvas('edge', 4096, 4096);
  const many = Array.from({ length: LIMITS.MAX_SCAN_CANVASES + 4 }, (_, i) => makeCanvas(`c${i}`, 320, 200));
  mockElementsBySelector.canvas = [oversize, atLimit, ...many];
  try {
    // No injected canvas limits: the scanner's own defaults apply and must mirror LIMITS.
    globalThis.window.__mediaHarvestScan({ ...DEFAULT_CFG, minRasterDataUriLength: 200 });
    assert.equal(serialized.includes('big'), false);
    assert.equal(LIMITS.MAX_SCAN_CANVAS_PIXELS, 4096 * 4096);
    assert.equal(serialized.length, LIMITS.MAX_SCAN_CANVASES);
    assert.deepEqual(serialized, ['edge', ...many.slice(0, LIMITS.MAX_SCAN_CANVASES - 1).map((_, i) => `c${i}`)]);
  } finally {
    mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };
  }
});

test('dom_scanner counts only serialized canvases, tainted attempts are bounded separately', () => {
  const attempts = [];
  const tainted = (id) => ({
    width: 320,
    height: 200,
    toDataURL: () => {
      attempts.push(id);
      throw new Error('SecurityError');
    }
  });
  const good = (id) => ({
    width: 320,
    height: 200,
    toDataURL: () => {
      attempts.push(id);
      return `data:image/png;base64,${'A'.repeat(220)}${id}`;
    }
  });
  const bad = Array.from({ length: 8 }, (_, i) => tainted(`t${i}`));
  mockElementsBySelector.canvas = [...bad, good('g0'), good('g1')];
  try {
    const result = globalThis.window.__mediaHarvestScan({ ...DEFAULT_CFG, minRasterDataUriLength: 200 });
    const urls = result.items.filter((item) => item.url.startsWith('data:image/png')).map((item) => item.url.slice(-2));
    assert.deepEqual(urls, ['g0', 'g1']);

    // Tainted attempts are capped by LIMITS.MAX_SCAN_CANVAS_ATTEMPTS (local default mirrors it).
    attempts.length = 0;
    const flood = Array.from({ length: LIMITS.MAX_SCAN_CANVAS_ATTEMPTS + 10 }, (_, i) => tainted(`f${i}`));
    mockElementsBySelector.canvas = [...flood, good('late')];
    globalThis.window.__mediaHarvestScan({ ...DEFAULT_CFG, minRasterDataUriLength: 200 });
    assert.equal(LIMITS.MAX_SCAN_CANVAS_ATTEMPTS, 32);
    assert.equal(attempts.length, LIMITS.MAX_SCAN_CANVAS_ATTEMPTS);
    assert.equal(attempts.includes('late'), false);
  } finally {
    mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };
  }
});

test('dom_scanner honours the injected maxShadowScanRoots and maxCssBgElements limits', () => {
  const shadowImg = withAttrs(
    { src: 'https://cdn.example.com/limited-shadow.png', alt: 'Shadow' },
    { naturalWidth: 320, naturalHeight: 240 }
  );
  const shadowHost = {
    shadowRoot: {
      querySelectorAll: (sel) => (sel === 'img' ? [shadowImg] : [])
    }
  };
  const bgElement = {
    getBoundingClientRect: () => ({ width: 400, height: 300 }),
    __bg: 'url("https://cdn.example.com/limited-bg.webp")'
  };
  const prevGetComputedStyle = globalThis.window.getComputedStyle;
  globalThis.window.getComputedStyle = (el) => ({ backgroundImage: el.__bg || 'none' });
  mockElementsBySelector['*'] = [shadowHost];
  mockElementsBySelector['div, section, article, figure, span, a'] = [bgElement];

  try {
    const limited = globalThis.window.__mediaHarvestScan({ ...DEFAULT_CFG, maxShadowScanRoots: 1, maxCssBgElements: 0 });
    const limitedUrls = limited.items.map((item) => item.url);
    assert.equal(limitedUrls.includes('https://cdn.example.com/limited-shadow.png'), false);
    assert.equal(limitedUrls.includes('https://cdn.example.com/limited-bg.webp'), false);

    const open = globalThis.window.__mediaHarvestScan({ ...DEFAULT_CFG, maxShadowScanRoots: 5, maxCssBgElements: 5 });
    const openUrls = open.items.map((item) => item.url);
    assert.ok(openUrls.includes('https://cdn.example.com/limited-shadow.png'));
    assert.ok(openUrls.includes('https://cdn.example.com/limited-bg.webp'));
  } finally {
    globalThis.window.getComputedStyle = prevGetComputedStyle;
    mockElementsBySelector = { img: [], video: [], audio: [], 'a[href]': [] };
  }
});

const CDN = 'https://cdn.example.com';

function pictureOf(sources) {
  const elements = sources.map((attrs) => withAttrs(attrs));
  const picture = {
    querySelectorAll: (sel) => {
      const attr = /^source\[([a-z-]+)\]$/.exec(sel);
      return attr ? elements.filter((el) => el.getAttribute(attr[1]) !== null) : [];
    }
  };
  return (sel) => (sel === 'picture' ? picture : null);
}

function scanImages(images, config = {}) {
  mockElementsBySelector.img = images;
  return globalThis.window.__mediaHarvestScan({ ...DEFAULT_CFG, ...config });
}

const urlsOf = (result) => result.items.map((item) => item.url);

test('dom_scanner lists one card per <img>, sized from the w descriptor of the best candidate', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/a-400.jpg 400w, ${CDN}/a-1600.jpg 1600w`, src: `${CDN}/a-400.jpg` },
      { currentSrc: `${CDN}/a-400.jpg`, naturalWidth: 400, naturalHeight: 300 }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/a-1600.jpg`]);
  assert.equal(result.items[0].width, 1600);
  assert.equal(result.items[0].height, 1200);
  assert.deepEqual(result.items[0].alternateUrls, [`${CDN}/a-400.jpg`]);
});

test('dom_scanner corrects the natural size by the density ratio and reports 0 without one', () => {
  const srcset = `${CDN}/d-1.jpg 1x, ${CDN}/d-3.jpg 3x`;
  const result = scanImages([
    withAttrs({ srcset }, { currentSrc: `${CDN}/d-1.jpg`, naturalWidth: 200, naturalHeight: 150 }),
    withAttrs({ srcset: `${CDN}/u-400.jpg 400w, ${CDN}/u-800.jpg 800w` }, { currentSrc: `${CDN}/u-400.jpg` })
  ]);
  assert.deepEqual(
    result.items.map((item) => [item.url, item.width, item.height]),
    [[`${CDN}/d-3.jpg`, 600, 450], [`${CDN}/u-800.jpg`, 0, 0]]
  );
});

test('dom_scanner keeps a src outside the srcset, which may be a larger original', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/b-400.jpg 400w, ${CDN}/b-800.jpg 800w`, src: `${CDN}/b-original.jpg` },
      { currentSrc: `${CDN}/b-original.jpg`, naturalWidth: 3000, naturalHeight: 2000 }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/b-800.jpg`, `${CDN}/b-original.jpg`]);
  assert.equal(result.items[0].alternateUrls.includes(`${CDN}/b-original.jpg`), false);
});

test('dom_scanner adds at most one extra card for art-directed sources', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/wide-800.jpg 800w, ${CDN}/wide-1600.jpg 1600w` },
      {
        currentSrc: `${CDN}/wide-800.jpg`,
        naturalWidth: 800,
        naturalHeight: 400,
        closest: pictureOf([
          { media: '(max-width: 600px)', srcset: `${CDN}/tall-300.jpg 300w, ${CDN}/tall-900.jpg 900w` },
          { media: '(max-width: 300px)', srcset: `${CDN}/tiny-crop.jpg 200w` }
        ])
      }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/wide-1600.jpg`, `${CDN}/tall-900.jpg`]);
  assert.deepEqual(result.items[1].alternateUrls, [`${CDN}/tall-300.jpg`]);
});

test('dom_scanner bounds the alternates and keeps those of every <img> naming one best candidate', () => {
  const make = (names) => withAttrs(
    { srcset: names.map((name, index) => `${CDN}/${name}.jpg ${index + 1}00w`).join(', ') },
    { naturalWidth: 400, naturalHeight: 400 }
  );
  const merged = scanImages([make(['s1', 'best']), make(['s2', 'best'])]);
  assert.deepEqual(merged.items.map((item) => item.alternateUrls), [[`${CDN}/s1.jpg`, `${CDN}/s2.jpg`]]);

  const capped = scanImages([make(['c1', 'c2', 'c3', 'c4'])], { maxAlternateUrls: 2 });
  assert.deepEqual(capped.items[0].alternateUrls, [`${CDN}/c3.jpg`, `${CDN}/c2.jpg`]);
});

const PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const sizesOf = (result) => result.items.map((item) => [item.url, item.width, item.height]);

/** An <img> whose script loader has not run yet: it shows a 1x1 placeholder. */
function lazyImage(attrs, extra = {}) {
  return withAttrs(
    { src: PLACEHOLDER, ...attrs },
    { currentSrc: PLACEHOLDER, naturalWidth: 1, naturalHeight: 1, ...extra }
  );
}

test('dom_scanner lists script lazy-loaded images that only show a placeholder', () => {
  const result = scanImages([
    lazyImage({ 'data-src': `${CDN}/l1.jpg`, width: '800', height: '600' }),
    lazyImage({ 'data-srcset': `${CDN}/l2-400.jpg 400w, ${CDN}/l2-1600.jpg 1600w`, width: '400', height: '300' }),
    lazyImage({ 'data-original': `${CDN}/l3.jpg` }),
    lazyImage({ 'data-lazy-src': `${CDN}/l4.jpg`, 'data-lazy-srcset': `${CDN}/l4-900.jpg 900w` }),
    lazyImage({}, { closest: pictureOf([{ 'data-srcset': `${CDN}/l5.avif 700w` }]) })
  ]);
  assert.deepEqual(sizesOf(result), [
    [`${CDN}/l1.jpg`, 800, 600],
    [`${CDN}/l2-1600.jpg`, 1600, 1200],
    [`${CDN}/l3.jpg`, 0, 0],
    [`${CDN}/l4-900.jpg`, 900, 0],
    [`${CDN}/l4.jpg`, 0, 0],
    [`${CDN}/l5.avif`, 700, 0]
  ]);
  assert.deepEqual(result.items[1].alternateUrls, [`${CDN}/l2-400.jpg`]);
});

test('dom_scanner lists only the lazy address behind a tiny http placeholder', () => {
  const result = scanImages([
    withAttrs(
      { src: `${CDN}/spacer.gif`, 'data-src': `${CDN}/real.jpg` },
      { naturalWidth: 1, naturalHeight: 1 }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/real.jpg`]);
});

test('dom_scanner puts a differing lazy address before a real displayed image', () => {
  const result = scanImages([
    withAttrs(
      { src: `${CDN}/shown.jpg`, 'data-original': `${CDN}/full.jpg` },
      { naturalWidth: 640, naturalHeight: 480 }
    ),
    withAttrs(
      { srcset: `${CDN}/m-640.jpg 640w`, 'data-srcset': `${CDN}/m-640.jpg 640w, ${CDN}/m-2000.jpg 2000w` },
      { currentSrc: `${CDN}/m-640.jpg`, naturalWidth: 640, naturalHeight: 480 }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/full.jpg`, `${CDN}/shown.jpg`, `${CDN}/m-2000.jpg`]);
  assert.deepEqual(result.items[2].alternateUrls, [`${CDN}/m-640.jpg`]);
});

test('dom_scanner keeps a lazy address apart when declared candidates outrank it', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/n-640.jpg 640w, ${CDN}/n-1600.jpg 1600w`, 'data-src': `${CDN}/n-other.jpg` },
      { currentSrc: `${CDN}/n-640.jpg`, naturalWidth: 640, naturalHeight: 480 }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/n-1600.jpg`, `${CDN}/n-other.jpg`]);
});

test('dom_scanner lists once an image that already displays its lazy address', () => {
  const result = scanImages([
    withAttrs(
      { src: `${CDN}/done.jpg`, 'data-src': `${CDN}/done.jpg` },
      { naturalWidth: 640, naturalHeight: 480 }
    )
  ]);
  assert.deepEqual(sizesOf(result), [[`${CDN}/done.jpg`, 640, 480]]);
});

test('dom_scanner ignores lazy values that are not one usable http address', () => {
  const values = [
    'https://cdn.example.com/{width}/a.jpg',
    'https://cdn.example.com/%7Bwidth%7D/a.jpg',
    'https://cdn.example.com/a[1].jpg',
    'first.jpg second.jpg',
    'data:image/png;base64,AAAA',
    'blob:https://example.com/x',
    'javascript:alert(1)',
    'ftp://cdn.example.com/a.jpg',
    'true'
  ];
  const result = scanImages([
    ...values.map((value) => lazyImage({ 'data-original': value })),
    lazyImage({ 'data-srcset': 'https://cdn.example.com/{width}.jpg 400w' }),
    lazyImage({ 'data-srcset': 'true, javascript:alert(1) 2x' })
  ]);
  assert.deepEqual(urlsOf(result), []);
});

test('dom_scanner resolves lazy addresses against the document base', () => {
  globalThis.document.baseURI = 'https://static.example.com/assets/';
  try {
    const result = scanImages([lazyImage({ 'data-src': 'photo.jpg' })]);
    assert.deepEqual(urlsOf(result), ['https://static.example.com/assets/photo.jpg']);
  } finally {
    delete globalThis.document.baseURI;
  }
});

test('dom_scanner applies the minimum size to lazy images only when their size is declared', () => {
  const result = scanImages([
    lazyImage({ 'data-src': `${CDN}/badge.png`, width: '24', height: '24' }),
    lazyImage({ 'data-src': `${CDN}/fluid.jpg`, width: '100%', height: '24' })
  ]);
  assert.deepEqual(sizesOf(result), [[`${CDN}/fluid.jpg`, 0, 0]]);
});

test('dom_scanner reports the addresses it rejected for their displayed size, within bounds', () => {
  const sized = (name, side, extra = {}) => withAttrs(
    { src: `${CDN}/${name}` },
    { naturalWidth: side, naturalHeight: side, ...extra }
  );
  const result = scanImages([
    sized('icon.png', 16),
    sized('photo.jpg', 640),
    sized('loading.png', 16, { complete: false }),
    withAttrs({ src: `${CDN}/unknown.png` }),
    withAttrs({ src: `${CDN}/boxed.png` }, { width: 16, height: 16 })
  ]);
  assert.deepEqual(result.rejectedImageUrls, [`${CDN}/icon.png`]);

  const capped = scanImages(
    [sized('i1.png', 16), sized('i2.png', 16), sized('i3.png', 16)],
    { maxRejectedImageUrls: 2 }
  );
  assert.deepEqual(capped.rejectedImageUrls, [`${CDN}/i1.png`, `${CDN}/i2.png`]);
});

/** The merge the service worker applies to a scan and the images it saw on the network. */
function mergeWithNetwork(result, urls) {
  const network = urls.map((url) => ({
    url,
    type: 'image',
    source: 'network',
    ext: url.endsWith('.svg') ? 'svg' : 'jpg'
  }));
  const listed = pruneDomCoveredImages(
    deduplicateMedia([...network, ...result.items]),
    result.items,
    result.rejectedImageUrls
  );
  return listed.map((item) => item.url).sort();
}

test('dom_scanner never rejects a srcset candidate for its density-corrected natural size', () => {
  // srcset="big.jpg 1600w" sizes="50px": the browser reports the 1600 px file as 50 px wide.
  for (const minImageDimensionPx of [64, 500]) {
    const result = scanImages([
      withAttrs(
        { srcset: `${CDN}/big.jpg 1600w`, sizes: '50px', src: `${CDN}/big.jpg` },
        { currentSrc: `${CDN}/big.jpg`, naturalWidth: 50, naturalHeight: 40 }
      )
    ], { minImageDimensionPx });
    assert.deepEqual(sizesOf(result), [[`${CDN}/big.jpg`, 1600, 1280]]);
    assert.deepEqual(mergeWithNetwork(result, [`${CDN}/big.jpg`]), [`${CDN}/big.jpg`]);
  }
});

test('dom_scanner keeps a picture whose src is small when a declared width reaches the minimum', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/w-1600.jpg 1600w`, src: `${CDN}/w-small.jpg` },
      { currentSrc: `${CDN}/w-small.jpg`, naturalWidth: 32, naturalHeight: 32 }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/w-1600.jpg`, `${CDN}/w-small.jpg`]);
  assert.deepEqual(result.rejectedImageUrls, []);
});

test('dom_scanner never rejects an SVG for its size, and the merge never prunes one', () => {
  const result = scanImages([
    withAttrs({ src: `${CDN}/logo.svg` }, { naturalWidth: 16, naturalHeight: 16 })
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/logo.svg`]);
  assert.deepEqual(result.rejectedImageUrls, []);
  const fromNetwork = { items: [], rejectedImageUrls: [`${CDN}/mark.svg`] };
  assert.deepEqual(mergeWithNetwork(fromNetwork, [`${CDN}/mark.svg`]), [`${CDN}/mark.svg`]);
});

test('dom_scanner lists the largest source of a <picture> whose media only choose a size', () => {
  const result = scanImages([
    withAttrs(
      { src: `${CDN}/hero-500.jpg` },
      {
        currentSrc: `${CDN}/hero-1000.jpg`,
        naturalWidth: 1000,
        naturalHeight: 500,
        closest: pictureOf([
          { media: '(min-width: 1200px)', srcset: `${CDN}/hero-2000.jpg` },
          { media: '(min-width: 600px)', srcset: `${CDN}/hero-1000.jpg` }
        ])
      }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/hero-2000.jpg`, `${CDN}/hero-1000.jpg`]);
});

test('dom_scanner keeps the displayed picture apart when only one of two candidates has a width', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/p-640.jpg 640w` },
      {
        currentSrc: `${CDN}/full.webp`,
        naturalWidth: 2000,
        naturalHeight: 1000,
        closest: pictureOf([{ srcset: `${CDN}/full.webp` }])
      }
    )
  ]);
  assert.deepEqual(sizesOf(result), [[`${CDN}/p-640.jpg`, 640, 320], [`${CDN}/full.webp`, 2000, 1000]]);
  assert.equal(result.items[0].alternateUrls, undefined);
});

test('dom_scanner accepts an h descriptor beside the width', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/s.jpg 300w 200h, ${CDN}/l.jpg 1200w 800h` },
      { currentSrc: `${CDN}/s.jpg`, naturalWidth: 300, naturalHeight: 200 }
    )
  ]);
  assert.deepEqual(sizesOf(result), [[`${CDN}/l.jpg`, 1200, 800]]);
});

test('dom_scanner reads the declared widths of a picture that has not loaded yet', () => {
  const result = scanImages([
    withAttrs(
      { loading: 'lazy', srcset: `${CDN}/a-2000.jpg 2000w`, 'data-src': `${CDN}/a.jpg` },
      { currentSrc: '', naturalWidth: 0, naturalHeight: 0, complete: false }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/a-2000.jpg`, `${CDN}/a.jpg`]);
});

/** A loaded picture showing one address, as the browser reports it. */
function picture(attrs, currentSrc, side, extra = {}) {
  return withAttrs(attrs, { currentSrc, naturalWidth: side, naturalHeight: side, ...extra });
}

test('dom_scanner hides a picture no size of which reaches the minimum', () => {
  const tiny = [
    picture({ src: `${CDN}/icon.png` }, `${CDN}/icon.webp`, 24, {
      closest: pictureOf([{ type: 'image/webp', srcset: `${CDN}/icon.webp` }])
    }),
    // A 2x screen: the 45 px file is reported as 23 px wide.
    picture({ src: `${CDN}/23px.png`, srcset: `${CDN}/45px.png 2x` }, `${CDN}/45px.png`, 23),
    picture({ srcset: `${CDN}/s16.png 16w, ${CDN}/s32.png 32w` }, `${CDN}/s32.png`, 32),
    picture({ srcset: `${CDN}/pixel.gif` }, `${CDN}/pixel.gif`, 1)
  ];
  const result = scanImages(tiny, { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), []);
  assert.deepEqual(result.rejectedImageUrls, [
    `${CDN}/icon.webp`, `${CDN}/45px.png`, `${CDN}/s32.png`, `${CDN}/pixel.gif`
  ]);
});

test('dom_scanner lists the large candidate of a picture whose displayed file is too small', () => {
  for (const [small, large, side, minImageDimensionPx] of [
    ['50px.jpg', '100px.jpg', 50, 64], ['220px.jpg', '440px.jpg', 220, 300]
  ]) {
    const result = scanImages(
      [picture({ src: `${CDN}/${small}`, srcset: `${CDN}/${large} 2x` }, `${CDN}/${small}`, side)],
      { minImageDimensionPx }
    );
    assert.deepEqual(sizesOf(result), [[`${CDN}/${large}`, side * 2, side * 2]]);
  }
});

test('dom_scanner lets the displayed candidate win a tie', () => {
  const result = scanImages([
    picture({ srcset: `${CDN}/400.jpg` }, `${CDN}/800.jpg`, 800, {
      closest: pictureOf([{ srcset: `${CDN}/800.jpg` }])
    })
  ]);
  // A candidate without descriptor is 1x everywhere: both are the same size.
  assert.deepEqual(urlsOf(result), [`${CDN}/800.jpg`]);
});

test('dom_scanner applies the inline SVG minimum to SVG images', () => {
  const result = scanImages([
    picture({ src: `${CDN}/dot.svg` }, `${CDN}/dot.svg`, 1),
    picture({ src: `${CDN}/mark.svg` }, `${CDN}/mark.svg`, 16)
  ], { minImageDimensionPx: 64, minSvgDimensionPx: 12 });
  assert.deepEqual(urlsOf(result), [`${CDN}/mark.svg`]);
});

test('dom_scanner keeps a large data: picture that also has a lazy address', () => {
  const inline = `data:image/png;base64,${'A'.repeat(240)}`;
  const result = scanImages([picture({ src: inline, 'data-src': `${CDN}/other.jpg` }, inline, 900)]);
  assert.deepEqual(urlsOf(result), [`${CDN}/other.jpg`, inline]);
});

/** WebP source and JPEG img, each with a 1x and a 2x file, the source writing its 1x without descriptor. */
function webpAndJpeg(currentSrc, naturalWidth, naturalHeight) {
  return withAttrs(
    { src: `${CDN}/p_300.jpg`, srcset: `${CDN}/p_600.jpg 2x`, width: '300' },
    {
      currentSrc,
      naturalWidth,
      naturalHeight,
      closest: pictureOf([{ type: 'image/webp', srcset: `${CDN}/p_300.webp, ${CDN}/p_600.webp 2x` }])
    }
  );
}

test('dom_scanner lists one card for a bare 1x beside a 2x in two formats, on a 1x screen', () => {
  const result = scanImages([webpAndJpeg(`${CDN}/p_300.webp`, 300, 166)]);
  assert.deepEqual(sizesOf(result), [[`${CDN}/p_600.jpg`, 600, 332]]);
});

test('dom_scanner lists one card for a bare 1x beside a 2x in two formats, on a 2x screen', () => {
  const result = scanImages([webpAndJpeg(`${CDN}/p_600.webp`, 300, 166)]);
  assert.deepEqual(sizesOf(result), [[`${CDN}/p_600.webp`, 600, 332]]);
});

test('dom_scanner gives no card to a candidate beaten in its own list when a larger file is listed', () => {
  const result = scanImages([
    withAttrs(
      { srcset: `${CDN}/q_3000.jpg 3000w` },
      {
        currentSrc: `${CDN}/q_300.webp`,
        naturalWidth: 300,
        naturalHeight: 200,
        closest: pictureOf([{ srcset: `${CDN}/q_300.webp, ${CDN}/q_600.webp 2x` }])
      }
    )
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/q_3000.jpg`]);
});

const FORMATS = ['avif', 'webp'];

/** AVIF and WebP sources before a JPEG <img>, the AVIF file on screen, each list built by the caller. */
function threeFormats(name, srcsetOf, imgAttrs, side, extra = {}) {
  return withAttrs(
    { ...imgAttrs },
    {
      currentSrc: `${CDN}/${name}.avif`,
      naturalWidth: side,
      naturalHeight: side,
      closest: pictureOf(FORMATS.map((ext) => ({ type: `image/${ext}`, srcset: srcsetOf(ext) }))),
      ...extra
    }
  );
}

const bareFormats = (name, side) => threeFormats(name, (ext) => `${CDN}/${name}.${ext}`, { src: `${CDN}/${name}.jpg` }, side);
const numbered = (count) => Array.from({ length: count }, (_, index) => `n${index}`);

test('dom_scanner lists one card per photo of a three format page', () => {
  const names = numbered(40);
  const result = scanImages(names.map((name) => bareFormats(name, 640)));
  assert.deepEqual(urlsOf(result), names.map((name) => `${CDN}/${name}.avif`));
});

test('dom_scanner lists none of the small icons of a three format page', () => {
  const result = scanImages(numbered(30).map((name) => bareFormats(name, 24)), { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), []);
});

test('dom_scanner prefers the displayed bare candidate to a 1x of another list', () => {
  const result = scanImages([
    picture({ srcset: `${CDN}/t.jpg 1x` }, `${CDN}/t.webp`, 400, { closest: pictureOf([{ srcset: `${CDN}/t.webp` }]) })
  ]);
  assert.deepEqual(urlsOf(result), [`${CDN}/t.webp`]);
});

test('dom_scanner hides the dark variant of a small icon, and keeps the one of a large picture', () => {
  const themed = (name, side) => picture({ src: `${CDN}/${name}.png` }, `${CDN}/${name}.png`, side, {
    closest: pictureOf([{ media: '(prefers-color-scheme: dark)', srcset: `${CDN}/${name}-dark.png` }])
  });
  const icon = scanImages([themed('icon', 24)], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(icon), []);
  const large = scanImages([themed('photo', 640)], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(large), [`${CDN}/photo-dark.png`, `${CDN}/photo.png`]);
});

test('dom_scanner lists one card for three formats with 2x candidates on a 2x screen', () => {
  const on2x = (name, side) => threeFormats(
    name,
    (ext) => `${CDN}/${name}.${ext}, ${CDN}/${name}@2x.${ext} 2x`,
    { src: `${CDN}/${name}.jpg`, srcset: `${CDN}/${name}@2x.jpg 2x` },
    side,
    { currentSrc: `${CDN}/${name}@2x.avif` }
  );
  assert.deepEqual(sizesOf(scanImages([on2x('r', 300)])), [[`${CDN}/r@2x.avif`, 600, 600]]);
  assert.deepEqual(urlsOf(scanImages([on2x('r', 24)], { minImageDimensionPx: 64 })), []);
});

test('dom_scanner lists one card for three formats with width lists', () => {
  const widths = (name, ext) => `${CDN}/${name}-400.${ext} 400w, ${CDN}/${name}-800.${ext} 800w`;
  const result = scanImages([threeFormats(
    'v', (ext) => widths('v', ext), { srcset: widths('v', 'jpg') }, 400, { currentSrc: `${CDN}/v-400.avif` }
  )]);
  assert.deepEqual(sizesOf(result), [[`${CDN}/v-800.jpg`, 800, 800]]);
});

/** The same three formats before the browser has chosen one, as with loading="lazy" off screen. */
function unloadedFormats(name, box) {
  return threeFormats(name, (ext) => `${CDN}/${name}.${ext}`, { src: `${CDN}/${name}.jpg` }, 0, {
    currentSrc: '',
    complete: false,
    width: box,
    height: box
  });
}

test('dom_scanner lists one card for a three format picture that has not loaded', () => {
  const result = scanImages([unloadedFormats('lazy', 640)], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), [`${CDN}/lazy.jpg`]);
});

test('dom_scanner hides a small three format icon that has not loaded, as its box says', () => {
  const result = scanImages([unloadedFormats('dot', 24)], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), []);
});

test('dom_scanner hides the dark variant of a small picture declared with widths', () => {
  const result = scanImages([
    picture({ srcset: `${CDN}/w-16.png 16w, ${CDN}/w-32.png 32w` }, `${CDN}/w-32.png`, 32, {
      closest: pictureOf([{ media: '(prefers-color-scheme: dark)', srcset: `${CDN}/w-dark.png` }])
    })
  ], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), []);
});

const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
/** The lazysizes markup: a lazy WebP source and a JPEG <img>, with whatever the script has filled so far. */
function lazyPicture(name, { sourceAttrs, imgAttrs, currentSrc, side }) {
  return withAttrs(imgAttrs, {
    currentSrc,
    naturalWidth: side,
    naturalHeight: side,
    closest: pictureOf([{ type: 'image/webp', ...sourceAttrs }])
  });
}
const loadedByScript = (name, side) => lazyPicture(name, {
  sourceAttrs: { srcset: `${CDN}/${name}.webp`, 'data-srcset': `${CDN}/${name}.webp` },
  imgAttrs: { src: `${CDN}/${name}.jpg`, 'data-src': `${CDN}/${name}.jpg` },
  currentSrc: `${CDN}/${name}.webp`,
  side
});

test('dom_scanner lists one card per photo once a lazy loader has filled a picture', () => {
  const result = scanImages(numbered(40).map((name) => loadedByScript(name, 640)), { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), numbered(40).map((name) => `${CDN}/${name}.webp`));
});

test('dom_scanner lists none of the small icons a lazy loader has filled', () => {
  const result = scanImages(numbered(30).map((name) => loadedByScript(name, 24)), { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), []);
});

test('dom_scanner lists one card for a lazy picture the script has not loaded yet', () => {
  const result = scanImages([
    lazyPicture('p', {
      sourceAttrs: { 'data-srcset': `${CDN}/p.webp` },
      imgAttrs: { src: GIF, 'data-src': `${CDN}/p.jpg` },
      currentSrc: GIF,
      side: 1
    })
  ], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), [`${CDN}/p.webp`]);
});

test('dom_scanner keeps a larger data-src original beside the thumbnail of a picture', () => {
  const result = scanImages([
    lazyPicture('p', {
      sourceAttrs: { srcset: `${CDN}/thumb.webp` },
      imgAttrs: { src: `${CDN}/thumb.jpg`, 'data-src': `${CDN}/big.jpg` },
      currentSrc: `${CDN}/thumb.webp`,
      side: 200
    })
  ], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), [`${CDN}/thumb.webp`, `${CDN}/big.jpg`]);
});

test('dom_scanner lists the <img> fallback of a typed source before anything has loaded', () => {
  const result = scanImages([
    withAttrs({ src: `${CDN}/p.jpg` }, {
      currentSrc: '',
      naturalWidth: 0,
      naturalHeight: 0,
      complete: false,
      closest: pictureOf([{ type: 'image/jxl', srcset: `${CDN}/p.jxl` }])
    })
  ], { minImageDimensionPx: 64 });
  assert.deepEqual(urlsOf(result), [`${CDN}/p.jpg`]);
  assert.deepEqual(result.items[0].alternateUrls, [`${CDN}/p.jxl`]);
});

test('dom_scanner does not flag hasBlobVideo for EME DRM blob videos unless a clear blob video is also present', () => {
  mockElementsBySelector.video = [
    withAttrs({}, {
      currentSrc: 'blob:https://www.primevideo.com/drm-stream',
      mediaKeys: {},
      videoWidth: 1920,
      videoHeight: 1080,
      duration: 2700
    })
  ];
  const drmOnly = globalThis.window.__mediaHarvestScan(DEFAULT_CFG);
  assert.equal(drmOnly.hasBlobVideo, false);

  const restrictedXrayVideo = withAttrs({}, {
    currentSrc: 'blob:https://example.com/clear-stream',
    videoWidth: 1280,
    videoHeight: 720,
    duration: 60
  });
  Object.defineProperty(restrictedXrayVideo, 'mediaKeys', {
    get() {
      throw new Error('Permission denied to access property mediaKeys');
    }
  });
  mockElementsBySelector.video.push(restrictedXrayVideo);
  const withClear = globalThis.window.__mediaHarvestScan(DEFAULT_CFG);
  assert.equal(withClear.hasBlobVideo, true);
});
