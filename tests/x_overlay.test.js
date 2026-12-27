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
const OVERLAY_CODE = fs.readFileSync(path.join(ROOT, 'src/content/x_overlay.js'), 'utf8');

const DEFAULT_VIDEO_CONFIG = Object.freeze({
  poster: 'https://pbs.twimg.com/ext_tw_video_thumb/2121651904099078267/pu/img/a.jpg',
  src: 'https://video.twimg.com/clip.mp4',
  sourceSrc: '',
  currentSrc: ''
});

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

function createDomHarness({ initialEnableXOverlay = true, videoConfig = {}, timers = null } = {}) {
  const videoCfg = { ...DEFAULT_VIDEO_CONFIG, ...videoConfig };
  let focusedElement = null;
  const docListeners = new Map();
  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.textContent = '';
      this.className = '';
      this.disabled = false;
      this.href = '';
      this.src = '';
      this.focus = () => {
        focusedElement = this;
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
          const has = this.classList.contains(name);
          const next = typeof force === 'boolean' ? force : !has;
          if (next) {
            this.classList.add(name);
          } else {
            this.classList.remove(name);
          }
          return next;
        },
        contains: (name) => this.className.split(/\s+/).includes(name)
      };
    }

    setAttribute(key, value) {
      this.attributes.set(key, String(value));
    }

    getAttribute(key) {
      return this.attributes.has(key) ? this.attributes.get(key) : null;
    }

    hasAttribute(key) {
      return this.attributes.has(key);
    }

    removeAttribute(key) {
      this.attributes.delete(key);
    }

    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    append(...nodes) {
      nodes.forEach((node) => this.appendChild(node));
    }

    remove() {
      if (!this.parentNode) {
        return;
      }
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) {
        this.listeners.set(type, []);
      }
      this.listeners.get(type).push(fn);
    }

    async trigger(type, { isTrusted = true } = {}) {
      const event = { isTrusted, preventDefault() {}, stopPropagation() {} };
      for (const fn of this.listeners.get(type) || []) {
        await fn(event);
      }
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) {
          return cur;
        }
        cur = cur.parentNode;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (matchesSimpleSelector(child, selector)) {
            out.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return out;
    }
  }

  function matchesSimpleSelector(el, selector) {
    if (selector === 'article[data-testid="tweet"]') {
      return el.tagName === 'ARTICLE' && el.getAttribute('data-testid') === 'tweet';
    }
    if (selector === '[data-testid="tweetPhoto"]') {
      return el.getAttribute('data-testid') === 'tweetPhoto';
    }
    if (selector === 'video') {
      return el.tagName === 'VIDEO';
    }
    if (selector === '[role="group"]') {
      return el.getAttribute('role') === 'group';
    }
    if (selector === 'a[href*="/status/"]') {
      return el.tagName === 'A' && (el.getAttribute('href') || '').includes('/status/');
    }
    if (selector === '.mh-x-download-btn') {
      return el.classList.contains('mh-x-download-btn');
    }
    if (selector === '.mh-x-quality-wrap') {
      return el.classList.contains('mh-x-quality-wrap');
    }
    if (selector === '.mh-x-quality-toggle') {
      return el.classList.contains('mh-x-quality-toggle');
    }
    if (selector === '.mh-x-quality-option') {
      return el.classList.contains('mh-x-quality-option');
    }
    if (selector === '[data-media-harvest-attached]') {
      return el.hasAttribute('data-media-harvest-attached');
    }
    return false;
  }

  const body = new FakeElement('body');
  const article = new FakeElement('article');
  article.setAttribute('data-testid', 'tweet');

  const statusLink = new FakeElement('a');
  statusLink.setAttribute('href', 'https://x.com/PunchingCat/status/2121651904099078267');
  const video = new FakeElement('video');
  if (videoCfg.poster) {
    video.setAttribute('poster', videoCfg.poster);
  }
  if (videoCfg.src) {
    video.setAttribute('src', videoCfg.src);
    video.src = videoCfg.src;
  }
  video.currentSrc = videoCfg.currentSrc;
  video.querySelector = (selector) => {
    if (selector === 'source[src]' && videoCfg.sourceSrc) {
      const source = new FakeElement('source');
      source.setAttribute('src', videoCfg.sourceSrc);
      return source;
    }
    return null;
  };
  const actionBar = new FakeElement('div');
  actionBar.setAttribute('role', 'group');

  article.append(statusLink, video, actionBar);
  body.appendChild(article);
  const addVideo = (parent, { src, ...state }) => {
    const extra = new FakeElement('video');
    extra.setAttribute('src', src);
    Object.assign(extra, state);
    parent.appendChild(extra);
    return extra;
  };

  const storageListeners = [];
  const runtimeMessageListeners = [];
  const sentMessages = [];
  const observerState = { observeCalls: 0, disconnectCalls: 0 };
  let queryCalls = 0;
  let lastRequestId = '';
  let mutationCallback = null;
  let sendMessageResponder = async (msg) => {
    sentMessages.push(msg);
    return { ok: true, downloadId: 1 };
  };

  class FakeMutationObserver {
    constructor(callback) {
      mutationCallback = callback;
    }
    observe() {
      observerState.observeCalls += 1;
    }
    disconnect() {
      observerState.disconnectCalls += 1;
    }
  }

  const context = {
    document: {
      body,
      get activeElement() {
        return focusedElement;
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
        return body.querySelectorAll(sel);
      }
    },
    MutationObserver: FakeMutationObserver,
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    chrome: {
      i18n: {
        getMessage: (key, subs) => (Array.isArray(subs) && subs.length ? `${key}:${subs.join(',')}` : key),
        getUILanguage: () => 'fr'
      },
      runtime: {
        onMessage: {
          addListener: (fn) => runtimeMessageListeners.push(fn)
        },
        sendMessage: async (msg) => {
          lastRequestId = msg.payload?.requestId ?? lastRequestId;
          return sendMessageResponder(msg);
        }
      },
      storage: {
        sync: {
          get: async () => ({
            user_settings: { enableXOverlay: initialEnableXOverlay }
          })
        },
        onChanged: {
          addListener: (fn) => storageListeners.push(fn)
        }
      }
    }
  };

  vm.runInNewContext(OVERLAY_COMMON_CODE, context, { filename: pathToFileURL(path.join(ROOT, 'src/content/overlay_common.js')).href });
  vm.runInNewContext(OVERLAY_CODE, context, { filename: pathToFileURL(path.join(ROOT, 'src/content/x_overlay.js')).href });
  return {
    body,
    article,
    video,
    addVideo,
    FakeElement,
    context,
    actionBar,
    sentMessages,
    lastRequestId: () => lastRequestId,
    storageListeners,
    runtimeMessageListeners,
    observerState,
    queryCount: () => queryCalls,
    fireMutation: () => mutationCallback(),
    setResponder: (fn) => {
      sendMessageResponder = fn;
    }
  };
}

test('x_overlay attaches inline button on tweet video and toggles live via storage.onChanged', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: true });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const buttons = harness.body.querySelectorAll('.mh-x-download-btn');
  assert.equal(buttons.length, 1);
  assert.equal(harness.observerState.observeCalls, 1);

  await buttons[0].trigger('click');
  assert.equal(harness.sentMessages.length, 1);
  assert.equal(harness.sentMessages[0].type, 'DOWNLOAD_TWEET_VIDEO');
  assert.equal(harness.sentMessages[0].payload.mediaId, '2121651904099078267');
  assert.equal(harness.sentMessages[0].payload.authorHandle, 'PunchingCat');

  // Toggle off live
  harness.storageListeners[0](
    { user_settings: { newValue: { enableXOverlay: false } } },
    'sync'
  );
  assert.equal(harness.body.querySelectorAll('.mh-x-download-btn').length, 0);
  assert.equal(harness.actionBar.hasAttribute('data-media-harvest-attached'), false);
  assert.equal(harness.observerState.disconnectCalls, 1);

  // Toggle back on live
  harness.storageListeners[0](
    { user_settings: { newValue: { enableXOverlay: true } } },
    'sync'
  );
  assert.equal(harness.body.querySelectorAll('.mh-x-download-btn').length, 1);
});

test('x_overlay stays inactive when enableXOverlay is false on initialization', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: false });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(harness.body.querySelectorAll('.mh-x-download-btn').length, 0);
  assert.equal(harness.observerState.observeCalls, 0);
});

test('x_overlay displays specific error labels and supports stream progress cancellation', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: true });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const btn = harness.body.querySelectorAll('.mh-x-download-btn')[0];
  harness.setResponder(async () => ({ ok: false, error: 'ENCRYPTED_STREAM' }));
  await btn.trigger('click');
  assert.equal(btn.children[1].textContent, 'x_btn_encrypted');
  assert.equal(btn.classList.contains('mh-is-error'), true);

  let finishDownload;
  let capturedReqId = '';
  harness.setResponder((msg) => {
    harness.sentMessages.push(msg);
    if (msg.type === 'DOWNLOAD_TWEET_VIDEO') {
      capturedReqId = msg.payload.requestId;
      return new Promise((resolve) => {
        finishDownload = resolve;
      });
    }
    if (msg.type === 'CANCEL_DOWNLOAD') {
      finishDownload({ ok: false, error: 'DOWNLOAD_CANCELLED' });
    }
    return Promise.resolve({ ok: true });
  });

  const pendingClick = btn.trigger('click');
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const listener of harness.runtimeMessageListeners) {
    listener({ type: 'DOWNLOAD_PROGRESS', requestId: capturedReqId, done: 3, total: 10 });
  }
  assert.equal(btn.children[1].textContent, 'x_btn_progress:3,10');
  assert.equal(btn.disabled, false);

  await btn.trigger('click');
  await pendingClick;
  assert.ok(harness.sentMessages.some((m) => m.type === 'CANCEL_DOWNLOAD' && m.requestId === capturedReqId));
  assert.equal(btn.children[1].textContent, 'x_btn_cancelled');
  assert.equal(btn.classList.contains('mh-is-error'), false);
});

test('x_overlay quick quality/audio menu forwards qualityPreference and audioOnly options', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: true });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const wrap = harness.body.querySelectorAll('.mh-x-quality-wrap')[0];
  const toggle = harness.body.querySelectorAll('.mh-x-quality-toggle')[0];
  const options = harness.body.querySelectorAll('.mh-x-quality-option');
  assert.ok(wrap && toggle);
  assert.equal(options.length, 6);

  await toggle.trigger('click');
  assert.equal(wrap.classList.contains('mh-is-open'), true);

  await options[1].trigger('click');
  assert.equal(wrap.classList.contains('mh-is-open'), false);
  assert.equal(harness.sentMessages.at(-1).payload.qualityPreference, 'lowest');
  assert.equal(harness.sentMessages.at(-1).payload.audioOnly, undefined);

  await options[2].trigger('click');
  assert.equal(harness.sentMessages.at(-1).payload.audioOnly, true);

  await options[3].trigger('click');
  assert.equal(harness.sentMessages.at(-1).payload.animatedPreset, 'gif');

  await options[4].trigger('click');
  assert.equal(harness.sentMessages.at(-1).payload.animatedPreset, 'whatsapp_sticker');

  await options[5].trigger('click');
  assert.equal(harness.sentMessages.at(-1).payload.animatedPreset, 'signal_sticker');

  harness.storageListeners[0](
    { user_settings: { newValue: { enableXOverlay: false } } },
    'sync'
  );
  assert.equal(harness.body.querySelectorAll('.mh-x-quality-wrap').length, 0);
});

test('x_overlay ignores untrusted clicks and keeps request ids and raw error codes off the page', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: true });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const btn = harness.body.querySelectorAll('.mh-x-download-btn')[0];
  const toggle = harness.body.querySelectorAll('.mh-x-quality-toggle')[0];
  const wrap = harness.body.querySelectorAll('.mh-x-quality-wrap')[0];
  const options = harness.body.querySelectorAll('.mh-x-quality-option');

  await btn.trigger('click', { isTrusted: false });
  await toggle.trigger('click', { isTrusted: false });
  assert.equal(wrap.classList.contains('mh-is-open'), false);
  for (const option of options) {
    await option.trigger('click', { isTrusted: false });
  }
  assert.equal(harness.sentMessages.length, 0);

  let attrsDuringRequest = null;
  harness.setResponder(async () => {
    attrsDuringRequest = [...btn.attributes.keys()];
    return { ok: false, error: 'SOME_INTERNAL_CODE' };
  });
  await btn.trigger('click');
  assert.equal(attrsDuringRequest.some((k) => k.includes('request-id')), false);
  assert.equal(btn.title, 'x_btn_error');
});

test('x_overlay extracts alphanumeric tweet_video ids from the poster, the <source> fallback and blob URLs', async () => {
  const gifPoster = createDomHarness({
    videoConfig: { poster: 'https://pbs.twimg.com/tweet_video_thumb/Ab-C_123xyz.jpg', src: '' }
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await gifPoster.body.querySelectorAll('.mh-x-download-btn')[0].trigger('click');
  assert.equal(gifPoster.sentMessages[0].payload.mediaId, 'Ab-C_123xyz');

  const sourceFallback = createDomHarness({
    videoConfig: { poster: '', src: '', sourceSrc: 'https://video.twimg.com/tweet_video/Zk9_Q-1.mp4' }
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await sourceFallback.body.querySelectorAll('.mh-x-download-btn')[0].trigger('click');
  assert.equal(sourceFallback.sentMessages[0].payload.mediaId, 'Zk9_Q-1');
  assert.equal(sourceFallback.sentMessages[0].payload.directSrc, 'https://video.twimg.com/tweet_video/Zk9_Q-1.mp4');

  const blobOnly = createDomHarness({
    videoConfig: { poster: '', src: '', currentSrc: 'blob:https://x.com/abc-123' }
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await blobOnly.body.querySelectorAll('.mh-x-download-btn')[0].trigger('click');
  assert.equal(blobOnly.sentMessages[0].payload.blobUrl, 'blob:https://x.com/abc-123');
  assert.equal(blobOnly.sentMessages[0].payload.directSrc, '');
  assert.equal(blobOnly.sentMessages[0].payload.mediaId, '');
});

test('x_overlay shares the common error labels, best quality value, lang attribute, and icon', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: true });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const btn = harness.body.querySelectorAll('.mh-x-download-btn')[0];
  assert.equal(btn.getAttribute('lang'), 'fr');
  assert.equal(btn.children[0].getAttribute('width'), '13');

  harness.setResponder(async () => ({ ok: false, error: 'DRM_PROTECTED' }));
  await btn.trigger('click');
  assert.equal(btn.children[1].textContent, 'x_btn_encrypted');

  harness.setResponder(async () => ({ ok: false, error: 'NO_AUDIO_TRACK' }));
  await btn.trigger('click');
  assert.equal(btn.children[1].textContent, 'popup_error_no_audio_track');

  harness.setResponder(async () => ({ ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' }));
  await btn.trigger('click');
  assert.equal(btn.children[1].textContent, 'x_btn_animated_unavailable');

  const mseLabels = [
    ['MSE_TIMEOUT', 'x_btn_timeout'],
    ['MSE_BUFFER_LIMIT', 'x_btn_too_large'],
    ['MSE_NOT_FOUND', 'x_btn_play_first']
  ];
  for (const [code, label] of mseLabels) {
    harness.setResponder(async () => ({ ok: false, error: code }));
    await btn.trigger('click');
    assert.equal(btn.children[1].textContent, label, code);
  }

  harness.setResponder(async (msg) => {
    harness.sentMessages.push(msg);
    return { ok: true };
  });
  const options = harness.body.querySelectorAll('.mh-x-quality-option');
  await options[0].trigger('click');
  assert.equal(harness.sentMessages.at(-1).payload.qualityPreference, 'best');
});

test('x_overlay debounce has a max wait under continuous mutations', async () => {
  const clock = createFakeClock();
  const harness = createDomHarness({ initialEnableXOverlay: true, timers: clock });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.observerState.observeCalls, 1);
  const before = harness.queryCount();
  // A mutation every 100 ms for 5 s: a plain 300 ms debounce would never fire.
  for (let elapsed = 0; elapsed < 5000; elapsed += 100) {
    harness.fireMutation();
    clock.advance(100);
  }
  assert.ok(harness.queryCount() > before, 'attachButtons never ran while mutations continued');
});

test('x_overlay shows the partial label with the note as tooltip on a truncated or trimmed download', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const btn = harness.body.querySelectorAll('.mh-x-download-btn')[0];

  harness.setResponder(async () => ({ ok: true, segmentsTruncated: true }));
  await btn.trigger('click');
  completeLast(harness);
  assert.equal(btn.children[1].textContent, 'x_btn_done_partial');
  assert.equal(btn.title, 'overlay_note_stream_truncated');
  assert.equal(btn.classList.contains('mh-is-error'), false);

  harness.setResponder(async () => ({ ok: true, excludedDurationSec: 75 }));
  await btn.trigger('click');
  completeLast(harness);
  assert.equal(btn.children[1].textContent, 'x_btn_done_partial');
  assert.equal(btn.title, 'popup_status_periods_excluded:1:15');
  assert.equal(btn.classList.contains('mh-is-error'), false);

  harness.setResponder(async () => ({ ok: true }));
  await btn.trigger('click');
  completeLast(harness);
  assert.equal(btn.children[1].textContent, 'x_btn_done');
  assert.equal(btn.title, '');
});

test('x_overlay marks its injected roots, never the action bar, so the scanner skips its icons', async () => {
  const harness = createDomHarness();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const btn = harness.body.querySelectorAll('.mh-x-download-btn')[0];
  const wrap = harness.body.querySelectorAll('.mh-x-quality-wrap')[0];
  assert.equal(btn.hasAttribute('data-media-harvest-ui'), true);
  assert.equal(wrap.hasAttribute('data-media-harvest-ui'), true);
  assert.equal(harness.actionBar.hasAttribute('data-media-harvest-ui'), false);
});

/** Delivers the end state of the last download request, as the background does. */
function completeLast(harness, state = 'complete', error = '', requestId = harness.lastRequestId()) {
  for (const listener of harness.runtimeMessageListeners) {
    listener({ type: 'DOWNLOAD_STATE_CHANGED', downloadId: 1, requestId, state, error });
  }
}

async function stateHarness() {
  const clock = createFakeClock();
  const harness = createDomHarness({ timers: clock });
  // The overlay reads its settings asynchronously before attaching
  await new Promise((resolve) => setImmediate(resolve));
  const btn = harness.body.querySelectorAll('.mh-x-download-btn')[0];
  return { clock, harness, btn, label: () => btn.children[1].textContent };
}

test('x_overlay follows the download state after ok: started, done, failed with its reason, cancelled', async () => {
  const { harness, btn, label } = await stateHarness();
  await btn.trigger('click');
  assert.equal(label(), 'x_btn_started');
  assert.equal(btn.disabled, false);
  completeLast(harness);
  assert.equal(label(), 'x_btn_done');

  await btn.trigger('click');
  completeLast(harness, 'interrupted', 'DOWNLOAD_NETWORK_ERROR');
  assert.equal(label(), 'x_btn_error');
  assert.equal(btn.title, 'popup_error_download_network');

  await btn.trigger('click');
  completeLast(harness, 'cancelled');
  assert.equal(label(), 'x_btn_cancelled');
  assert.equal(btn.classList.contains('mh-is-error'), false);
});

test('x_overlay buffers an early state and returns to idle when none arrives', async () => {
  const { clock, harness, btn, label } = await stateHarness();
  harness.setResponder(async () => {
    completeLast(harness);
    return { ok: true, downloadId: 1 };
  });
  await btn.trigger('click');
  assert.equal(label(), 'x_btn_done');

  harness.setResponder(async () => ({ ok: true, downloadId: 2 }));
  const options = harness.body.querySelectorAll('.mh-x-quality-option');
  await options[3].trigger('click');
  assert.equal(label(), 'x_btn_started');
  clock.advance(30000);
  assert.equal(label(), 'x_btn_download');
});

test('x_overlay sends the video of the post the user is on, with its position', async () => {
  const harness = createDomHarness();
  await new Promise((resolve) => setImmediate(resolve));
  const [btn] = harness.body.querySelectorAll('.mh-x-download-btn');
  const slot = () => {
    const element = new harness.FakeElement('div');
    element.setAttribute('data-testid', 'tweetPhoto');
    harness.article.appendChild(element);
    return element;
  };
  harness.video.remove();
  slot().appendChild(harness.video);
  const second = harness.addVideo(slot(), { src: 'https://video.twimg.com/second.mp4' });
  // A quoted post's video never counts, even when it is the one playing
  const quoted = new harness.FakeElement('article');
  quoted.setAttribute('data-testid', 'tweet');
  harness.article.appendChild(quoted);
  harness.addVideo(quoted, { src: 'https://video.twimg.com/quoted.mp4', paused: false });
  const sent = () => {
    const { directSrc, videoIndex, videoCount } = harness.sentMessages.at(-1).payload;
    return [directSrc, videoIndex, videoCount];
  };

  await btn.trigger('click');
  assert.deepEqual(sent(), ['https://video.twimg.com/clip.mp4', 1, 2]);

  harness.context.window = { innerWidth: 1000, innerHeight: 800 };
  harness.video.getBoundingClientRect = () => ({ left: 0, top: -500, width: 600, height: 400 });
  second.getBoundingClientRect = () => ({ left: 0, top: 100, width: 600, height: 400 });
  await btn.trigger('click');
  assert.deepEqual(sent(), ['https://video.twimg.com/second.mp4', 2, 2]);

  harness.video.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400 });
  harness.video.paused = false;
  await btn.trigger('click');
  assert.deepEqual(sent(), ['https://video.twimg.com/clip.mp4', 1, 2]);
});

const ID_ONE = '1111111111111111111';
const ID_TWO = '2222222222222222222';
const videoSource = (id) => `https://video.twimg.com/ext_tw_video/${id}/pu/vid/a.mp4`;

/** A post with two videos, the second one playing; with media slots when asked. */
async function twoVideoPost({ slots }) {
  const harness = createDomHarness({ videoConfig: { poster: '', src: videoSource(ID_ONE) } });
  const holder = () => {
    if (!slots) {
      return harness.article;
    }
    const element = new harness.FakeElement('div');
    element.setAttribute('data-testid', 'tweetPhoto');
    harness.article.appendChild(element);
    return element;
  };
  if (slots) {
    harness.video.remove();
    holder().appendChild(harness.video);
  }
  const secondHolder = holder();
  const second = harness.addVideo(secondHolder, { src: videoSource(ID_TWO), paused: false });
  await new Promise((resolve) => setImmediate(resolve));
  const [btn] = harness.body.querySelectorAll('.mh-x-download-btn');
  const click = async () => {
    await btn.trigger('click');
    const { mediaId, hasSeveralVideos, videoIndex, videoCount, isPositionUnknown } = harness.sentMessages.at(-1).payload;
    return { mediaId, hasSeveralVideos, videoIndex, videoCount, isPositionUnknown };
  };
  return { harness, second, secondHolder, click };
}

test('x_overlay keeps the position of a video when the others are unmounted', async () => {
  const { harness, click } = await twoVideoPost({ slots: true });
  const expected = { mediaId: ID_TWO, hasSeveralVideos: true, videoIndex: 2, videoCount: 2, isPositionUnknown: undefined };
  assert.deepEqual(await click(), expected);
  harness.video.remove();
  assert.deepEqual(await click(), expected);
});

test('x_overlay names by media when the page gives no stable position', async () => {
  const unknown = {
    mediaId: ID_TWO, hasSeveralVideos: true, videoIndex: undefined, videoCount: undefined, isPositionUnknown: true
  };
  const bare = await twoVideoPost({ slots: false });
  assert.deepEqual(await bare.click(), unknown);
  bare.harness.video.remove();
  assert.deepEqual(await bare.click(), unknown);

  // The slot of the first video goes with it: the remaining one must not become the first
  const dropped = await twoVideoPost({ slots: true });
  dropped.harness.video.parentNode.remove();
  assert.deepEqual(await dropped.click(), unknown);
});

test('x_overlay names by media once a slot of the post has gone', async () => {
  const { harness, click } = await twoVideoPost({ slots: true });
  const photo = new harness.FakeElement('div');
  photo.setAttribute('data-testid', 'tweetPhoto');
  harness.article.children.unshift(photo);
  photo.parentNode = harness.article;
  assert.deepEqual(await click(), {
    mediaId: ID_TWO, hasSeveralVideos: true, videoIndex: 3, videoCount: 3, isPositionUnknown: undefined
  });
  photo.remove();
  assert.deepEqual(await click(), {
    mediaId: ID_TWO, hasSeveralVideos: true, videoIndex: undefined, videoCount: undefined, isPositionUnknown: true
  });
});

test('x_overlay releases Escape dismissal when a quality menu option is clicked', async () => {
  const harness = createDomHarness({ initialEnableXOverlay: true, timers: createFakeClock() });
  await new Promise((resolve) => setImmediate(resolve));

  const toggle = harness.body.querySelectorAll('.mh-x-quality-toggle')[0];
  const options = harness.body.querySelectorAll('.mh-x-quality-option');
  const pageInput = new harness.FakeElement('input');

  await toggle.trigger('click');
  await options[1].trigger('click');

  pageInput.focus();
  assert.equal(harness.context.document.activeElement, pageInput);
  harness.context.document.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(harness.context.document.activeElement, pageInput);
});
