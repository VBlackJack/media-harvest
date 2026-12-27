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

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const OVERLAY_COMMON_CODE = fs.readFileSync(path.join(ROOT, 'src/content/overlay_common.js'), 'utf8');
const SITE_OVERLAY_CODE = fs.readFileSync(path.join(ROOT, 'src/content/site_overlay.js'), 'utf8');

/**
 * Minimal manual clock: setTimeout and clearTimeout that only fire on advance().
 * @returns {{ setTimeout: Function, clearTimeout: Function, advance: (ms: number) => void }}
 */
function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout: (fn, delay) => {
      const id = nextId++;
      pending.set(id, { fn, at: now + (Number(delay) || 0) });
      return id;
    },
    clearTimeout: (id) => {
      pending.delete(id);
    },
    advance: (ms) => {
      const target = now + ms;
      for (;;) {
        let nextId2 = null;
        for (const [id, entry] of pending) {
          if (entry.at <= target && (nextId2 === null || entry.at < pending.get(nextId2).at)) {
            nextId2 = id;
          }
        }
        if (nextId2 === null) {
          break;
        }
        const entry = pending.get(nextId2);
        pending.delete(nextId2);
        now = entry.at;
        entry.fn();
      }
      now = target;
    }
  };
}

function createSiteHarness({
  timers = null,
  hostname = 'www.youtube.com',
  enableSocialOverlay = true,
  enableGenericVideoOverlay = true,
  rectWidth = 640,
  rectHeight = 360,
  videoSrc = 'https://cdn.example.com/video.mp4',
  imageCount = 0,
  sharedContainerTag = 'main',
  hostPosition = null,
  getComputedStyleFn = null,
  videoInit = null,
  fallbackRects = null,
  hostRect = null,
  viewport = null,
  mapClass = Map
} = {}) {
  let focusedElement = null;
  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.textContent = '';
      this.className = '';
      this.disabled = false;
      this.currentSrc = '';
      this.src = '';
      this.videoWidth = 1280;
      this.videoHeight = 720;
      const properties = new Map();
      this.style = {
        setProperty: (name, value) => properties.set(name, value),
        removeProperty: (name) => properties.delete(name),
        getPropertyValue: (name) => properties.get(name) ?? ''
      };
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach((n) => set.add(n));
          this.className = Array.from(set).join(' ');
        },
        remove: (...names) => {
          const rm = new Set(names);
          this.className = this.className.split(/\s+/).filter((n) => n && !rm.has(n)).join(' ');
        },
        toggle: (name, force) => {
          const has = this.className.split(/\s+/).includes(name);
          if (force === undefined ? !has : force) {
            this.classList.add(name);
          } else {
            this.classList.remove(name);
          }
        },
        contains: (name) => this.className.split(/\s+/).includes(name)
      };
    }

    append(...nodes) {
      for (const node of nodes) {
        this.appendChild(node);
      }
    }

    appendChild(node) {
      node.parentElement = this;
      node.parentNode = this;
      this.children.push(node);
      return node;
    }

    insertBefore(node, reference) {
      node.parentElement = this;
      node.parentNode = this;
      this.children.splice(this.children.indexOf(reference), 0, node);
      return node;
    }

    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
        this.parentElement = null;
      }
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }

    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }

    hasAttribute(k) {
      return this.attributes.has(k);
    }

    removeAttribute(k) {
      this.attributes.delete(k);
    }

    addEventListener(ev, fn) {
      const list = this.listeners.get(ev) || [];
      list.push(fn);
      this.listeners.set(ev, list);
    }

    dispatchEvent(ev) {
      const list = this.listeners.get(ev.type);
      let last;
      if (list) {
        for (const fn of [...list]) {
          last = fn(ev);
        }
      }
      return last;
    }

    focus() {
      focusedElement = this;
    }

    contains(other) {
      for (let node = other; node; node = node.parentNode) {
        if (node === this) {
          return true;
        }
      }
      return false;
    }

    getBoundingClientRect() {
      if (this.rect) {
        return { ...this.rect };
      }
      return { width: rectWidth, height: rectHeight };
    }

    closest(selector) {
      if (selector.includes('Advertisement')) {
        // Only the ad marker used by these tests
        return this.getAttribute('title') === 'Advertisement' ? this : null;
      }
      if (this.strictClosest) {
        // Image targets: only tag selectors match real ancestors (e.g. a surrounding <main>)
        for (let node = this.parentElement; node; node = node.parentElement) {
          if (node.tagName.toLowerCase() === selector) {
            return node;
          }
        }
        return null;
      }
      return this.parentElement;
    }

    querySelectorAll(sel) {
      const found = [];
      const walk = (node) => {
        for (const child of node.children) {
          const srcPart = /^img\[src\*="(.+)"\]$/.exec(sel);
          const matches = srcPart
            ? child.tagName === 'IMG' && (child.getAttribute('src') || '').includes(srcPart[1])
            : child.tagName.toLowerCase() === sel;
          if (matches) {
            found.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return found;
    }

    querySelector(sel) {
      if (sel === 'h1' || sel === 'h1.ytd-watch-metadata') {
        return this.titleNode || null;
      }
      return null;
    }
  }

  const playerHost = new FakeElement('div');
  playerHost.titleNode = Object.assign(new FakeElement('h1'), { textContent: 'Demo Social Video' });
  const video = new FakeElement('video');
  video.currentSrc = videoSrc;
  const mainEl = new FakeElement(sharedContainerTag);
  const images = [];
  const imageHosts = [];
  if (imageCount > 0) {
    for (let i = 0; i < imageCount; i += 1) {
      const imgHost = new FakeElement('div');
      const img = new FakeElement('img');
      img.strictClosest = true;
      img.setAttribute('src', `https://media.giphy.com/media/id${i}/giphy.gif`);
      img.src = `https://media.giphy.com/media/id${i}/giphy.gif`;
      imgHost.appendChild(img);
      mainEl.appendChild(imgHost);
      images.push(img);
      imageHosts.push(imgHost);
    }
  } else if (fallbackRects) {
    // No dedicated container matches: the videos only have their bare parent
    playerHost.rect = hostRect;
    for (const rect of fallbackRects) {
      const item = new FakeElement('video');
      item.currentSrc = `https://cdn.example.com/v${playerHost.children.length}.mp4`;
      item.strictClosest = true;
      item.rect = rect;
      playerHost.appendChild(item);
    }
  } else {
    if (typeof videoInit === 'function') {
      videoInit(video, playerHost);
    }
    playerHost.appendChild(video);
  }
  const resize = { observed: new Set(), callback: null };
  const docListeners = new Map();
  const windowListeners = new Map();

  const storageListeners = [];
  const runtimeListeners = [];
  const sentMessages = [];
  let responder = async () => ({ ok: true, downloadId: 1 });

  let queryCalls = 0;
  let mutationCallback = null;
  const doc = {
    title: 'YouTube Watch Page',
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    get activeElement() {
      return focusedElement;
    },
    set activeElement(el) {
      focusedElement = el;
    },
    addEventListener: (ev, fn) => {
      const list = docListeners.get(ev) || [];
      list.push(fn);
      docListeners.set(ev, list);
    },
    dispatchEvent: (ev) => {
      for (const fn of docListeners.get(ev.type) || []) {
        fn(ev);
      }
    },
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    querySelectorAll: (sel) => {
      queryCalls += 1;
      if (sel === 'video') {
        if (fallbackRects) {
          return playerHost.children.filter((c) => c.tagName === 'VIDEO');
        }
        return imageCount > 0 ? [] : [video];
      }
      if (imageCount > 0 && sel.startsWith('img[')) {
        return sel.includes('giphy.com/media/') ? images : [];
      }
      if (sel === '.mh-site-download-btn') {
        return playerHost.children.filter((c) => c.classList.contains('mh-site-download-btn'));
      }
      if (sel === '.mh-site-quality-wrap') {
        return playerHost.children.filter((c) => c.classList.contains('mh-site-quality-wrap'));
      }
      if (sel === '[data-mh-site-attached]') {
        return playerHost.hasAttribute('data-mh-site-attached') ? [playerHost] : [];
      }
      return [];
    }
  };
  doc.body.appendChild(imageCount > 0 ? mainEl : playerHost);

  const observed = [];
  class FakeMutationObserver {
    constructor(callback) {
      mutationCallback = callback;
    }
    observe(target, options) {
      observed.push({ target, options: { ...options } });
    }
    disconnect() {}
  }

  const computedStyle = getComputedStyleFn
    || (hostPosition === null ? null : () => ({ position: hostPosition, overflowX: 'visible', overflowY: 'visible' }));

  const sandbox = {
    window: {
      ...(viewport === null ? {} : { innerWidth: viewport.width, innerHeight: viewport.height }),
      location: {
        hostname,
        href: `https://${hostname}/watch?v=abc`
      },
      addEventListener: (ev, fn) => {
        const list = windowListeners.get(ev) || [];
        list.push(fn);
        windowListeners.set(ev, list);
      },
      removeEventListener: (ev, fn) => {
        const list = windowListeners.get(ev);
        if (list) {
          windowListeners.set(ev, list.filter((item) => item !== fn));
        }
      },
      ...(computedStyle === null ? {} : { getComputedStyle: computedStyle })
    },
    document: doc,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: class {
      constructor(callback) {
        resize.callback = callback;
      }
      observe(el) {
        resize.observed.add(el);
      }
      unobserve(el) {
        resize.observed.delete(el);
      }
      disconnect() {
        resize.observed.clear();
      }
    },
    chrome: {
      i18n: {
        getMessage: (key) => key,
        getUILanguage: () => 'fr'
      },
      storage: {
        sync: {
          get: (_key, cb) => cb({ user_settings: { enableSocialOverlay, enableGenericVideoOverlay } })
        },
        onChanged: {
          addListener: (fn) => storageListeners.push(fn)
        }
      },
      runtime: {
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          return responder(msg);
        },
        onMessage: {
          addListener: (fn) => runtimeListeners.push(fn)
        }
      }
    },
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    WeakMap,
    Map: mapClass,
    Math,
    Date
  };

  vm.runInNewContext(OVERLAY_COMMON_CODE, sandbox, { filename: pathToFileURL(path.join(ROOT, 'src/content/overlay_common.js')).href });
  vm.runInNewContext(SITE_OVERLAY_CODE, sandbox, { filename: pathToFileURL(path.join(ROOT, 'src/content/site_overlay.js')).href });

  return {
    FakeElement,
    doc,
    observed,
    resize,
    windowListeners,
    playerHost,
    video,
    imageHosts,
    sentMessages,
    storageListeners,
    runtimeListeners,
    lastRequestId: () => sentMessages.at(-1).payload.requestId,
    queryCount: () => queryCalls,
    fireMutation: () => mutationCallback(),
    setResponder: (fn) => {
      responder = fn;
    }
  };
}

test('site_overlay attaches button on supported host, sends DOWNLOAD_SITE_VIDEO, and toggles live', async () => {
  const harness = createSiteHarness({ hostname: 'www.youtube.com', enableSocialOverlay: true });
  const btns = harness.playerHost.children.filter((c) => c.classList.contains('mh-site-download-btn'));
  assert.equal(btns.length, 1);

  await btns[0].dispatchEvent({
    type: 'click', isTrusted: true,
    preventDefault: () => {},
    stopPropagation: () => {}
  });
  assert.equal(harness.sentMessages.length, 1);
  assert.equal(harness.sentMessages[0].type, 'DOWNLOAD_SITE_VIDEO');
  assert.equal(harness.sentMessages[0].payload.siteId, 'youtube');
  assert.equal(harness.sentMessages[0].payload.title, 'Demo Social Video');

  for (const fn of harness.storageListeners) {
    fn({ user_settings: { newValue: { enableSocialOverlay: false } } }, 'sync');
  }
  assert.equal(harness.playerHost.children.some((c) => c.classList.contains('mh-site-download-btn')), false);
});

test('site_overlay excludes x.com, supports generic HTML5 players with size threshold, and respects toggles', async () => {
  const xExcluded = createSiteHarness({ hostname: 'x.com', enableSocialOverlay: true, enableGenericVideoOverlay: true });
  assert.equal(xExcluded.playerHost.children.some((c) => c.classList.contains('mh-site-download-btn')), false);

  const tinyGeneric = createSiteHarness({
    hostname: 'example.com',
    rectWidth: 180,
    rectHeight: 100,
    enableGenericVideoOverlay: true
  });
  assert.equal(tinyGeneric.playerHost.children.some((c) => c.classList.contains('mh-site-download-btn')), false);

  const genericDisabled = createSiteHarness({ hostname: 'example.com', enableGenericVideoOverlay: false });
  assert.equal(genericDisabled.playerHost.children.some((c) => c.classList.contains('mh-site-download-btn')), false);

  const genericActive = createSiteHarness({
    hostname: 'example.com',
    enableGenericVideoOverlay: true,
    videoSrc: 'blob:https://example.com/stream-99'
  });
  const btns = genericActive.playerHost.children.filter((c) => c.classList.contains('mh-site-download-btn'));
  assert.equal(btns.length, 1);
  await btns[0].dispatchEvent({
    type: 'click', isTrusted: true,
    preventDefault: () => {},
    stopPropagation: () => {}
  });
  assert.equal(genericActive.sentMessages[0].payload.siteId, 'generic');
  assert.equal(genericActive.sentMessages[0].payload.blobUrl, 'blob:https://example.com/stream-99');

  const disabled = createSiteHarness({ hostname: 'www.reddit.com', enableSocialOverlay: false });
  assert.equal(disabled.playerHost.children.some((c) => c.classList.contains('mh-site-download-btn')), false);
});

test('site_overlay quick quality/audio menu sends lowest quality or audioOnly and cleans up when toggled off', async () => {
  const harness = createSiteHarness({ hostname: 'www.youtube.com', enableSocialOverlay: true });
  const wrap = harness.playerHost.children.find((c) => c.classList.contains('mh-site-quality-wrap'));
  assert.ok(wrap);
  const [toggle, menu] = wrap.children;
  assert.equal(menu.children.length, 6);

  await toggle.dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(wrap.classList.contains('mh-is-open'), true);

  await menu.children[1].dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(wrap.classList.contains('mh-is-open'), false);
  assert.equal(harness.sentMessages.at(-1).payload.qualityPreference, 'lowest');

  await menu.children[2].dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(harness.sentMessages.at(-1).payload.audioOnly, true);

  await menu.children[3].dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(harness.sentMessages.at(-1).payload.animatedPreset, 'gif');

  await menu.children[4].dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(harness.sentMessages.at(-1).payload.animatedPreset, 'whatsapp_sticker');

  await menu.children[5].dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(harness.sentMessages.at(-1).payload.animatedPreset, 'signal_sticker');

  for (const fn of harness.storageListeners) {
    fn({ user_settings: { newValue: { enableSocialOverlay: false } } }, 'sync');
  }
  assert.equal(harness.playerHost.children.some((c) => c.classList.contains('mh-site-quality-wrap')), false);
});

test('site_overlay ignores untrusted clicks on the main button, the menu toggle and every menu item', async () => {
  const harness = createSiteHarness({ hostname: 'www.youtube.com', enableSocialOverlay: true });
  const btn = harness.playerHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  const wrap = harness.playerHost.children.find((c) => c.classList.contains('mh-site-quality-wrap'));
  const [toggle, menu] = wrap.children;
  const forged = { type: 'click', isTrusted: false, preventDefault: () => {}, stopPropagation: () => {} };

  await btn.dispatchEvent(forged);
  await toggle.dispatchEvent(forged);
  assert.equal(wrap.classList.contains('mh-is-open'), false);
  for (const item of menu.children) {
    await item.dispatchEvent(forged);
  }
  assert.equal(harness.sentMessages.length, 0);
  assert.equal(btn.hasAttribute('data-mh-site-request-id'), false);
});

test('site_overlay keeps request ids and raw error codes out of page-visible attributes', async () => {
  const harness = createSiteHarness({ hostname: 'www.youtube.com', enableSocialOverlay: true });
  const btn = harness.playerHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  let attrsDuringRequest = null;
  harness.setResponder(async () => {
    attrsDuringRequest = [...btn.attributes.keys()];
    return { ok: false, error: 'SOME_INTERNAL_CODE' };
  });
  await btn.dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.ok(attrsDuringRequest);
  assert.equal(attrsDuringRequest.some((k) => k.includes('request-id')), false);
  assert.equal(btn.title.includes('SOME_INTERNAL_CODE'), false);
  assert.equal(btn.title, 'x_btn_error');
});

test('site_overlay gives Giphy GIF images their own label and the 4-entry original/preset menu', async () => {
  const harness = createSiteHarness({ hostname: 'giphy.com', imageCount: 1 });
  const imgHost = harness.imageHosts[0];
  const btn = imgHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  assert.ok(btn);
  assert.equal(btn.children[1].textContent, 'overlay_gif_btn_download');
  assert.equal(btn.title, 'overlay_gif_btn_aria');
  // No fixed aria-label: it would mask the changing visible state (Downloading, progress, Done, error)
  assert.ok(!btn.getAttribute('aria-label'));
  const wrap = imgHost.children.find((c) => c.classList.contains('mh-site-quality-wrap'));
  const [toggle, menu] = wrap.children;
  assert.equal(toggle.getAttribute('aria-label'), 'overlay_gif_menu_aria');
  assert.deepEqual(menu.children.map((c) => c.textContent), [
    'overlay_gif_original',
    'overlay_preset_gif',
    'overlay_preset_whatsapp',
    'overlay_preset_signal'
  ]);

  await btn.dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  const payload = harness.sentMessages.at(-1).payload;
  assert.equal(payload.isAnimatedImage, true);
  assert.equal(payload.directVideoUrl, 'https://media.giphy.com/media/id0/giphy.gif');
  assert.equal(payload.audioOnly, undefined);
  assert.equal(payload.qualityPreference, undefined);
  assert.equal(payload.animatedPreset, undefined);

  await menu.children[3].dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(harness.sentMessages.at(-1).payload.animatedPreset, 'signal_sticker');
});

test('site_overlay attaches one overlay per GIF even when several share a <main> element', () => {
  const harness = createSiteHarness({ hostname: 'giphy.com', imageCount: 2 });
  assert.equal(harness.imageHosts.length, 2);
  for (const imgHost of harness.imageHosts) {
    assert.equal(imgHost.children.filter((c) => c.classList.contains('mh-site-download-btn')).length, 1);
  }
});

test('site_overlay gives every GIF its own button when a matched container such as <figure> is shared', () => {
  const harness = createSiteHarness({ hostname: 'giphy.com', imageCount: 2, sharedContainerTag: 'figure' });
  assert.equal(harness.imageHosts.length, 2);
  for (const imgHost of harness.imageHosts) {
    assert.equal(imgHost.children.filter((c) => c.classList.contains('mh-site-download-btn')).length, 1);
  }
});

test('site_overlay uses the shared error labels, the best quality value, and tags buttons with the UI language', async () => {
  const harness = createSiteHarness({ hostname: 'www.youtube.com', enableSocialOverlay: true });
  const btn = harness.playerHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  assert.equal(btn.getAttribute('lang'), 'fr');
  const wrap = harness.playerHost.children.find((c) => c.classList.contains('mh-site-quality-wrap'));
  assert.equal(wrap.getAttribute('lang'), 'fr');
  const [, menu] = wrap.children;

  harness.setResponder(async () => ({ ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' }));
  await btn.dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(btn.children[1].textContent, 'x_btn_animated_unavailable');

  const mseLabels = [
    ['MSE_TIMEOUT', 'x_btn_timeout'],
    ['MSE_BUFFER_LIMIT', 'x_btn_too_large'],
    ['MSE_NOT_FOUND', 'x_btn_play_first']
  ];
  for (const [code, label] of mseLabels) {
    harness.setResponder(async () => ({ ok: false, error: code }));
    await btn.dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
    assert.equal(btn.children[1].textContent, label, code);
  }

  harness.setResponder(async () => ({ ok: true, downloadId: 1 }));
  await menu.children[0].dispatchEvent({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });
  assert.equal(harness.sentMessages.at(-1).payload.qualityPreference, 'best');
});

test('site_overlay debounce has a max wait under continuous mutations', () => {
  const clock = createFakeClock();
  const harness = createSiteHarness({ timers: clock });
  const before = harness.queryCount();
  // A mutation every 100 ms for 5 s: a plain 300 ms debounce would never fire.
  for (let elapsed = 0; elapsed < 5000; elapsed += 100) {
    harness.fireMutation();
    clock.advance(100);
  }
  assert.ok(harness.queryCount() > before, 'attachButtons never ran while mutations continued');
});

function loadOverlayCommon() {
  const sandbox = { chrome: { i18n: { getMessage: (key, subs) => (Array.isArray(subs) && subs.length ? `${key}:${subs.join(',')}` : key) } } };
  vm.runInNewContext(OVERLAY_COMMON_CODE, sandbox, { filename: pathToFileURL(path.join(ROOT, 'src/content/overlay_common.js')).href });
  return sandbox.__mediaHarvestOverlayCommon;
}

test('overlay_common formatCompletionNote maps truncation first, then excluded duration, else empty', () => {
  const common = loadOverlayCommon();
  const note = (response) => common.formatCompletionNote(response, (key, subs) => (subs ? `${key}:${subs.join(',')}` : key));
  assert.equal(note({ ok: true, segmentsTruncated: true }), 'overlay_note_stream_truncated');
  assert.equal(note({ ok: true, segmentsTruncated: true, excludedDurationSec: 90 }), 'overlay_note_stream_truncated');
  assert.equal(note({ ok: true, excludedDurationSec: 90 }), 'popup_status_periods_excluded:1:30');
  assert.equal(note({ ok: true, excludedDurationSec: 3725 }), 'popup_status_periods_excluded:1:02:05');
  assert.equal(note({ ok: true, excludedDurationSec: 5.4 }), 'popup_status_periods_excluded:0:05');
  for (const bad of [0, -3, NaN, Infinity, '90', null, undefined, {}]) {
    assert.equal(note({ ok: true, excludedDurationSec: bad }), '', String(bad));
  }
  for (const bad of [false, 1, 'true', null, undefined]) {
    assert.equal(note({ ok: true, segmentsTruncated: bad }), '', String(bad));
  }
  assert.equal(note({ ok: true }), '');
  assert.equal(note(null), '');
  assert.equal(note(undefined), '');
});

test('site_overlay shows the partial label with the note as tooltip on a truncated or trimmed download', async () => {
  const click = { type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} };
  const harness = createSiteHarness({ hostname: 'www.youtube.com' });
  const btn = harness.playerHost.children.find((c) => c.classList.contains('mh-site-download-btn'));

  harness.setResponder(async () => ({ ok: true, downloadId: 1, segmentsTruncated: true }));
  await btn.dispatchEvent(click);
  completeLast(harness);
  assert.equal(btn.children[1].textContent, 'x_btn_done_partial');
  assert.equal(btn.title, 'overlay_note_stream_truncated');
  assert.equal(btn.classList.contains('mh-is-error'), false);

  harness.setResponder(async () => ({ ok: true, downloadId: 1, excludedDurationSec: 42 }));
  await btn.dispatchEvent(click);
  completeLast(harness);
  assert.equal(btn.children[1].textContent, 'x_btn_done_partial');
  assert.ok(btn.title.startsWith('popup_status_periods_excluded'));
  assert.equal(btn.classList.contains('mh-is-error'), false);

  harness.setResponder(async () => ({ ok: true, downloadId: 1, segmentsTruncated: false, excludedDurationSec: 0 }));
  await btn.dispatchEvent(click);
  completeLast(harness);
  assert.equal(btn.children[1].textContent, 'x_btn_done');
  assert.equal(btn.title, '');
});

test('site_overlay never alters host position and removes its host marker class on detach', () => {
  for (const position of ['static', 'absolute', 'fixed', 'sticky', 'relative']) {
    const harness = createSiteHarness({ hostPosition: position });
    assert.ok(harness.playerHost.classList.contains('mh-site-overlay-host'), position);
    assert.equal(harness.playerHost.classList.contains('mh-site-overlay-host-positioned'), false, position);
    for (const fn of harness.storageListeners) {
      fn({ user_settings: { newValue: { enableSocialOverlay: false } } }, 'sync');
    }
    assert.equal(harness.playerHost.classList.contains('mh-site-overlay-host'), false, position);
    assert.equal(harness.playerHost.hasAttribute('data-mh-site-attached'), false, position);
  }
});

test('site_overlay marks its injected roots, never the page host, so the scanner skips its icons', () => {
  const harness = createSiteHarness({ hostname: 'www.youtube.com' });
  const btn = harness.playerHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  const wrap = harness.playerHost.children.find((c) => c.classList.contains('mh-site-quality-wrap'));
  assert.equal(btn.hasAttribute('data-media-harvest-ui'), true);
  assert.equal(wrap.hasAttribute('data-media-harvest-ui'), true);
  assert.equal(harness.playerHost.hasAttribute('data-media-harvest-ui'), false);
});

const PAGE_RECT = { left: 0, top: 0, width: 1200, height: 900 };
const UPPER_RECT = { left: 100, top: 50, width: 640, height: 360 };
const LOWER_RECT = { left: 100, top: 450, width: 480, height: 270 };

function fallbackHarness(rects, extra = {}) {
  return createSiteHarness({
    hostname: 'example.com', fallbackRects: rects.map((r) => ({ ...r })), hostRect: { ...PAGE_RECT }, ...extra
  });
}

const byClass = (harness, name) => harness.playerHost.children.filter((c) => c.classList.contains(name));
const videosOf = (harness) => harness.playerHost.children.filter((c) => c.tagName === 'VIDEO');
const offsetsOf = (el) => [el.style.getPropertyValue('--mh-overlay-top'), el.style.getPropertyValue('--mh-overlay-right')];
const trustedClick = () => ({ type: 'click', isTrusted: true, preventDefault: () => {}, stopPropagation: () => {} });

test('site_overlay puts one button inside each video that shares a larger parent', async () => {
  const harness = fallbackHarness([UPPER_RECT, LOWER_RECT]);
  const buttons = byClass(harness, 'mh-site-download-btn');
  const wraps = byClass(harness, 'mh-site-quality-wrap');
  assert.equal(buttons.length, 2);
  assert.equal(wraps.length, 2);
  assert.deepEqual(offsetsOf(buttons[0]), ['50px', '460px']);
  assert.deepEqual(offsetsOf(wraps[0]), ['50px', '460px']);
  assert.deepEqual(offsetsOf(buttons[1]), ['450px', '620px']);
  await buttons[1].dispatchEvent(trustedClick());
  assert.equal(harness.sentMessages.at(-1).payload.directVideoUrl, 'https://cdn.example.com/v1.mp4');

  harness.fireMutation();
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 2);
});

test('site_overlay recomputes offsets on resize and keeps the corner when the video fills or is too small', () => {
  const harness = fallbackHarness([UPPER_RECT]);
  const [video] = videosOf(harness);
  const [btn] = byClass(harness, 'mh-site-download-btn');
  assert.ok(harness.resize.observed.has(video));
  assert.ok(harness.resize.observed.has(harness.playerHost));

  video.rect = { left: 200, top: 80, width: 640, height: 360 };
  harness.resize.callback();
  assert.deepEqual(offsetsOf(btn), ['80px', '360px']);

  video.rect = { ...PAGE_RECT, width: PAGE_RECT.width - 10, height: PAGE_RECT.height - 10 };
  harness.resize.callback();
  assert.deepEqual(offsetsOf(btn), ['', '']);

  video.rect = { left: 100, top: 50, width: 60, height: 30 };
  harness.resize.callback();
  assert.deepEqual(offsetsOf(btn), ['', '']);
});

test('site_overlay reads every offset before it writes the first style', () => {
  const harness = fallbackHarness([UPPER_RECT, LOWER_RECT]);
  const log = [];
  for (const video of videosOf(harness)) {
    const read = video.getBoundingClientRect.bind(video);
    video.getBoundingClientRect = () => {
      log.push('read');
      return read();
    };
  }
  for (const btn of byClass(harness, 'mh-site-download-btn')) {
    const write = btn.style.setProperty;
    btn.style.setProperty = (name, value) => {
      log.push('write');
      write(name, value);
    };
  }

  harness.resize.callback();

  assert.equal(log.filter((entry) => entry === 'read').length, 2);
  assert.ok(log.includes('write'));
  assert.ok(log.lastIndexOf('read') < log.indexOf('write'), log.join(' '));
});

test('site_overlay removes the button of a replaced video and equips the new one', async () => {
  const harness = fallbackHarness([UPPER_RECT]);
  const [oldVideo] = videosOf(harness);
  const [oldBtn] = byClass(harness, 'mh-site-download-btn');
  oldVideo.remove();
  const next = new harness.FakeElement('video');
  next.currentSrc = 'https://cdn.example.com/next.mp4';
  next.strictClosest = true;
  next.rect = { ...LOWER_RECT };
  harness.playerHost.appendChild(next);
  for (const fn of harness.storageListeners) {
    fn({ user_settings: { newValue: {} } }, 'sync');
  }
  const buttons = byClass(harness, 'mh-site-download-btn');
  assert.equal(buttons.length, 1);
  assert.notEqual(buttons[0], oldBtn);
  assert.equal(harness.resize.observed.has(oldVideo), false);
  assert.ok(harness.resize.observed.has(next));
  await buttons[0].dispatchEvent(trustedClick());
  assert.equal(harness.sentMessages.at(-1).payload.directVideoUrl, 'https://cdn.example.com/next.mp4');
});

test('site_overlay keeps a single button for stacked videos and clears everything when turned off', () => {
  const harness = fallbackHarness([UPPER_RECT, UPPER_RECT]);
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 1);
  for (const fn of harness.storageListeners) {
    fn({ user_settings: { newValue: { enableGenericVideoOverlay: false } } }, 'sync');
  }
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 0);
  assert.equal(harness.resize.observed.size, 0);
});

test('site_overlay never offsets a button placed in a dedicated player container', () => {
  const harness = createSiteHarness({ hostname: 'www.youtube.com' });
  const [btn] = byClass(harness, 'mh-site-download-btn');
  assert.deepEqual(offsetsOf(btn), ['', '']);
  assert.equal(harness.resize.observed.size, 0);
});

/** Delivers the end state of the last download request, as the background does. */
function completeLast(harness, state = 'complete', error = '', requestId = harness.lastRequestId()) {
  for (const listener of harness.runtimeListeners) {
    listener({ type: 'DOWNLOAD_STATE_CHANGED', downloadId: 1, requestId, state, error });
  }
}

const STATE_WAIT_MS = 30000;
const RESET_WAIT_MS = 2500;

function stateHarness() {
  const clock = createFakeClock();
  const harness = createSiteHarness({ timers: clock });
  const btn = harness.playerHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  const label = () => btn.children[1].textContent;
  harness.setResponder(async () => ({ ok: true, downloadId: 1 }));
  return { clock, harness, btn, label, click: () => btn.dispatchEvent(trustedClick()) };
}

test('site_overlay shows Started on ok and Downloaded only when the download completes', async () => {
  const { harness, btn, label, click } = stateHarness();
  await click();
  assert.equal(label(), 'x_btn_started');
  assert.equal(btn.disabled, false);
  completeLast(harness, 'in_progress');
  assert.equal(label(), 'x_btn_started');
  completeLast(harness, 'complete', '', 'someone_else');
  assert.equal(label(), 'x_btn_started');
  completeLast(harness);
  assert.equal(label(), 'x_btn_done');
});

test('site_overlay shows why an interrupted download failed, and a cancelled one', async () => {
  const { harness, btn, label, click } = stateHarness();
  const reasons = [
    ['DOWNLOAD_FORBIDDEN', 'popup_error_download_forbidden'],
    ['DOWNLOAD_NETWORK_ERROR', 'popup_error_download_network'],
    ['DOWNLOAD_SERVER_ERROR', 'popup_error_download_server'],
    ['DOWNLOAD_DISK_ERROR', 'popup_error_download_disk'],
    ['DOWNLOAD_FAILED', 'x_btn_error']
  ];
  for (const [code, tooltip] of reasons) {
    await click();
    completeLast(harness, 'interrupted', code);
    assert.equal(label(), 'x_btn_error', code);
    assert.equal(btn.title, tooltip, code);
    assert.equal(btn.classList.contains('mh-is-error'), true, code);
  }
  await click();
  completeLast(harness, 'cancelled');
  assert.equal(label(), 'x_btn_cancelled');
  assert.equal(btn.classList.contains('mh-is-error'), false);

  harness.setResponder(async () => ({ ok: false, error: 'DOWNLOAD_FORBIDDEN' }));
  await click();
  assert.equal(label(), 'x_btn_error');
  assert.equal(btn.title, 'popup_error_download_forbidden');
});

test('site_overlay applies a state that arrived before the response', async () => {
  const { harness, btn, label, click } = stateHarness();
  harness.setResponder(async () => {
    completeLast(harness, 'interrupted', 'DOWNLOAD_SERVER_ERROR');
    completeLast(harness, 'in_progress');
    return { ok: true, downloadId: 1 };
  });
  await click();
  assert.equal(label(), 'x_btn_error');
  assert.equal(btn.title, 'popup_error_download_server');
});

test('site_overlay falls back to the idle label when no state arrives, never to Downloaded', async () => {
  const { clock, harness, label, click } = stateHarness();
  await click();
  clock.advance(STATE_WAIT_MS - 1);
  assert.equal(label(), 'x_btn_started');
  clock.advance(1);
  assert.equal(label(), 'x_btn_download');
  completeLast(harness);
  assert.equal(label(), 'x_btn_done');
});

test('site_overlay drops the previous download on a new click, menu presets included', async () => {
  const { clock, harness, label, click } = stateHarness();
  await click();
  const first = harness.lastRequestId();
  const wrap = harness.playerHost.children.find((c) => c.classList.contains('mh-site-quality-wrap'));
  await wrap.children[1].children[3].dispatchEvent(trustedClick());
  assert.equal(label(), 'x_btn_started');
  completeLast(harness, 'interrupted', 'DOWNLOAD_FAILED', first);
  assert.equal(label(), 'x_btn_started');
  completeLast(harness);
  assert.equal(label(), 'x_btn_done');

  // The flash of an earlier result must not wipe the next download's label
  await click();
  clock.advance(RESET_WAIT_MS);
  assert.equal(label(), 'x_btn_started');
});

const addVideo = (harness, src, extra = {}) => {
  const video = new harness.FakeElement('video');
  video.currentSrc = src;
  Object.assign(video, extra);
  harness.playerHost.appendChild(video);
  return video;
};

test('site_overlay resolves the video of a container button at click: replaced, then playing', async () => {
  const harness = createSiteHarness();
  const [btn] = byClass(harness, 'mh-site-download-btn');
  const sent = () => harness.sentMessages.at(-1).payload.directVideoUrl;

  videosOf(harness)[0].remove();
  addVideo(harness, 'https://cdn.example.com/content.mp4', { paused: true });
  await btn.dispatchEvent(trustedClick());
  assert.equal(sent(), 'https://cdn.example.com/content.mp4');

  const ad = addVideo(harness, 'https://cdn.example.com/ad.mp4', { paused: false, ended: false });
  await btn.dispatchEvent(trustedClick());
  // No marker: nothing tells it apart from content, and the playing one wins
  assert.equal(sent(), 'https://cdn.example.com/ad.mp4');

  ad.setAttribute('title', 'Advertisement');
  await btn.dispatchEvent(trustedClick());
  assert.equal(sent(), 'https://cdn.example.com/content.mp4');
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 1);
});

test('site_overlay picks the most visible video of a container when none is playing', async () => {
  const harness = createSiteHarness({ viewport: { width: 1200, height: 900 } });
  const [first] = videosOf(harness);
  first.rect = { left: 0, top: -340, width: 640, height: 360 };
  addVideo(harness, 'https://cdn.example.com/visible.mp4', { rect: { left: 0, top: 100, width: 640, height: 360 } });
  const [btn] = byClass(harness, 'mh-site-download-btn');
  await btn.dispatchEvent(trustedClick());
  assert.equal(harness.sentMessages.at(-1).payload.directVideoUrl, 'https://cdn.example.com/visible.mp4');
});

test('site_overlay resolves the image of a GIF button at click', async () => {
  const harness = createSiteHarness({ hostname: 'giphy.com', imageCount: 1 });
  const imgHost = harness.imageHosts[0];
  const btn = imgHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  imgHost.children.find((c) => c.tagName === 'IMG').remove();
  const next = new harness.FakeElement('img');
  next.setAttribute('src', 'https://media.giphy.com/media/next/giphy.gif');
  imgHost.appendChild(next);
  await btn.dispatchEvent(trustedClick());
  assert.equal(harness.sentMessages.at(-1).payload.directVideoUrl, 'https://media.giphy.com/media/next/giphy.gif');
});

const reEnable = (harness) => {
  for (const fn of harness.storageListeners) {
    fn({ user_settings: { newValue: {} } }, 'sync');
  }
};

for (const [name, make] of [
  ['a container button', () => createSiteHarness()],
  ['a per video button', () => fallbackHarness([UPPER_RECT])]
]) {
  test(`site_overlay puts back ${name} that the page removed, three times at most`, () => {
    const harness = make();
    const [btn] = byClass(harness, 'mh-site-download-btn');
    const [wrap] = byClass(harness, 'mh-site-quality-wrap');
    for (let round = 1; round <= 4; round += 1) {
      btn.remove();
      wrap.remove();
      reEnable(harness);
      const expected = round <= 3 ? [btn] : [];
      assert.deepEqual(byClass(harness, 'mh-site-download-btn'), expected, `round ${round}`);
      assert.equal(byClass(harness, 'mh-site-quality-wrap').length, expected.length, `round ${round}`);
    }
  });
}

for (const [name, make] of [
  ['a container', () => createSiteHarness()],
  ['a shared parent', () => fallbackHarness([UPPER_RECT])]
]) {
  test(`site_overlay replaces the dead buttons of ${name} that carries its marker without being its own`, async () => {
    const harness = make();
    // Turned off then on, the marker alone is what a cloned page brings back: no memory of the host
    for (const fn of harness.storageListeners) {
      fn({ user_settings: { newValue: { enableSocialOverlay: false, enableGenericVideoOverlay: false } } }, 'sync');
    }
    harness.playerHost.setAttribute('data-mh-site-attached', 'true');
    const dead = ['mh-site-download-btn', 'mh-site-quality-wrap'].map((className) => {
      const node = new harness.FakeElement('button');
      node.className = className;
      harness.playerHost.appendChild(node);
      return node;
    });
    reEnable(harness);
    const buttons = byClass(harness, 'mh-site-download-btn');
    assert.equal(buttons.length, 1);
    assert.equal(byClass(harness, 'mh-site-quality-wrap').length, 1);
    assert.equal(dead.some((node) => harness.playerHost.children.includes(node)), false);
    await buttons[0].dispatchEvent(trustedClick());
    assert.equal(harness.sentMessages.length, 1);
  });
}

test('site_overlay follows a replaced <body> and equips it at once', () => {
  const harness = createSiteHarness({ timers: createFakeClock() });
  const root = harness.doc.documentElement;
  assert.deepEqual(harness.observed.map((call) => [call.target, call.options]), [
    [root, { childList: true }],
    [harness.doc.body, { childList: true, subtree: true }]
  ]);

  // The clock never moves: only an immediate attach pass can bring these nodes back
  harness.playerHost.children.filter((c) => c.tagName === 'BUTTON' || c.tagName === 'DIV').forEach((c) => c.remove());
  harness.doc.body = new harness.FakeElement('body');
  harness.fireMutation();

  assert.deepEqual(harness.observed.at(-1), { target: harness.doc.body, options: { childList: true, subtree: true } });
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 1);

  const calls = harness.observed.length;
  harness.fireMutation();
  assert.equal(harness.observed.length, calls);
});

const nest = (harness, parent, tag, extra) => {
  const inner = new harness.FakeElement('div');
  const media = Object.assign(new harness.FakeElement(tag), extra);
  parent.appendChild(inner);
  inner.appendChild(media);
  return media;
};

test('site_overlay never takes the video of a container nested in its own', async () => {
  const harness = createSiteHarness({ hostname: 'www.facebook.com' });
  videosOf(harness)[0].paused = true;
  nest(harness, harness.playerHost, 'video', {
    currentSrc: 'https://cdn.example.com/comment.mp4', paused: false, ended: false
  });
  const [btn] = byClass(harness, 'mh-site-download-btn');
  await btn.dispatchEvent(trustedClick());
  assert.equal(harness.sentMessages.at(-1).payload.directVideoUrl, 'https://cdn.example.com/video.mp4');
});

test('site_overlay never takes the image of a container nested in its own', async () => {
  const harness = createSiteHarness({ hostname: 'giphy.com', imageCount: 1, viewport: { width: 1200, height: 900 } });
  const imgHost = harness.imageHosts[0];
  const nested = nest(harness, imgHost, 'img', { rect: { left: 0, top: 0, width: 900, height: 600 } });
  nested.strictClosest = true;
  nested.setAttribute('src', 'https://media.giphy.com/media/comment/giphy.gif');
  const btn = imgHost.children.find((c) => c.classList.contains('mh-site-download-btn'));
  await btn.dispatchEvent(trustedClick());
  assert.equal(harness.sentMessages.at(-1).payload.directVideoUrl, 'https://media.giphy.com/media/id0/giphy.gif');
});

test('site_overlay walks its per video entries a constant number of times per pass', () => {
  let visits = 0;
  class CountingMap extends Map {
    *[Symbol.iterator]() {
      for (const entry of super.entries()) {
        visits += 1;
        yield entry;
      }
    }
    *values() {
      for (const value of super.values()) {
        visits += 1;
        yield value;
      }
    }
  }
  const count = 40;
  const rects = Array.from({ length: count }, (_, i) => ({ left: 0, top: i * 400, width: 640, height: 360 }));
  const harness = fallbackHarness(rects, { mapClass: CountingMap });
  assert.equal(byClass(harness, 'mh-site-download-btn').length, count);
  visits = 0;
  reEnable(harness);
  assert.ok(visits <= count * 3, `${visits} entries visited for ${count} videos`);
});

for (const [name, make] of [
  ['a container', () => createSiteHarness()],
  ['a shared parent', () => fallbackHarness([UPPER_RECT])]
]) {
  test(`site_overlay owns ${name} whatever the page does to its marker`, () => {
    const harness = make();
    const [btn] = byClass(harness, 'mh-site-download-btn');
    const [wrap] = byClass(harness, 'mh-site-quality-wrap');
    for (let round = 0; round < 3; round += 1) {
      harness.playerHost.removeAttribute('data-mh-site-attached');
      reEnable(harness);
    }
    assert.deepEqual(byClass(harness, 'mh-site-download-btn'), [btn]);
    assert.ok(harness.playerHost.hasAttribute('data-mh-site-attached'));

    for (let round = 1; round <= 5; round += 1) {
      harness.playerHost.removeAttribute('data-mh-site-attached');
      btn.remove();
      wrap.remove();
      reEnable(harness);
      assert.deepEqual(byClass(harness, 'mh-site-download-btn'), round <= 3 ? [btn] : [], `round ${round}`);
    }
  });
}

test('site_overlay puts a removed button back before its menu, and the menu closed', async () => {
  const harness = createSiteHarness();
  const [btn] = byClass(harness, 'mh-site-download-btn');
  const [wrap] = byClass(harness, 'mh-site-quality-wrap');
  const [toggle] = wrap.children;
  const ours = () => harness.playerHost.children.filter((c) => c === btn || c === wrap);

  await toggle.dispatchEvent(trustedClick());
  btn.remove();
  wrap.remove();
  reEnable(harness);
  assert.equal(wrap.classList.contains('mh-is-open'), false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');

  btn.remove();
  reEnable(harness);
  assert.deepEqual(ours(), [btn, wrap]);
});

test('site_overlay sends the video that plays among those stacked under one button', async () => {
  const harness = fallbackHarness([UPPER_RECT, UPPER_RECT, LOWER_RECT]);
  const [first, second, apart] = videosOf(harness);
  first.paused = true;
  Object.assign(second, { paused: false, ended: false, muted: true });
  Object.assign(apart, { paused: false, ended: false, muted: false });
  const [btn] = byClass(harness, 'mh-site-download-btn');
  await btn.dispatchEvent(trustedClick());
  assert.equal(harness.sentMessages.at(-1).payload.directVideoUrl, 'https://cdn.example.com/v1.mp4');
});

test('site_overlay leaves the menu in place when only the button was removed', async () => {
  const harness = createSiteHarness();
  const [btn] = byClass(harness, 'mh-site-download-btn');
  const [wrap] = byClass(harness, 'mh-site-quality-wrap');
  await wrap.children[0].dispatchEvent(trustedClick());
  let detached = 0;
  const remove = wrap.remove.bind(wrap);
  wrap.remove = () => {
    detached += 1;
    remove();
  };

  btn.remove();
  reEnable(harness);
  assert.deepEqual(harness.playerHost.children.filter((c) => c === btn || c === wrap), [btn, wrap]);
  assert.equal(detached, 0);
  assert.equal(wrap.classList.contains('mh-is-open'), true);
});

test('site_overlay positions a static tight wrapper against its real containing block and clips inside an overflow scroller', () => {
  const clock = createFakeClock();
  const scroller = { rect: { left: 200, top: 60, width: 800, height: 400 } };
  let hidden = false;
  const harness = createSiteHarness({
    timers: clock,
    hostname: 'www.primevideo.com',
    getComputedStyleFn: (el) => {
      if (el.isScroller) {
        return { position: 'static', overflowX: 'hidden', overflowY: 'auto' };
      }
      if (el.isHorizontalOnlyClip) {
        return { position: 'static', overflowX: 'hidden', overflowY: 'visible' };
      }
      return { position: el.cssPosition || 'static', overflowX: 'visible', overflowY: 'visible' };
    },
    videoInit: (v, host) => {
      v.strictClosest = true;
      v.rect = { left: 280, top: 80, width: 640, height: 360 };
      host.rect = { left: 280, top: 80, width: 640, height: 360 };
      host.cssPosition = 'static';
    }
  });
  const containerRoot = new harness.FakeElement('div');
  containerRoot.cssPosition = 'relative';
  containerRoot.rect = { left: 0, top: 0, width: 1200, height: 900 };
  const scrollBox = new harness.FakeElement('div');
  scrollBox.isScroller = true;
  scrollBox.getBoundingClientRect = () => ({ ...scroller.rect });
  harness.playerHost.remove();
  scrollBox.appendChild(harness.playerHost);
  containerRoot.appendChild(scrollBox);
  harness.doc.body.appendChild(containerRoot);

  const [btn] = byClass(harness, 'mh-site-download-btn');
  const [wrap] = byClass(harness, 'mh-site-quality-wrap');
  wrap.offsetParent = containerRoot;
  wrap.getBoundingClientRect = () => {
    if (hidden) {
      return { left: 0, top: 0, width: 0, height: 0 };
    }
    const curTop = Number.parseInt(wrap.style.getPropertyValue('--mh-overlay-top'), 10) || 0;
    const curRight = Number.parseInt(wrap.style.getPropertyValue('--mh-overlay-right'), 10) || 0;
    return {
      top: 10 + curTop,
      left: 1200 - 10 - curRight - 26,
      width: 26,
      height: 26
    };
  };

  harness.resize.callback();
  // Even though host.rect equals video.rect (640x360), host is static inside the 1200x900 containing block.
  assert.deepEqual(offsetsOf(btn), ['80px', '280px']);
  assert.equal(btn.classList.contains('mh-is-clipped'), false);
  assert.equal((harness.windowListeners.get('scroll') || []).length, 1);

  // Under temporary display: none (0x0), existing offsets are preserved rather than corrupted.
  hidden = true;
  harness.resize.callback();
  assert.deepEqual(offsetsOf(btn), ['80px', '280px']);
  hidden = false;

  // Scrolling the video above the internal scroller's top edge clips and hides the controls.
  harness.video.rect = { left: 280, top: 20, width: 640, height: 360 };
  for (const fn of harness.windowListeners.get('scroll') || []) {
    fn();
  }
  clock.advance(20);
  assert.deepEqual(offsetsOf(btn), ['20px', '280px']);
  assert.equal(btn.classList.contains('mh-is-clipped'), true);
  assert.equal(wrap.classList.contains('mh-is-clipped'), true);

  // An overflow-x-only clip with overflow-y: visible must not clip vertical overflow.
  scrollBox.isScroller = false;
  scrollBox.isHorizontalOnlyClip = true;
  harness.resize.callback();
  assert.equal(btn.classList.contains('mh-is-clipped'), false);

  // Detaching and re-inserting a static adapter container re-equips and re-observes it cleanly.
  const staticAdapter = createSiteHarness({
    hostname: 'www.youtube.com',
    hostPosition: 'static'
  });
  assert.ok(staticAdapter.resize.observed.has(staticAdapter.playerHost));
  staticAdapter.playerHost.isConnected = false;
  reEnable(staticAdapter);
  assert.equal(staticAdapter.resize.observed.has(staticAdapter.playerHost), false);
  assert.equal(staticAdapter.playerHost.hasAttribute('data-mh-site-attached'), false);
  staticAdapter.playerHost.isConnected = true;
  reEnable(staticAdapter);
  assert.ok(staticAdapter.resize.observed.has(staticAdapter.playerHost));
  assert.equal(byClass(staticAdapter, 'mh-site-download-btn').length, 1);

  for (const fn of harness.storageListeners) {
    fn({ user_settings: { newValue: { enableGenericVideoOverlay: false } } }, 'sync');
  }
  assert.equal((harness.windowListeners.get('scroll') || []).length, 0);
});

test('site_overlay defers a 0x0 video on the single ResizeObserver until its box becomes non-empty', () => {
  const harness = createSiteHarness({
    hostname: 'www.primevideo.com',
    videoInit: (v) => {
      v.strictClosest = true;
      v.rect = { left: 0, top: 0, width: 0, height: 0 };
    }
  });
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 0);
  assert.ok(harness.resize.observed.has(harness.video));

  // Initial ResizeObserver notification while still 0x0 must not attach a button.
  harness.resize.callback();
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 0);

  // Once shown at playable size without any DOM childList mutation, ResizeObserver equips it.
  harness.video.rect = { left: 0, top: 0, width: 640, height: 360 };
  harness.resize.callback();
  assert.equal(byClass(harness, 'mh-site-download-btn').length, 1);
});

test('site_overlay skips and detaches EME DRM videos, ignores clear ads over DRM, and re-equips on SPA clear reuse', () => {
  const clock = createFakeClock();
  // 1. Video with mediaKeys already attached, plus a clear ad stacked on top of it: neither gets a button.
  const drmWithAd = createSiteHarness({
    hostname: 'www.primevideo.com',
    videoInit: (v) => {
      v.mediaKeys = {};
      v.rect = { left: 0, top: 0, width: 1280, height: 720 };
    }
  });
  const adVideo = addVideo(drmWithAd, 'https://cdn.example.com/preroll.mp4', {
    rect: { left: 0, top: 0, width: 1280, height: 720 }
  });
  adVideo.setAttribute('title', 'Advertisement');
  reEnable(drmWithAd);
  assert.equal(byClass(drmWithAd, 'mh-site-download-btn').length, 0);

  // 2. Video starts clear, then activates DRM via late setMediaKeys() on 'play' (no 'encrypted' event): detached.
  const lateKeys = createSiteHarness({ timers: clock, hostname: 'www.primevideo.com' });
  assert.equal(byClass(lateKeys, 'mh-site-download-btn').length, 1);
  lateKeys.video.mediaKeys = {};
  lateKeys.video.dispatchEvent({ type: 'play' });
  assert.equal(byClass(lateKeys, 'mh-site-download-btn').length, 0);

  // 3. SPA reuses the same <video> element for clear content even when 'encrypted' fired without src
  // and 'emptied' fired BEFORE async setMediaKeys(null) resolved (Shaka unload sequence).
  const spa = createSiteHarness({ timers: clock, hostname: 'www.youtube.com', videoSrc: '' });
  assert.equal(byClass(spa, 'mh-site-download-btn').length, 1);
  spa.video.mediaKeys = {};
  spa.video.dispatchEvent({ type: 'encrypted' });
  assert.equal(byClass(spa, 'mh-site-download-btn').length, 0);

  // 'emptied' fires while mediaKeys is still attached; then mediaKeys clears and clear metadata loads.
  spa.video.dispatchEvent({ type: 'emptied' });
  assert.equal(byClass(spa, 'mh-site-download-btn').length, 0);
  spa.video.mediaKeys = null;
  spa.video.currentSrc = 'https://cdn.example.com/free-video.mp4';
  spa.video.dispatchEvent({ type: 'loadedmetadata' });
  clock.advance(400);
  assert.equal(byClass(spa, 'mh-site-download-btn').length, 1);

  // 4. Dedicated container holding a 0x0 hidden DRM content video and a visible clear ad video must never attach or loop.
  const hiddenDrmWithAd = createSiteHarness({
    hostname: 'www.youtube.com',
    videoInit: (v) => {
      v.mediaKeys = {};
      v.rect = { left: 0, top: 0, width: 0, height: 0 };
    }
  });
  const ytAd = addVideo(hiddenDrmWithAd, 'https://cdn.example.com/yt-ad.mp4', {
    rect: { left: 0, top: 0, width: 1280, height: 720 }
  });
  ytAd.setAttribute('title', 'Advertisement');
  reEnable(hiddenDrmWithAd);
  assert.equal(byClass(hiddenDrmWithAd, 'mh-site-download-btn').length, 0);
  reEnable(hiddenDrmWithAd);
  assert.equal(byClass(hiddenDrmWithAd, 'mh-site-download-btn').length, 0);
});

test('site_overlay releases Escape dismissal when a menu option is clicked or its video leaves', async () => {
  const harness = createSiteHarness();
  const [wrap] = byClass(harness, 'mh-site-quality-wrap');
  const [toggle, menu] = wrap.children;
  const pageControl = new harness.FakeElement('button');

  await toggle.dispatchEvent(trustedClick());
  assert.equal(wrap.classList.contains('mh-is-open'), true);
  await menu.children[0].dispatchEvent(trustedClick());
  assert.equal(wrap.classList.contains('mh-is-open'), false);

  pageControl.focus();
  assert.equal(harness.doc.activeElement, pageControl);
  harness.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(harness.doc.activeElement, pageControl, 'Escape must not steal focus after option click');

  // Same guarantee when a fallback video is pruned while its menu was open.
  const fb = fallbackHarness([UPPER_RECT]);
  const [fbWrap] = byClass(fb, 'mh-site-quality-wrap');
  const [fbToggle] = fbWrap.children;
  await fbToggle.dispatchEvent(trustedClick());
  videosOf(fb)[0].remove();
  reEnable(fb);
  const fbControl = new fb.FakeElement('button');
  fbControl.focus();
  fb.doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(fb.doc.activeElement, fbControl, 'Escape must not steal focus after video removal');
});
