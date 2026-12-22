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

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DEFAULT_SETTINGS,
  HOST_ACCESS_ORIGINS,
  IMAGE_CONVERT_FORMATS,
  LIMITS,
  LIVE_RECORD_END_REASONS,
  MESSAGE_TYPES,
  POPUP_VIEW_MODES,
  SORT_MODES,
  STORAGE_KEYS,
  UNIT_CONVERSIONS
} from '../src/config/constants.js';
import { createLightboxController } from '../src/popup/lightbox_controller.js';
import { formatBytes } from '../src/popup/popup_helpers.js';
import { createHistoryController } from '../src/popup/history_controller.js';
import { createPopupController } from '../src/popup/popup.js';
import { createFakeBatchQueue } from './fake_batch_queue.js';

function createFakeNode(tagName, id = '', initialClasses = []) {
  const classes = new Set(initialClasses);
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  let selectedIdx = 0;
  let explicitValue = '';

  const node = {
    tagName: tagName.toUpperCase(),
    id,
    type: '',
    value: '',
    textContent: '',
    title: '',
    src: '',
    alt: '',
    loading: '',
    disabled: false,
    dataset: {},
    style: {},
    parentNode: null,
    children,
    get isConnected() {
      let cur = node;
      while (cur.parentNode) {
        cur = cur.parentNode;
      }
      return cur.id === 'ROOT';
    },
    get nextSibling() {
      if (!node.parentNode) {
        return null;
      }
      const siblings = node.parentNode.children;
      const idx = siblings.indexOf(node);
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
    },
    classList: {
      add: (...list) => list.forEach((c) => classes.add(c)),
      remove: (...list) => list.forEach((c) => classes.delete(c)),
      toggle: (c, force) => (force === undefined
        ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true))
        : (force ? (classes.add(c), true) : (classes.delete(c), false))),
      contains: (c) => classes.has(c)
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) {
        listeners.set(ev, []);
      }
      listeners.get(ev).push(fn);
    },
    dispatchEvent: async (ev) => {
      for (const fn of listeners.get(ev.type) || []) {
        await fn(ev);
      }
    },
    appendChild: (child) => {
      if (child.parentNode) {
        const oldList = child.parentNode.children;
        const oldIdx = oldList.indexOf(child);
        if (oldIdx >= 0) {
          oldList.splice(oldIdx, 1);
        }
      }
      child.parentNode = node;
      children.push(child);
      return child;
    },
    insertBefore: (child, anchor) => {
      if (child.parentNode) {
        const oldList = child.parentNode.children;
        const oldIdx = oldList.indexOf(child);
        if (oldIdx >= 0) {
          oldList.splice(oldIdx, 1);
        }
      }
      child.parentNode = node;
      if (!anchor) {
        children.push(child);
        return child;
      }
      const anchorIdx = children.indexOf(anchor);
      if (anchorIdx < 0) {
        children.push(child);
      } else {
        children.splice(anchorIdx, 0, child);
      }
      return child;
    },
    remove: () => {
      if (node.parentNode) {
        const idx = node.parentNode.children.indexOf(node);
        if (idx >= 0) {
          node.parentNode.children.splice(idx, 1);
        }
        node.parentNode = null;
      }
    },
    append: (...nodes) => nodes.forEach((n) => node.appendChild(n)),
    replaceChildren: (...nodes) => {
      children.forEach((c) => {
        c.parentNode = null;
      });
      children.length = 0;
      nodes.forEach((n) => node.appendChild(n));
    },
    querySelector: (sel) => {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return children.find((c) => c.classList.contains(cls)) || null;
      }
      return children.find((c) => c.tagName === sel.toUpperCase()) || null;
    },
    get options() {
      return children;
    },
    get selectedIndex() {
      return selectedIdx;
    },
    set selectedIndex(idx) {
      selectedIdx = idx;
      explicitValue = children[idx] ? children[idx].value : '';
    }
  };

  if (tagName === 'select') {
    Object.defineProperty(node, 'value', {
      get: () => explicitValue || (children[selectedIdx] ? children[selectedIdx].value : ''),
      set: (v) => {
        explicitValue = v;
        const found = children.findIndex((c) => c.value === v);
        if (found >= 0) {
          selectedIdx = found;
        }
      }
    });
  }

  Object.defineProperty(node, 'className', {
    get: () => Array.from(classes).join(' '),
    set: (val) => {
      classes.clear();
      for (const part of String(val).split(/\s+/).filter(Boolean)) {
        classes.add(part);
      }
    }
  });

  return node;
}

function createFakePopupDocument() {
  const root = createFakeNode('body', 'ROOT');
  const ids = new Map();
  const makeTracked = (tag, id, cls = []) => {
    const el = createFakeNode(tag, id, cls);
    root.appendChild(el);
    ids.set(id, el);
    return el;
  };

  makeTracked('main', 'mediaList');
  makeTracked('div', 'hintBanner', ['hidden']);
  makeTracked('div', 'hostAccessBanner', ['hidden']);
  const hostAccessGrantBtn = makeTracked('button', 'hostAccessGrantBtn');
  hostAccessGrantBtn.focusCount = 0;
  hostAccessGrantBtn.focus = () => {
    hostAccessGrantBtn.focusCount += 1;
  };
  makeTracked('div', 'statusBanner', ['hidden']);
  makeTracked('div', 'statusAnnouncer');
  makeTracked('button', 'cancelZipBtn', ['hidden']);
  makeTracked('input', 'searchInput');
  makeTracked('select', 'sortSelect');
  makeTracked('button', 'viewModeBtn');
  makeTracked('div', 'imageFiltersBar', ['hidden']);
  makeTracked('select', 'minImagePxSelect');
  makeTracked('select', 'imageExtFilterSelect');
  makeTracked('select', 'imageOrientationFilterSelect');
  makeTracked('select', 'imageScaleSelect');
  makeTracked('select', 'imageConvertSelect', ['hidden']);
  makeTracked('select', 'zipRenameSelect', ['hidden']);
  makeTracked('div', 'selectionBar', ['hidden']);
  makeTracked('button', 'selectAllBtn');
  makeTracked('div', 'selectionActions', ['hidden']);
  makeTracked('span', 'selectionCount');
  makeTracked('button', 'clearSelectionBtn', ['hidden']);
  makeTracked('button', 'downloadSelectedBtn');
  makeTracked('button', 'downloadZipBtn');
  makeTracked('div', 'imageLightbox', ['hidden']);
  makeTracked('div', 'lightboxBackdrop');
  makeTracked('span', 'lightboxTitle');
  makeTracked('span', 'lightboxMeta', ['hidden']);
  makeTracked('div', 'lightboxStage', ['lightbox-stage', 'is-bg-checker']);
  makeTracked('img', 'lightboxImg');
  makeTracked('button', 'lightboxBgCheckerBtn', ['is-active']);
  makeTracked('button', 'lightboxBgLightBtn');
  makeTracked('button', 'lightboxBgDarkBtn');
  makeTracked('button', 'lightboxCopyBtn');
  makeTracked('button', 'lightboxDownloadBtn');
  makeTracked('button', 'lightboxCloseBtn');
  makeTracked('div', 'lightboxStatus', ['hidden']);
  makeTracked('div', 'lightboxPaletteBar', ['hidden']);
  makeTracked('div', 'lightboxPaletteSwatches');
  makeTracked('button', 'lightboxCurrentColorBtn');
  makeTracked('button', 'downloadAllBtn', ['hidden']);
  makeTracked('button', 'stopBatchBtn', ['hidden']);
  makeTracked('div', 'batchConfirmBar', ['hidden']);
  makeTracked('span', 'batchConfirmText');
  makeTracked('button', 'batchConfirmBtn');
  makeTracked('button', 'batchCancelBtn');
  makeTracked('button', 'refreshBtn');
  const reloadTabBtn = makeTracked('button', 'reloadTabBtn');
  reloadTabBtn.focusCount = 0;
  reloadTabBtn.focus = () => {
    reloadTabBtn.focusCount += 1;
  };
  makeTracked('button', 'tabCaptureBtn');
  makeTracked('span', 'tabCaptureLabel');
  makeTracked('button', 'clearBtn');
  makeTracked('button', 'packToggleBtn');
  makeTracked('section', 'packDrawer', ['hidden']);
  makeTracked('button', 'packClearBtn');
  makeTracked('ul', 'packList');
  makeTracked('p', 'packEmpty');
  makeTracked('button', 'historyToggleBtn');
  makeTracked('section', 'historyDrawer', ['hidden']);
  makeTracked('button', 'historyClearBtn');
  makeTracked('ul', 'historyList');
  makeTracked('div', 'filterBar');
  makeTracked('p', 'historyEmpty', ['hidden']);
  makeTracked('button', 'sidePanelBtn');
  makeTracked('button', 'optionsBtn');
  makeTracked('button', 'companionPageBtn', ['hidden']);
  makeTracked('span', 'countAll');
  makeTracked('span', 'countVideos');
  makeTracked('span', 'countImages');
  makeTracked('span', 'countSvg');
  makeTracked('span', 'countAudio');
  makeTracked('span', 'countSubtitles');

  const filterAll = makeTracked('button', 'filterAll', ['filter-btn', 'active']);
  filterAll.dataset.filter = 'all';
  const filterVideos = makeTracked('button', 'filterVideos', ['filter-btn']);
  filterVideos.dataset.filter = 'videos';
  const filterImages = makeTracked('button', 'filterImages', ['filter-btn']);
  filterImages.dataset.filter = 'images';
  const filterSvg = makeTracked('button', 'filterSvg', ['filter-btn']);
  filterSvg.dataset.filter = 'svg';
  const filterAudio = makeTracked('button', 'filterAudio', ['filter-btn']);
  filterAudio.dataset.filter = 'audio';
  const filterSubtitles = makeTracked('button', 'filterSubtitles', ['filter-btn']);
  filterSubtitles.dataset.filter = 'subtitles';

  return {
    documentElement: { lang: '' },
    getElementById: (id) => ids.get(id) || null,
    querySelectorAll: (sel) => (
      sel === '.filter-btn'
        ? [filterAll, filterVideos, filterImages, filterSvg, filterAudio, filterSubtitles]
        : []
    ),
    createElement: (tag) => createFakeNode(tag),
    createElementNS: (_ns, tag) => createFakeNode(tag)
  };
}

test('popup controller filters, searches, sorts, bounds INSPECT_HLS concurrency, and passes promptSaveAs', async () => {
  const doc = createFakePopupDocument();
  const winListeners = new Map();
  const sentMessages = [];
  let activeInspects = 0;
  let maxActiveInspects = 0;

  const items = [
    {
      url: 'https://cdn.example.com/small.jpg',
      type: 'image',
      isStream: false,
      source: 'dom',
      suggestedFilename: 'small.jpg',
      sizeBytes: 200
    },
    {
      url: 'https://cdn.example.com/s1.m3u8',
      type: 'stream',
      isStream: true,
      source: 'network',
      suggestedFilename: 'alpha.mp4'
    },
    {
      url: 'https://cdn.example.com/s2.m3u8',
      type: 'stream',
      isStream: true,
      source: 'network',
      suggestedFilename: 'beta.mp4'
    },
    {
      url: 'https://cdn.example.com/s3.m3u8',
      type: 'stream',
      isStream: true,
      source: 'network',
      suggestedFilename: 'gamma.mp4'
    },
    {
      url: 'https://cdn.example.com/s4.m3u8',
      type: 'stream',
      isStream: true,
      source: 'network',
      suggestedFilename: 'delta.mp4'
    }
  ];

  const chromeApi = {
    tabs: {
      query: async () => [{ id: 10, url: 'https://example.com/watch' }],
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} }
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.INSPECT_HLS) {
          activeInspects += 1;
          maxActiveInspects = Math.max(maxActiveInspects, activeInspects);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeInspects -= 1;
          return {
            ok: true,
            streamFormat: 'hls',
            encrypted: false,
            isDynamic: false,
            totalDurationSec: 30,
            variants: [{ url: msg.url, bandwidth: 1000000, estimatedBytes: 4096 }]
          };
        }
        if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
          return { ok: true, downloadId: 1, requestId: msg.payload.requestId };
        }
        return { ok: true };
      }
    }
  };

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: (ev, fn) => winListeners.set(ev, fn) },
    chromeApi,
    loadSettingsFn: async () => ({ ...DEFAULT_SETTINGS, promptSaveAs: true }),
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    batchDelayMs: 0
  });

  await controller.init();
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.ok(maxActiveInspects <= 3 && maxActiveInspects >= 2);
  assert.equal(controller.els.countAll.textContent, '5');
  assert.equal(controller.els.countVideos.textContent, '4');
  assert.equal(controller.els.countImages.textContent, '1');
  assert.equal(winListeners.has('pagehide'), true);

  // Filter + search narrows visible cards cleanly
  controller.els.searchInput.value = 'gamma';
  await controller.els.searchInput.dispatchEvent({ type: 'input' });
  const visibleCards = controller.els.mediaList.children.filter((c) => !c.classList.contains('hidden'));
  assert.equal(visibleCards.length, 1);

  // Triggering download forwards promptSaveAs=true
  const gammaEntry = controller.state.cardsByUrl.get('https://cdn.example.com/s3.m3u8');
  await controller.triggerDownload(gammaEntry, gammaEntry.item.url);
  const dlMsg = sentMessages.find((m) => m.type === MESSAGE_TYPES.DOWNLOAD_MEDIA);
  assert.equal(dlMsg.payload.saveAs, true);
});

test('popup controller requires in-DOM confirmation at BATCH_CONFIRM_THRESHOLD and supports stopping mid-batch', async () => {
  const doc = createFakePopupDocument();
  const downloadedUrls = [];
  let stopTriggered = false;

  const manyImages = Array.from({ length: 12 }, (_, idx) => ({
    url: `https://cdn.example.com/img_${idx}.jpg`,
    type: 'image',
    isStream: false,
    source: 'dom',
    suggestedFilename: `img_${idx}.jpg`
  }));

  let controller;
  const queue = createFakeBatchQueue({
    download: (msg) => chromeApi.runtime.sendMessage(msg),
    onProgress: (msg) => controller.handleRuntimeMessage(msg)
  });
  const chromeApi = {
    tabs: {
      query: async () => [{ id: 11, url: 'https://example.com/gallery' }],
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} }
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items: manyImages, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
          downloadedUrls.push(msg.payload.url);
          if (downloadedUrls.length === 2 && !stopTriggered) {
            stopTriggered = true;
            await controller.els.stopBatchBtn.dispatchEvent({ type: 'click' });
          }
          return { ok: true, downloadId: downloadedUrls.length };
        }
        return queue.handle(msg) || { ok: true };
      }
    }
  };

  controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    batchDelayMs: 0
  });

  await controller.init();
  assert.equal(controller.els.downloadAllBtn.classList.contains('hidden'), false);
  assert.equal(controller.els.batchConfirmBar.classList.contains('hidden'), true);

  await controller.els.downloadAllBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.batchConfirmBar.classList.contains('hidden'), false);
  assert.equal(controller.els.batchConfirmText.textContent, 'popup_confirm_download_all:12');
  assert.equal(downloadedUrls.length, 0);

  await controller.els.batchConfirmBtn.dispatchEvent({ type: 'click' });
  await queue.settled();
  assert.equal(downloadedUrls.length, 2);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_batch_stopped');
});

test('popup controller reattaches active builds, handles filtered empty state reset, and summarizes partial batch failures', async () => {
  const doc = createFakePopupDocument();
  const items = [
    {
      url: 'https://cdn.example.com/live.m3u8',
      type: 'stream',
      isStream: true,
      source: 'network',
      suggestedFilename: 'live.mp4'
    },
    {
      url: 'https://cdn.example.com/ok.jpg',
      type: 'image',
      isStream: false,
      source: 'dom',
      suggestedFilename: 'ok.jpg'
    },
    {
      url: 'https://cdn.example.com/bad.jpg',
      type: 'image',
      isStream: false,
      source: 'dom',
      suggestedFilename: 'bad.jpg'
    }
  ];

  let controller;
  const queue = createFakeBatchQueue({
    download: (msg) => chromeApi.runtime.sendMessage(msg),
    onProgress: (msg) => controller.handleRuntimeMessage(msg)
  });
  const chromeApi = {
    tabs: {
      query: async () => [{ id: 15, url: 'https://example.com/feed' }],
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} }
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.GET_ACTIVE_BUILDS) {
          return {
            ok: true,
            builds: [{ requestId: 'req-bg-1', url: 'https://cdn.example.com/live.m3u8', done: 4, total: 10 }]
          };
        }
        if (msg.type === MESSAGE_TYPES.INSPECT_HLS) {
          return { ok: false, error: 'FETCH_TIMEOUT' };
        }
        if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
          if (msg.payload.url.endsWith('bad.jpg')) {
            return { ok: false, error: 'HTTP 403' };
          }
          return { ok: true, downloadId: 9 };
        }
        return queue.handle(msg) || { ok: true };
      }
    }
  };

  controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    batchDelayMs: 0
  });

  await controller.init();

  // Reattached active build preserves progress and cancel control across popup reopen
  const streamEntry = controller.state.cardsByUrl.get('https://cdn.example.com/live.m3u8');
  assert.equal(streamEntry.activeRequestId, 'req-bg-1');
  assert.equal(streamEntry.cancelBtn.classList.contains('hidden'), false);
  assert.equal(streamEntry.progressEl.textContent, 'popup_status_hls_segments:4,10');

  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED,
    requestId: 'req-bg-1',
    url: 'https://cdn.example.com/live.m3u8',
    ok: true
  });
  assert.equal(streamEntry.activeRequestId, '');
  assert.equal(streamEntry.cancelBtn.classList.contains('hidden'), true);
  assert.equal(streamEntry.downloadBtn.disabled, false);

  // Empty search state displays filter-specific message and Reset filters restores items
  controller.els.searchInput.value = 'no-match-query';
  await controller.els.searchInput.dispatchEvent({ type: 'input' });
  const emptyEl = controller.els.mediaList.querySelector('.empty-state');
  assert.ok(emptyEl);
  assert.equal(emptyEl.children[0].textContent, 'popup_status_filter_empty');
  await emptyEl.children[1].dispatchEvent({ type: 'click' });
  assert.equal(controller.els.searchInput.value, '');
  assert.equal(controller.els.mediaList.querySelector('.empty-state'), null);

  // Batch download reports partial failure count
  await controller.executeBatchDownloads(items.slice(1));
  await queue.settled();
  assert.equal(
    controller.els.statusBanner.textContent,
    'popup_status_batch_partial:1,1,popup_error_http_status:403'
  );
});

test('popup controller supports multi-select mixed batches, subtitles filter, side panel open, and UI state persistence', async () => {
  const localStore = {
    [STORAGE_KEYS.POPUP_UI_STATE]: { filter: 'subtitles', sortBy: SORT_MODES.SIZE_DESC }
  };
  const items = [
    {
      url: 'https://cdn.example.com/captions.vtt',
      type: 'subtitle',
      ext: 'vtt',
      isStream: false,
      source: 'dom',
      suggestedFilename: 'captions.vtt',
      sizeBytes: 2048
    },
    {
      url: 'https://cdn.example.com/hls/master.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      source: 'network',
      suggestedFilename: 'video.mp4',
      sizeBytes: 5000000
    },
    {
      url: 'https://cdn.example.com/cover.jpg',
      type: 'image',
      ext: 'jpg',
      isStream: false,
      source: 'dom',
      suggestedFilename: 'cover.jpg',
      sizeBytes: 120000
    }
  ];

  const openedSidePanels = [];
  let winClosed = false;
  const downloadPayloads = [];
  const doc = createFakePopupDocument();

  let controller;
  const queue = createFakeBatchQueue({
    download: (msg) => chromeApi.runtime.sendMessage(msg),
    onProgress: (msg) => controller.handleRuntimeMessage(msg)
  });
  const chromeApi = {
    storage: {
      local: {
        get: async (key) => ({ [key]: localStore[key] }),
        set: async (obj) => {
          Object.assign(localStore, obj);
        }
      }
    },
    windows: {
      getCurrent: async () => ({ id: 99 })
    },
    sidePanel: {
      open: async (opts) => openedSidePanels.push(opts)
    },
    tabs: {
      query: async () => [{ id: 21, windowId: 99, url: 'https://example.com/watch' }],
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} }
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.INSPECT_HLS) {
          return {
            ok: true,
            encrypted: false,
            isDynamic: false,
            variants: [{ url: 'https://cdn.example.com/hls/720.m3u8', resolution: '1280x720', bandwidth: 1500000 }],
            audioTracks: [],
            subtitles: []
          };
        }
        if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
          downloadPayloads.push(msg.payload);
          return { ok: true, downloadId: downloadPayloads.length };
        }
        return queue.handle(msg) || { ok: true };
      }
    }
  };

  controller = createPopupController({
    documentRef: doc,
    windowRef: {
      addEventListener: () => {},
      close: () => {
        winClosed = true;
      }
    },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    batchDelayMs: 0
  });

  await controller.init();

  // Restored filter='subtitles' and sortBy='size_desc' cleanly
  assert.equal(controller.state.filter, 'subtitles');
  assert.equal(controller.state.sortBy, SORT_MODES.SIZE_DESC);
  assert.equal(controller.els.countSubtitles.textContent, '1');
  assert.equal(controller.els.mediaList.children.filter((c) => !c.classList.contains('hidden')).length, 1);

  // Switch back to 'all', verify persistence updated
  await controller.els.filterBtns[0].dispatchEvent({ type: 'click' });
  assert.equal(localStore[STORAGE_KEYS.POPUP_UI_STATE].filter, 'all');
  assert.equal(controller.els.selectionBar.classList.contains('hidden'), false);
  assert.equal(controller.els.downloadSelectedBtn.disabled, true);

  // Select all, then deselect cover.jpg so only subtitle + HLS stream remain selected
  await controller.els.selectAllBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.downloadSelectedBtn.disabled, false);
  assert.equal(controller.els.downloadSelectedBtn.textContent, 'popup_action_download_selected:3');
  assert.equal(controller.els.selectAllBtn.textContent, 'popup_action_deselect_all');
  assert.equal(controller.els.clearSelectionBtn.classList.contains('hidden'), false);

  const coverEntry = controller.state.cardsByUrl.get('https://cdn.example.com/cover.jpg');
  coverEntry.selectCheckbox.checked = false;
  await coverEntry.selectCheckbox.dispatchEvent({ type: 'change' });
  assert.equal(controller.els.downloadSelectedBtn.textContent, 'popup_action_download_selected:2');

  // Clear selection resets all checkboxes and selection state
  await controller.els.clearSelectionBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.state.selectedUrls.size, 0);
  assert.equal(controller.els.clearSelectionBtn.classList.contains('hidden'), true);

  // Re-select for batch download
  await controller.els.selectAllBtn.dispatchEvent({ type: 'click' });
  coverEntry.selectCheckbox.checked = false;
  await coverEntry.selectCheckbox.dispatchEvent({ type: 'change' });

  await controller.els.downloadSelectedBtn.dispatchEvent({ type: 'click' });
  await queue.settled();
  assert.equal(downloadPayloads.length, 2);
  assert.equal(downloadPayloads[0].isStream, true);
  assert.equal(downloadPayloads[0].playlistUrl, 'https://cdn.example.com/hls/720.m3u8');
  assert.equal(downloadPayloads[1].isStream, false);
  assert.equal(downloadPayloads[1].url, 'https://cdn.example.com/captions.vtt');

  // Side panel button opens panel for current window and closes popup
  await controller.els.sidePanelBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(openedSidePanels, [{ windowId: 99 }]);
  assert.equal(winClosed, true);
});

test('popup controller handles keyboard shortcuts, clear confirmation, and empty state guidance', async () => {
  const doc = createFakePopupDocument();
  let mediaList = [
    {
      url: 'https://cdn.example.com/video.mp4',
      type: 'video',
      source: 'dom',
      suggestedFilename: 'video.mp4'
    }
  ];

  const chromeApi = {
    tabs: {
      query: async () => [{ id: 10, url: 'https://example.com' }]
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items: mediaList, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB) {
          mediaList = [];
          return { ok: true };
        }
        return { ok: true };
      }
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {}
      },
      sync: {
        get: async () => ({})
      }
    }
  };

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k) => k,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });

  await controller.init();
  assert.equal(controller.state.items.length, 1);

  // Slash focuses search input
  let searchFocused = false;
  controller.els.searchInput.focus = () => { searchFocused = true; };
  controller.handleGlobalKeyDown({ key: '/', preventDefault: () => {} });
  assert.equal(searchFocused, true);

  // Escape clears search when focused
  doc.activeElement = controller.els.searchInput;
  controller.els.searchInput.value = 'findme';
  controller.state.searchQuery = 'findme';
  controller.handleGlobalKeyDown({ key: 'Escape' });
  assert.equal(controller.els.searchInput.value, '');
  assert.equal(controller.state.searchQuery, '');

  // Escape dismisses batch confirmation
  controller.state.pendingBatchItems = mediaList;
  assert.ok(controller.state.pendingBatchItems);
  controller.handleGlobalKeyDown({ key: 'Escape' });
  assert.equal(controller.state.pendingBatchItems, null);

  // Clear button asks confirmation on first click and clears on second click
  await controller.els.clearBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_confirm_clear');
  await controller.els.clearBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_cleared');
  assert.equal(controller.els.statusBanner.classList.contains('hidden'), false);

  // Empty state displays both base message and playback guidance hint
  const emptyState = controller.els.mediaList.children.find((c) => c.classList.contains('empty-state'));
  assert.ok(emptyState);
  assert.equal(emptyState.children.length, 3);
  assert.equal(emptyState.children[0].textContent, 'popup_status_empty');
  assert.equal(emptyState.children[1].textContent, 'popup_status_empty_hint');
  assert.equal(emptyState.children[2].textContent, 'popup_action_reload_tab');
});

test('popup controller manages SVG filter, gallery grid persistence, and image conversion', async () => {
  const doc = createFakePopupDocument();
  const savedUiStates = [];
  const downloadPayloads = [];
  const items = [
    {
      url: 'https://cdn.example.com/photo.webp',
      type: 'image',
      ext: 'webp',
      isStream: false,
      source: 'dom',
      suggestedFilename: 'photo.webp'
    },
    {
      url: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3Crect%2F%3E%3C%2Fsvg%3E',
      type: 'image',
      ext: 'svg',
      width: 32,
      height: 32,
      isStream: false,
      source: 'dom',
      svgMarkup: '<svg><rect/></svg>',
      suggestedFilename: 'logo.svg'
    }
  ];

  const chromeApi = {
    tabs: {
      query: async () => [{ id: 12, url: 'https://example.com' }]
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
          downloadPayloads.push(msg.payload);
          return { ok: true };
        }
        return { ok: true };
      }
    },
    storage: {
      local: {
        get: async () => ({
          [STORAGE_KEYS.POPUP_UI_STATE]: {
            filter: 'all',
            sortBy: SORT_MODES.DEFAULT,
            viewMode: POPUP_VIEW_MODES.GRID
          }
        }),
        set: async (obj) => {
          savedUiStates.push(obj[STORAGE_KEYS.POPUP_UI_STATE]);
        }
      },
      sync: {
        get: async () => ({})
      }
    }
  };

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k) => k,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });

  await controller.init();
  assert.equal(controller.els.countSvg.textContent, '1');
  assert.equal(controller.els.mediaList.classList.contains('is-grid'), true);
  assert.equal(controller.els.imageConvertSelect.classList.contains('hidden'), false);

  // Toggling viewMode switches back to list and persists viewMode
  await controller.els.viewModeBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.state.viewMode, POPUP_VIEW_MODES.LIST);
  assert.equal(controller.els.mediaList.classList.contains('is-grid'), false);
  assert.equal(savedUiStates.at(-1).viewMode, POPUP_VIEW_MODES.LIST);

  // Switching to SVG filter hides non-SVG images
  await doc.getElementById('filterSvg').dispatchEvent({ type: 'click' });
  assert.equal(controller.state.filter, 'svg');
  assert.equal(controller.state.cardsByUrl.get('https://cdn.example.com/photo.webp').card.classList.contains('hidden'), true);
  assert.equal(controller.state.cardsByUrl.get('data:image/svg+xml;charset=utf-8,%3Csvg%3E%3Crect%2F%3E%3C%2Fsvg%3E').card.classList.contains('hidden'), false);

  // Clicking PNG convert chip dispatches convertTo='png' with .png filename
  const svgEntry = controller.state.cardsByUrl.get('data:image/svg+xml;charset=utf-8,%3Csvg%3E%3Crect%2F%3E%3C%2Fsvg%3E');
  await svgEntry.convertPngBtn.dispatchEvent({ type: 'click' });
  assert.equal(downloadPayloads.length, 1);
  assert.equal(downloadPayloads[0].convertTo, IMAGE_CONVERT_FORMATS.PNG);
  assert.equal(downloadPayloads[0].filename, 'logo.png');
  assert.ok(downloadPayloads[0].requestId);
});

test('popup controller manages quick image filters, SVG scale, batch ZIP export, and lightbox modal', async () => {
  const doc = createFakePopupDocument();
  const zipPayloads = [];
  const convertPayloads = [];
  const savedStates = [];

  const items = [
    {
      url: 'https://cdn.example.com/banner.webp',
      type: 'image',
      ext: 'webp',
      width: 1200,
      height: 600,
      isStream: false,
      source: 'dom',
      suggestedFilename: 'banner.webp'
    },
    {
      url: 'https://cdn.example.com/tiny.png',
      type: 'image',
      ext: 'png',
      width: 64,
      height: 64,
      isStream: false,
      source: 'dom',
      suggestedFilename: 'tiny.png'
    },
    {
      url: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3Ccircle%2F%3E%3C%2Fsvg%3E',
      type: 'image',
      ext: 'svg',
      width: 48,
      height: 48,
      isStream: false,
      source: 'dom',
      svgMarkup: '<svg><circle/></svg>',
      suggestedFilename: 'badge.svg'
    }
  ];

  const chromeApi = {
    tabs: {
      query: async () => [{ id: 15, url: 'https://example.com/gallery' }]
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
          convertPayloads.push(msg.payload);
          return { ok: true };
        }
        if (msg.type === MESSAGE_TYPES.EXPORT_BATCH_ZIP) {
          zipPayloads.push(msg.payload);
          return { ok: true, downloadId: 77, requestId: msg.payload.requestId };
        }
        return { ok: true };
      }
    },
    storage: {
      local: {
        get: async () => ({
          [STORAGE_KEYS.POPUP_UI_STATE]: {
            filter: 'images',
            sortBy: SORT_MODES.DEFAULT,
            viewMode: POPUP_VIEW_MODES.GRID,
            minImagePx: 300,
            imageExtFilter: '',
            imageScalePx: 1024
          }
        }),
        set: async (obj) => {
          savedStates.push(obj[STORAGE_KEYS.POPUP_UI_STATE]);
        }
      },
      sync: { get: async () => ({}) }
    }
  };

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });

  await controller.init();
  assert.equal(controller.els.imageFiltersBar.classList.contains('hidden'), false);
  assert.equal(controller.state.minImagePx, 300);
  assert.equal(controller.state.imageScalePx, 1024);

  // Quick min px 300 excludes 64px tiny.png and 48px badge.svg while rendering 1200px banner.webp
  assert.equal(controller.state.cardsByUrl.get('https://cdn.example.com/banner.webp').card.classList.contains('hidden'), false);
  assert.equal(controller.state.cardsByUrl.has('https://cdn.example.com/tiny.png'), false);

  // Reset min px to 0 reveals tiny.png and badge.svg cleanly
  controller.els.minImagePxSelect.value = '0';
  await controller.els.minImagePxSelect.dispatchEvent({ type: 'change' });
  assert.equal(controller.state.cardsByUrl.get('https://cdn.example.com/tiny.png').card.classList.contains('hidden'), false);

  controller.els.imageScaleSelect.value = '2048';
  await controller.els.imageScaleSelect.dispatchEvent({ type: 'change' });
  assert.equal(controller.state.imageScalePx, 2048);
  assert.equal(savedStates.at(-1).imageScalePx, 2048);

  const svgEntry = controller.state.cardsByUrl.get('data:image/svg+xml;charset=utf-8,%3Csvg%3E%3Ccircle%2F%3E%3C%2Fsvg%3E');
  await svgEntry.convertPngBtn.dispatchEvent({ type: 'click' });
  assert.equal(convertPayloads.length, 1);
  assert.equal(convertPayloads[0].rasterSizePx, 2048);

  // Lightbox opens when clicking image thumbnail and closes on Escape key
  const bannerEntry = controller.state.cardsByUrl.get('https://cdn.example.com/banner.webp');
  await bannerEntry.thumbEl.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.imageLightbox.classList.contains('hidden'), false);
  assert.equal(controller.els.lightboxImg.src, 'https://cdn.example.com/banner.webp');
  assert.ok(controller.els.lightboxMeta.textContent.includes('WEBP'));
  controller.handleGlobalKeyDown({ key: 'Escape' });
  assert.equal(controller.els.imageLightbox.classList.contains('hidden'), true);
  assert.equal(controller.els.lightboxImg.src, '');

  // Select visible images + choose PNG conversion + sequential ZIP naming -> Download ZIP bundles with EXPORT_BATCH_ZIP
  await controller.els.selectAllBtn.dispatchEvent({ type: 'click' });
  controller.els.imageConvertSelect.value = IMAGE_CONVERT_FORMATS.PNG;
  await controller.els.imageConvertSelect.dispatchEvent({ type: 'change' });
  controller.els.zipRenameSelect.value = 'sequential';
  await controller.els.zipRenameSelect.dispatchEvent({ type: 'change' });
  await controller.els.downloadZipBtn.dispatchEvent({ type: 'click' });
  assert.equal(zipPayloads.length, 1);
  assert.equal(zipPayloads[0].renameMode, 'sequential');
  assert.equal(zipPayloads[0].items.length, 3);
  assert.equal(zipPayloads[0].items[0].convertTo, 'png');
  assert.equal(zipPayloads[0].items[0].rasterSizePx, 2048);
  assert.equal(zipPayloads[0].items[1].convertTo, '');
  assert.ok(zipPayloads[0].items.every((zipItem) => zipItem.type === 'image'));
});

test('popup controller manages Tab Capture REC toggle/recovery and Lightbox Pro backdrop, copy, and download', async () => {
  const doc = createFakePopupDocument();
  const sentMessages = [];
  const copiedTexts = [];
  let releaseCapResolve;
  const svgCode = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>';
  const items = [
    {
      url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgCode)}`,
      type: 'image',
      ext: 'svg',
      width: 64,
      height: 64,
      svgMarkup: svgCode,
      source: 'dom',
      suggestedFilename: 'mark.svg'
    },
    {
      url: 'https://cdn.example.com/huge.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      streamKind: 'hls',
      source: 'network',
      suggestedFilename: 'movie.mp4'
    }
  ];

  const chromeApi = {
    tabs: {
      query: async () => [{ id: 22, url: 'https://example.com/stream', title: 'Concert Stream' }]
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.GET_ACTIVE_BUILDS) {
          return { ok: true, builds: [] };
        }
        if (msg.type === MESSAGE_TYPES.INSPECT_HLS) {
          return {
            ok: true,
            encrypted: false,
            isDynamic: false,
            variants: [
              { url: 'https://cdn.example.com/huge_4k.m3u8', height: 2160, estimatedBytes: 700 * 1024 * 1024 }
            ]
          };
        }
        if (msg.type === MESSAGE_TYPES.START_TAB_CAPTURE) {
          return new Promise((resolve) => {
            releaseCapResolve = resolve;
          });
        }
        if (msg.type === MESSAGE_TYPES.STOP_TAB_CAPTURE) {
          queueMicrotask(() => releaseCapResolve({ ok: true, downloadId: 88 }));
          return { ok: true };
        }
        return { ok: true };
      }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}) }
    }
  };

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {}, showSaveFilePicker: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    writeClipboardFn: async (text) => copiedTexts.push(text)
  });

  await controller.init();

  // Lightbox Pro: open SVG, toggle Light backdrop, copy SVG markup, trigger download
  const svgEntry = controller.state.cardsByUrl.get(items[0].url);
  await svgEntry.thumbEl.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.lightboxCopyBtn.textContent, 'popup_lightbox_copy_svg');
  await controller.els.lightboxBgLightBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.lightboxStage.classList.contains('is-bg-light'), true);
  assert.equal(controller.els.lightboxBgLightBtn.classList.contains('is-active'), true);
  await controller.els.lightboxCopyBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(copiedTexts, [svgCode]);
  // Feedback goes to the status line inside the lightbox panel (the global banner is under the backdrop).
  assert.equal(controller.els.lightboxStatus.textContent, 'popup_action_copied');
  assert.equal(controller.els.lightboxStatus.classList.contains('hidden'), false);
  assert.equal(controller.els.lightboxCopyBtn.textContent, 'popup_action_copied');
  await controller.els.lightboxDownloadBtn.dispatchEvent({ type: 'click' });
  assert.ok(sentMessages.some((m) => m.type === MESSAGE_TYPES.DOWNLOAD_MEDIA && m.payload.url === items[0].url));
  assert.equal(controller.els.lightboxStatus.textContent, 'popup_status_download_started');
  controller.closeLightbox();

  // Tab Capture start, live progress, and stop toggle
  const startPromise = controller.els.tabCaptureBtn.dispatchEvent({ type: 'click' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(controller.els.tabCaptureBtn.classList.contains('is-recording'), true);
  assert.equal(controller.els.tabCaptureLabel.textContent, 'popup_action_stop_capture');

  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_PROGRESS,
    requestId: controller.state.activeTabCapture.requestId,
    isTabCapture: true,
    done: 5,
    bytes: 204800
  });
  assert.ok(controller.els.statusBanner.textContent.startsWith('popup_status_tab_capture_active:0:05,'));

  await controller.els.tabCaptureBtn.dispatchEvent({ type: 'click' });
  await startPromise;
  assert.ok(sentMessages.some((m) => m.type === MESSAGE_TYPES.STOP_TAB_CAPTURE));
  assert.equal(controller.els.tabCaptureBtn.classList.contains('is-recording'), false);
  assert.equal(controller.els.tabCaptureLabel.textContent, 'popup_action_capture_tab');

  // Stream card >512 MB direct saver action dispatches OPEN_STREAM_SAVER
  await new Promise((resolve) => setTimeout(resolve, 25));
  const hugeEntry = controller.state.cardsByUrl.get(items[1].url);
  assert.equal(hugeEntry.saveLargeBtn.classList.contains('hidden'), false);
  await hugeEntry.saveLargeBtn.dispatchEvent({ type: 'click' });
  const saverMsg = sentMessages.find((m) => m.type === MESSAGE_TYPES.OPEN_STREAM_SAVER);
  assert.ok(saverMsg);
  assert.equal(saverMsg.payload.playlistUrl, 'https://cdn.example.com/huge_4k.m3u8');
  assert.equal(saverMsg.payload.isStream, true);
});

test('popup controller filters by orientation, recolors SVGs in Lightbox Pro, and exports _audio.opus', async () => {
  const doc = createFakePopupDocument();
  const svgCode = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#ff0000" d="M2 2h20v20H2z"/></svg>';
  const items = [
    {
      url: 'https://cdn.example.com/logo.svg',
      type: 'image',
      ext: 'svg',
      width: 64,
      height: 64,
      svgMarkup: svgCode,
      source: 'dom',
      suggestedFilename: 'logo.svg'
    },
    {
      url: 'https://cdn.example.com/banner.jpg',
      type: 'image',
      ext: 'jpg',
      width: 1600,
      height: 900,
      source: 'dom',
      suggestedFilename: 'banner.jpg'
    },
    {
      url: 'https://cdn.example.com/story.mp4',
      type: 'video',
      ext: 'mp4',
      isStream: false,
      isMse: false,
      source: 'network',
      suggestedFilename: 'story.mp4'
    }
  ];
  const copiedTexts = [];
  const sentMessages = [];
  const savedUiStates = [];

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 9, url: 'https://example.com/post', title: 'Post' }] },
      runtime: {
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items };
          }
          if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
            return { ok: true, downloadId: 501 };
          }
          return { ok: true };
        }
      },
      storage: {
        local: {
          get: async () => ({}),
          set: async (obj) => savedUiStates.push(obj)
        },
        sync: { get: async () => ({}) }
      }
    },
    loadSettingsFn: async () => ({ ...DEFAULT_SETTINGS, audioExportFormat: 'opus' }),
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    writeClipboardFn: async (text) => copiedTexts.push(text)
  });

  await controller.init();

  // Switch to images filter and apply landscape orientation filter
  await controller.els.filterBtns[2].dispatchEvent({ type: 'click' });
  controller.els.imageOrientationFilterSelect.value = 'landscape';
  await controller.els.imageOrientationFilterSelect.dispatchEvent({ type: 'change' });
  assert.equal(controller.state.cardsByUrl.get('https://cdn.example.com/banner.jpg').card.classList.contains('hidden'), false);
  assert.equal(controller.state.cardsByUrl.get('https://cdn.example.com/logo.svg').card.classList.contains('hidden'), true);
  assert.equal(controller.state.cardsByUrl.get('https://cdn.example.com/story.mp4').card.classList.contains('hidden'), true);
  assert.ok(savedUiStates.some((u) => u[STORAGE_KEYS.POPUP_UI_STATE] && u[STORAGE_KEYS.POPUP_UI_STATE].imageOrientation === 'landscape'));

  // Reset orientation filter to 'all' and open SVG lightbox palette
  controller.els.imageOrientationFilterSelect.value = 'all';
  await controller.els.imageOrientationFilterSelect.dispatchEvent({ type: 'change' });
  const svgEntry = controller.state.cardsByUrl.get('https://cdn.example.com/logo.svg');
  await svgEntry.thumbEl.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.lightboxPaletteBar.classList.contains('hidden'), false);
  assert.equal(controller.els.lightboxPaletteSwatches.children.length, 1);

  // Recolor via swatch input and verify SVG markup/URL updates across preview, clipboard, and download
  const colorInput = controller.els.lightboxPaletteSwatches.children[0].children[2];
  colorInput.value = '#00aa55';
  await colorInput.dispatchEvent({ type: 'change' });
  assert.ok(controller.els.lightboxImg.src.includes('%2300aa55'));
  await controller.els.lightboxCopyBtn.dispatchEvent({ type: 'click' });
  assert.ok(copiedTexts[0].includes('fill="#00aa55"'));

  // Convert SVG colors to currentColor
  await controller.els.lightboxCurrentColorBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.lightboxPaletteBar.classList.contains('hidden'), true);
  assert.ok(controller.state.lightboxSvgMarkup.includes('fill="currentColor"'));
  controller.closeLightbox();

  // Audio extraction with 'opus' setting triggers .opus filename on video card
  await controller.els.filterBtns[0].dispatchEvent({ type: 'click' });
  const videoEntry = controller.state.cardsByUrl.get('https://cdn.example.com/story.mp4');
  assert.ok(videoEntry.audioExtractBtn);
  await videoEntry.audioExtractBtn.dispatchEvent({ type: 'click' });
  const opusDl = sentMessages.find((m) => m.type === MESSAGE_TYPES.DOWNLOAD_MEDIA && m.payload.audioOnly);
  assert.ok(opusDl);
  assert.equal(opusDl.payload.filename, 'story_audio.opus');
});

test('popup controller single download forwards the item media type as mediaType', async () => {
  const doc = createFakePopupDocument();
  const items = [
    { url: 'https://cdn.example.com/track.webm', type: 'audio', ext: 'webm', source: 'network', suggestedFilename: 'track.webm' },
    { url: 'https://cdn.example.com/clip.mp4', type: 'video', ext: 'mp4', source: 'network', suggestedFilename: 'clip.mp4' },
    { url: 'https://cdn.example.com/photo.jpg', type: 'image', ext: 'jpg', width: 800, height: 600, source: 'dom', suggestedFilename: 'photo.jpg' },
    { url: 'https://cdn.example.com/blob.bin', ext: 'bin', source: 'network', suggestedFilename: 'blob.bin' }
  ];
  const downloadPayloads = [];

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 9, url: 'https://example.com/post', title: 'Post' }] },
      runtime: {
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items };
          }
          if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
            downloadPayloads.push(msg.payload);
            return { ok: true, downloadId: 601 };
          }
          return { ok: true };
        }
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}) }
      }
    },
    loadSettingsFn: async () => ({ ...DEFAULT_SETTINGS }),
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });

  await controller.init();
  for (const item of items) {
    const entry = controller.state.cardsByUrl.get(item.url);
    await controller.triggerDownload(entry, item.url);
  }

  const mediaTypeByUrl = new Map(downloadPayloads.map((p) => [p.url, p.mediaType]));
  assert.equal(mediaTypeByUrl.get('https://cdn.example.com/track.webm'), 'audio');
  assert.equal(mediaTypeByUrl.get('https://cdn.example.com/clip.mp4'), 'video');
  assert.equal(mediaTypeByUrl.get('https://cdn.example.com/photo.jpg'), 'image');
  assert.equal(mediaTypeByUrl.get('https://cdn.example.com/blob.bin'), '');
});

function createMseAnimatedHarness({ animatedResponses = [] } = {}) {
  const doc = createFakePopupDocument();
  const packNodes = new Map();
  for (const [tag, id, cls] of [
    ['select', 'packFitSelect', []],
    ['label', 'packUseCompanionLabel', ['hidden']],
    ['input', 'packUseCompanionCheckbox', []]
  ]) {
    packNodes.set(id, createFakeNode(tag, id, cls));
  }
  const baseGetElementById = doc.getElementById;
  doc.getElementById = (id) => packNodes.get(id) || baseGetElementById(id);

  const items = [
    {
      url: 'mse://mse_video',
      type: 'video',
      ext: 'mp4',
      isStream: false,
      isMse: true,
      mseId: 'mse_video',
      frameId: 4,
      mimeType: 'video/mp4',
      videoMime: 'video/mp4; codecs="avc1.42E01E"',
      source: 'mse',
      filename: 'capture.mp4',
      suggestedFilename: 'capture.mp4'
    },
    { url: 'https://cdn.example.com/clip.mp4', type: 'video', ext: 'mp4', source: 'network', suggestedFilename: 'clip.mp4' }
  ];
  const sent = [];
  const pendingAnimated = [];
  const responses = [...animatedResponses];
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 9, url: 'https://example.com/watch', title: 'Watch' }] },
      runtime: {
        sendMessage: async (msg) => {
          sent.push(msg);
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items };
          }
          if (msg.type === MESSAGE_TYPES.CHECK_COMPANION) {
            return { ok: true, available: true, ffmpegAvailable: true };
          }
          if (msg.type === MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA) {
            if (responses.length) {
              return responses.shift();
            }
            return new Promise((resolve) => pendingAnimated.push(resolve));
          }
          if (msg.type === MESSAGE_TYPES.ADD_TO_STICKER_PACK) {
            return { ok: true, added: true, items: [msg.item] };
          }
          return { ok: true };
        }
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}) }
      }
    },
    loadSettingsFn: async () => ({ ...DEFAULT_SETTINGS }),
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  return { controller, packNodes, sent, pendingAnimated };
}

test('popup GIF export on an MSE capture sends the MSE payload without the companion and cancels the build', async () => {
  const { controller, packNodes, sent, pendingAnimated } = createMseAnimatedHarness();
  await controller.init();
  // The drawer offers the companion and it is checked: a direct item would use it.
  assert.equal(packNodes.get('packUseCompanionLabel').classList.contains('hidden'), false);
  assert.equal(packNodes.get('packUseCompanionCheckbox').checked, true);

  const mseEntry = controller.state.cardsByUrl.get('mse://mse_video');
  assert.ok(mseEntry.gifExportBtn);
  await mseEntry.gifExportBtn.dispatchEvent({ type: 'click' });
  const exportMsg = sent.find((m) => m.type === MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA);
  assert.ok(exportMsg);
  assert.equal(exportMsg.payload.isMse, true);
  assert.equal(exportMsg.payload.mseId, 'mse_video');
  assert.equal(exportMsg.payload.frameId, 4);
  assert.equal(exportMsg.payload.videoMime, 'video/mp4; codecs="avc1.42E01E"');
  assert.equal(exportMsg.payload.mediaType, 'video');
  assert.equal(exportMsg.payload.tabId, 9);
  assert.equal(exportMsg.payload.useCompanion, false);
  assert.equal(exportMsg.payload.url, 'mse://mse_video');

  // Second click cancels the background build, never a companion download.
  await mseEntry.gifExportBtn.dispatchEvent({ type: 'click' });
  const cancelMsg = sent.find((m) => m.type === MESSAGE_TYPES.CANCEL_DOWNLOAD);
  assert.ok(cancelMsg);
  assert.equal(cancelMsg.requestId, exportMsg.payload.requestId);
  assert.equal(sent.some((m) => m.type === MESSAGE_TYPES.CANCEL_COMPANION_DOWNLOAD), false);
  pendingAnimated.shift()({ ok: false, error: 'DOWNLOAD_CANCELLED' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_cancelled');

  // Control: the same drawer state keeps the companion for a direct item.
  const directEntry = controller.state.cardsByUrl.get('https://cdn.example.com/clip.mp4');
  await directEntry.gifExportBtn.dispatchEvent({ type: 'click' });
  const directMsg = sent.filter((m) => m.type === MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA).at(-1);
  assert.equal(directMsg.payload.useCompanion, true);
  assert.equal('isMse' in directMsg.payload, false);
  await directEntry.gifExportBtn.dispatchEvent({ type: 'click' });
  assert.ok(sent.some((m) => m.type === MESSAGE_TYPES.CANCEL_COMPANION_DOWNLOAD && m.requestId === directMsg.payload.requestId));
  pendingAnimated.shift()({ ok: false, error: 'DOWNLOAD_CANCELLED' });
  await new Promise((resolve) => setImmediate(resolve));
});

test('popup GIF export on an MSE capture shows the localized MSE error reasons', async () => {
  const cases = [
    ['MSE_NOT_FOUND', 'popup_error_mse_failed'],
    ['MSE_TIMEOUT', 'popup_error_mse_failed'],
    ['MSE_BUFFER_LIMIT', 'popup_error_mse_buffer_limit'],
    ['DRM_PROTECTED', 'popup_error_encrypted_stream'],
    ['ANIMATED_SOURCE_UNAVAILABLE', 'popup_error_animated_source_unavailable'],
    [
      'STREAM_TOO_LARGE',
      `popup_error_stream_too_large:${Math.round(LIMITS.MAX_HLS_BUFFER_BYTES / UNIT_CONVERSIONS.BYTES_PER_MB)}`
    ]
  ];
  const { controller } = createMseAnimatedHarness({
    animatedResponses: cases.map(([error]) => ({ ok: false, error }))
  });
  await controller.init();
  const mseEntry = controller.state.cardsByUrl.get('mse://mse_video');
  for (const [error, expected] of cases) {
    await mseEntry.gifExportBtn.dispatchEvent({ type: 'click' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(controller.els.statusBanner.textContent, expected, `${error} maps to ${expected}`);
    assert.equal(controller.els.statusBanner.classList.contains('banner-error'), true);
    assert.equal(mseEntry.activeAnimatedRequestId, '');
  }
});

test('popup Add to pack on an MSE capture sends the MSE fields and the active tab id', async () => {
  const { controller, sent } = createMseAnimatedHarness();
  await controller.init();
  const mseEntry = controller.state.cardsByUrl.get('mse://mse_video');
  assert.ok(mseEntry.packAddBtn);
  await mseEntry.packAddBtn.dispatchEvent({ type: 'click' });
  await new Promise((resolve) => setImmediate(resolve));
  const addMsg = sent.find((m) => m.type === MESSAGE_TYPES.ADD_TO_STICKER_PACK);
  assert.ok(addMsg);
  assert.deepEqual(addMsg.item, {
    url: 'mse://mse_video',
    filename: 'capture.mp4',
    ext: 'mp4',
    mimeType: 'video/mp4',
    type: 'video',
    isStream: false,
    poster: '',
    referer: 'https://example.com/watch',
    pageTitle: 'Watch',
    isMse: true,
    mseId: 'mse_video',
    frameId: 4,
    videoMime: 'video/mp4; codecs="avc1.42E01E"',
    tabId: 9
  });
  assert.equal(controller.els.statusBanner.textContent, 'popup_pack_status_added');
});

test('popup controller handles subtitle downloads, companion actions, batchCancelBtn, sidePanel, options, and storage updates', async () => {
  const doc = createFakePopupDocument();
  const sentMessages = [];
  const storageListeners = [];
  let openedOptions = false;
  let openedSidePanelWindowId = null;

  const items = [
    {
      url: 'https://cdn.example.com/master_sub.m3u8',
      type: 'stream',
      ext: 'mp4',
      isStream: true,
      source: 'network',
      suggestedFilename: 'movie.mp4'
    }
  ];

  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {}, close: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 21, windowId: 77, url: 'https://example.com/watch', title: 'Watch' }] },
      runtime: {
        openOptionsPage: () => { openedOptions = true; },
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items };
          }
          if (msg.type === MESSAGE_TYPES.CHECK_COMPANION) {
            return { ok: true, available: true, ytDlpVersion: '2026.01.01', ffmpegAvailable: true };
          }
          if (msg.type === MESSAGE_TYPES.INSPECT_HLS) {
            return {
              ok: true,
              variants: [{ url: 'https://cdn.example.com/v1080.m3u8', resolution: '1920x1080', bandwidth: 2500000 }],
              audioTracks: [],
              subtitles: [{ url: 'https://cdn.example.com/subs/en.m3u8', language: 'en', name: 'English', isDefault: true }],
              isDynamic: false,
              encrypted: false
            };
          }
          return { ok: true, downloadId: 909 };
        }
      },
      sidePanel: {
        open: async ({ windowId }) => {
          openedSidePanelWindowId = windowId;
        }
      },
      storage: {
        onChanged: {
          addListener: (fn) => storageListeners.push(fn)
        },
        sync: { get: async () => ({}) }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });

  await controller.init();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const streamEntry = controller.state.cardsByUrl.get('https://cdn.example.com/master_sub.m3u8');
  assert.ok(streamEntry.subtitleBtn);
  await streamEntry.subtitleBtn.dispatchEvent({ type: 'click' });
  const subMsg = sentMessages.find((m) => m.type === MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE);
  assert.ok(subMsg);
  assert.equal(subMsg.payload.subtitleUrl, 'https://cdn.example.com/subs/en.m3u8');

  await controller.els.companionPageBtn.dispatchEvent({ type: 'click' });
  const compMsg = sentMessages.find((m) => m.type === MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION);
  assert.ok(compMsg);
  assert.equal(compMsg.payload.url, 'https://example.com/watch');

  controller.els.batchConfirmBar.classList.remove('hidden');
  await controller.els.batchCancelBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.batchConfirmBar.classList.contains('hidden'), true);

  await controller.els.optionsBtn.dispatchEvent({ type: 'click' });
  assert.equal(openedOptions, true);

  await controller.els.sidePanelBtn.dispatchEvent({ type: 'click' });
  assert.equal(openedSidePanelWindowId, 77);

  for (const listener of storageListeners) {
    listener({ [STORAGE_KEYS.USER_SETTINGS]: { newValue: { largeStreamWarningMb: 1 } } }, 'sync');
  }
  assert.equal(controller.state.settings.largeStreamWarningMb, 1);
});

test('popup history drawer loads recent downloads, retries via DOWNLOAD_MEDIA, and clears entries', async () => {
  const doc = createFakePopupDocument();
  const win = {
    location: { search: '' },
    addEventListener: () => {},
    close: () => {}
  };
  let historyEntries = [
    {
      id: 'h1',
      url: 'https://cdn.example.com/saved.mp4',
      playlistUrl: 'https://cdn.example.com/saved.mp4',
      audioUrl: '',
      referer: 'https://example.com/watch',
      filename: 'saved.mp4',
      isStream: false,
      isMse: false,
      audioOnly: false,
      qualityPreference: 'highest',
      ok: true,
      error: ''
    }
  ];
  const sentMessages = [];

  const controller = createPopupController({
    documentRef: doc,
    windowRef: win,
    chromeApi: {
      tabs: { query: async () => [{ id: 33, windowId: 1, url: 'https://example.com', title: 'Ex' }] },
      runtime: {
        sendMessage: async (msg) => {
          sentMessages.push(msg);
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items: [] };
          }
          if (msg.type === MESSAGE_TYPES.CHECK_COMPANION) {
            return { ok: true, available: false };
          }
          if (msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
            return { ok: true, history: historyEntries };
          }
          if (msg.type === MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY) {
            historyEntries = [];
            return { ok: true };
          }
          return { ok: true, downloadId: 500 };
        }
      },
      storage: { sync: { get: async () => ({}) } }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k) => k,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });

  await controller.init();
  assert.equal(controller.els.historyDrawer.classList.contains('hidden'), true);

  await controller.els.historyToggleBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.historyDrawer.classList.contains('hidden'), false);
  assert.equal(controller.els.historyList.children.length, 1);

  const retryBtn = controller.els.historyList.children[0].children[1];
  await retryBtn.dispatchEvent({ type: 'click' });
  const retryMsg = sentMessages.find((m) => m.type === MESSAGE_TYPES.DOWNLOAD_MEDIA);
  assert.ok(retryMsg);
  assert.equal(retryMsg.payload.url, 'https://cdn.example.com/saved.mp4');

  await controller.els.historyClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.historyClearBtn.textContent, 'popup_confirm_clear_action');
  assert.equal(controller.els.historyList.children.length, 1);

  await controller.els.historyClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.historyList.children.length, 0);
  assert.equal(controller.els.historyEmpty.classList.contains('hidden'), false);
});

test('popup controller Escape clears only the search, expires an armed clear, and cancels ZIP exports', async () => {
  const doc = createFakePopupDocument();
  const sent = [];
  let rejectZip;
  const items = [
    { url: 'https://cdn.example.com/a.png', type: 'image', ext: 'png', isStream: false, source: 'dom', suggestedFilename: 'a.png' },
    { url: 'https://cdn.example.com/b.png', type: 'image', ext: 'png', isStream: false, source: 'dom', suggestedFilename: 'b.png' }
  ];
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 61, url: 'https://example.com' }] },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: (msg) => {
          sent.push(msg);
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return Promise.resolve({ ok: true, items, hasBlobVideo: false });
          }
          if (msg.type === MESSAGE_TYPES.EXPORT_BATCH_ZIP) {
            return new Promise((_resolve, reject) => {
              rejectZip = reject;
            });
          }
          return Promise.resolve({ ok: true });
        }
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, sync: { get: async () => ({}) } }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();

  // Escape in the search box clears the search text but keeps the category filter.
  await doc.getElementById('filterImages').dispatchEvent({ type: 'click' });
  assert.equal(controller.state.filter, 'images');
  doc.activeElement = controller.els.searchInput;
  controller.els.searchInput.value = 'a';
  controller.state.searchQuery = 'a';
  controller.handleGlobalKeyDown({ key: 'Escape' });
  assert.equal(controller.els.searchInput.value, '');
  assert.equal(controller.state.searchQuery, '');
  assert.equal(controller.state.filter, 'images');

  // An armed clear confirmation expires after LIMITS.CLEAR_CONFIRM_TIMEOUT_MS.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await controller.els.clearBtn.dispatchEvent({ type: 'click' });
    assert.equal(controller.state.pendingClearConfirm, true);
    assert.equal(controller.els.clearBtn.classList.contains('is-active'), true);
    mock.timers.tick(LIMITS.CLEAR_CONFIRM_TIMEOUT_MS);
    assert.equal(controller.state.pendingClearConfirm, false);
    assert.equal(controller.els.clearBtn.classList.contains('is-active'), false);
    assert.equal(controller.els.statusBanner.classList.contains('hidden'), true);
  } finally {
    mock.timers.reset();
  }

  // ZIP export: cancel button appears, sends CANCEL_DOWNLOAD, and hides when the export ends.
  assert.equal(controller.els.cancelZipBtn.classList.contains('hidden'), true);
  await controller.els.selectAllBtn.dispatchEvent({ type: 'click' });
  const zipRun = controller.els.downloadZipBtn.dispatchEvent({ type: 'click' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const zipRequestId = controller.state.activeZipRequestId;
  assert.ok(zipRequestId);
  assert.equal(controller.els.cancelZipBtn.classList.contains('hidden'), false);

  // Progress ticks update the banner each time but reach the live region only at milestones.
  const startText = controller.els.statusAnnouncer.textContent;
  controller.handleRuntimeMessage({ type: MESSAGE_TYPES.DOWNLOAD_PROGRESS, requestId: zipRequestId, done: 1, total: 10 });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_zip_preparing:1,10');
  assert.equal(controller.els.statusAnnouncer.textContent, startText);
  controller.handleRuntimeMessage({ type: MESSAGE_TYPES.DOWNLOAD_PROGRESS, requestId: zipRequestId, done: 3, total: 10 });
  assert.equal(controller.els.statusAnnouncer.textContent, 'popup_status_zip_preparing:3,10');
  controller.handleRuntimeMessage({ type: MESSAGE_TYPES.DOWNLOAD_PROGRESS, requestId: zipRequestId, done: 4, total: 10 });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_zip_preparing:4,10');
  assert.equal(controller.els.statusAnnouncer.textContent, 'popup_status_zip_preparing:3,10');

  // Focus on the cancel button returns to the ZIP button (not the search box) once it hides.
  let zipBtnFocused = false;
  let searchFocused = false;
  controller.els.downloadZipBtn.focus = () => { zipBtnFocused = true; };
  controller.els.searchInput.focus = () => { searchFocused = true; };
  doc.activeElement = controller.els.cancelZipBtn;
  await controller.els.cancelZipBtn.dispatchEvent({ type: 'click' });
  const cancelMsg = sent.find((m) => m.type === MESSAGE_TYPES.CANCEL_DOWNLOAD);
  assert.ok(cancelMsg);
  assert.equal(cancelMsg.requestId, zipRequestId);
  rejectZip(new Error('DOWNLOAD_CANCELLED'));
  await zipRun;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.state.activeZipRequestId, '');
  assert.equal(controller.els.cancelZipBtn.classList.contains('hidden'), true);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_cancelled');
  assert.equal(zipBtnFocused, true);
  assert.equal(searchFocused, false);
});

test('popup history drawer shows an error banner when the history cannot be loaded', async () => {
  const doc = createFakePopupDocument();
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {}, location: { search: '' }, close: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 62, windowId: 1, url: 'https://example.com', title: 'Ex' }] },
      runtime: {
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items: [] };
          }
          if (msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
            throw new Error('boom');
          }
          return { ok: true, available: false };
        }
      },
      storage: { sync: { get: async () => ({}) } }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k) => k,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();
  await controller.els.historyToggleBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.statusBanner.textContent, 'popup_error_history_load');
  assert.equal(controller.els.statusBanner.classList.contains('banner-error'), true);
});

function createLightboxHarness({ item, writeClipboardFn } = {}) {
  const makeEl = () => {
    const classes = new Set();
    const listeners = new Map();
    return {
      textContent: '',
      src: '',
      alt: '',
      value: '',
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
          return on;
        },
        contains: (c) => classes.has(c)
      },
      setAttribute() {},
      addEventListener: (type, fn) => listeners.set(type, fn),
      click: () => listeners.get('click')(),
      focus() {},
      replaceChildren() {},
      appendChild() {}
    };
  };
  const els = {};
  for (const name of [
    'imageLightbox', 'lightboxImg', 'lightboxTitle', 'lightboxMeta', 'lightboxCopyBtn', 'lightboxResetColorsBtn',
    'lightboxCloseBtn', 'lightboxPaletteBar', 'lightboxPaletteSwatches', 'lightboxStatus'
  ]) {
    els[name] = makeEl();
  }
  const thumbImg = { src: item.url };
  const thumbEl = { tagName: 'BUTTON', querySelector: (sel) => (sel === 'img' ? thumbImg : null) };
  const entry = { item, thumbEl };
  const state = { lightboxEntry: null, lightboxBg: 'checker', lightboxSvgMarkup: '' };
  const banner = [];
  const controller = createLightboxController({
    doc: { createElement: makeEl, activeElement: null },
    els,
    state,
    translateFn: (k) => k,
    setStatusBanner: (text, isError) => banner.push({ text, isError }),
    writeClipboardFn
  });
  controller.bindLightboxEvents(() => {});
  return { controller, els, state, entry, thumbImg, banner };
}

test('lightbox SVG recolor updates the thumbnail image, keeps item.url, and reset restores the original', () => {
  const originalSvg = '<svg xmlns="http://www.w3.org/2000/svg"><path fill="#ff0000" d="M0 0h1v1z"/></svg>';
  const originalUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(originalSvg)}`;
  const item = { url: originalUrl, ext: 'svg', type: 'image', svgMarkup: originalSvg, svgSymbolId: 'sym1' };
  const { controller, els, state, entry, thumbImg } = createLightboxHarness({ item });

  controller.openLightbox(entry);
  assert.equal(els.lightboxResetColorsBtn.classList.contains('hidden'), true);

  const recolored = originalSvg.replace('#ff0000', '#00aa55');
  controller.applyRecoloredSvgToLightbox(recolored);

  const recoloredUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(recolored)}`;
  assert.equal(thumbImg.src, recoloredUrl);
  assert.equal(els.lightboxImg.src, recoloredUrl);
  assert.equal(entry.recoloredSvgUrl, recoloredUrl);
  assert.equal(item.url, originalUrl, 'item.url is never mutated by a recolor');
  assert.equal(item.svgMarkup, recolored);
  assert.equal(item.svgSymbolId, '');
  assert.equal(els.lightboxResetColorsBtn.classList.contains('hidden'), false);

  els.lightboxResetColorsBtn.click();

  assert.equal(thumbImg.src, originalUrl);
  assert.equal(els.lightboxImg.src, originalUrl);
  assert.equal(entry.recoloredSvgUrl, '');
  assert.equal(item.url, originalUrl);
  assert.equal(item.svgMarkup, originalSvg);
  assert.equal(item.svgSymbolId, 'sym1');
  assert.equal(state.lightboxSvgMarkup, originalSvg);
  assert.equal(els.lightboxResetColorsBtn.classList.contains('hidden'), true);
});

test('lightbox shows only the leaf file name and routes copy feedback to its own status line', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const copied = [];
    const item = {
      url: 'https://cdn.example.com/photo.png',
      ext: 'png',
      type: 'image',
      suggestedFilename: 'example.com/2026-12-06/photo.png'
    };
    const { controller, els, entry, banner } = createLightboxHarness({
      item,
      writeClipboardFn: async (text) => copied.push(text)
    });

    controller.openLightbox(entry);
    assert.equal(els.lightboxTitle.textContent, 'photo.png');
    assert.equal(els.lightboxImg.alt, 'photo.png');
    assert.equal(item.suggestedFilename, 'example.com/2026-12-06/photo.png');
    assert.equal(els.lightboxCopyBtn.textContent, 'popup_lightbox_copy_url');

    els.lightboxCopyBtn.click();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(copied, [item.url]);
    assert.equal(els.lightboxStatus.textContent, 'popup_action_copied');
    assert.equal(els.lightboxStatus.classList.contains('hidden'), false);
    assert.equal(els.lightboxCopyBtn.textContent, 'popup_action_copied');
    assert.deepEqual(banner, [], 'the hidden global banner is not used while the lightbox is open');

    mock.timers.tick(LIMITS.COPY_FEEDBACK_MS);
    assert.equal(els.lightboxCopyBtn.textContent, 'popup_lightbox_copy_url');

    controller.closeLightbox();
    assert.equal(els.lightboxStatus.textContent, '');
    assert.equal(els.lightboxStatus.classList.contains('hidden'), true);
  } finally {
    mock.timers.reset();
  }
});

test('every element id looked up by popup.js exists in popup.html', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
  const js = readFileSync(new URL('../src/popup/popup.js', import.meta.url), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const lookedUp = [...new Set([...js.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]))];
  // Ids created or looked up dynamically that are intentionally absent from the static markup.
  const optionalIds = new Set([]);
  assert.ok(lookedUp.length > 20, 'the scan must find the popup element lookups');
  const missing = lookedUp.filter((id) => !htmlIds.has(id) && !optionalIds.has(id));
  assert.deepEqual(missing, []);
  assert.ok(lookedUp.includes('lightboxStatus'));
});

test('popup controller hides save-large and refuses OPEN_STREAM_SAVER without showSaveFilePicker', async () => {
  const doc = createFakePopupDocument();
  const sentMessages = [];
  const items = [
    {
      url: 'https://cdn.example.com/huge.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      streamKind: 'hls',
      source: 'network',
      suggestedFilename: 'movie.mp4'
    }
  ];
  const chromeApi = {
    tabs: { query: async () => [{ id: 22, url: 'https://example.com/stream', title: 'Stream' }] },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items, hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.GET_ACTIVE_BUILDS) {
          return { ok: true, builds: [] };
        }
        if (msg.type === MESSAGE_TYPES.INSPECT_HLS) {
          return {
            ok: true,
            encrypted: false,
            isDynamic: false,
            variants: [
              { url: 'https://cdn.example.com/huge_4k.m3u8', height: 2160, estimatedBytes: 700 * 1024 * 1024 }
            ]
          };
        }
        return { ok: true };
      }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}) }
    }
  };
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    writeClipboardFn: async () => {}
  });
  await controller.init();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const entry = controller.state.cardsByUrl.get(items[0].url);
  assert.ok(entry.saveLargeBtn);
  assert.equal(entry.saveLargeBtn.classList.contains('hidden'), true);
  await entry.saveLargeBtn.dispatchEvent({ type: 'click' });
  assert.equal(sentMessages.some((m) => m.type === MESSAGE_TYPES.OPEN_STREAM_SAVER), false);
  const expectedLimitMb = String(Math.round(LIMITS.MAX_HLS_BUFFER_BYTES / UNIT_CONVERSIONS.BYTES_PER_MB));
  assert.equal(
    controller.els.statusBanner.textContent,
    `popup_error_stream_saver_unsupported:${expectedLimitMb}`
  );
  assert.equal(controller.els.statusBanner.classList.contains('banner-error'), true);
});

/**
 * Builds a fake chrome.permissions object that records calls and captures change listeners.
 * @param {object} [overrides]
 * @returns {object}
 */
function createFakePermissions(overrides = {}) {
  const calls = { contains: [], request: [] };
  const listeners = { onAdded: [], onRemoved: [] };
  return {
    calls,
    listeners,
    contains: async (arg) => {
      calls.contains.push(arg);
      return false;
    },
    request: async (arg) => {
      calls.request.push(arg);
      return true;
    },
    onAdded: { addListener: (fn) => listeners.onAdded.push(fn) },
    onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
    ...overrides
  };
}

/**
 * Creates a popup controller wired to a fake permissions API for host access banner tests.
 * @param {object|undefined} permissions
 * @returns {{ controller: object, sentMessages: object[], announcer: object }}
 */
function createHostAccessHarness(permissions) {
  const doc = createFakePopupDocument();
  const sentMessages = [];
  const chromeApi = {
    tabs: { query: async () => [{ id: 31, url: 'https://example.com/page', title: 'Page' }] },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
          return { ok: true, items: [], hasBlobVideo: false };
        }
        if (msg.type === MESSAGE_TYPES.GET_ACTIVE_BUILDS) {
          return { ok: true, builds: [] };
        }
        return { ok: true };
      }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}) }
    }
  };
  if (permissions) {
    chromeApi.permissions = permissions;
  }
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi,
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  return { controller, sentMessages, announcer: controller.els.statusAnnouncer };
}

const countMediaLoads = (sentMessages) => sentMessages
  .filter((m) => m.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB).length;
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

test('host access banner stays hidden when the permissions API is unavailable', async () => {
  const { controller } = createHostAccessHarness(undefined);
  await controller.init();
  await settle();
  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);
});

test('host access banner stays hidden and silent when access is already granted', async () => {
  const permissions = createFakePermissions({
    contains: async () => true
  });
  const { controller, announcer } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();
  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);
  assert.equal(permissions.calls.request.length, 0);
  assert.notEqual(announcer.textContent, 'popup_host_access_message');
});

test('host access banner requests permission synchronously on click and reloads media once granted', async () => {
  let hasAccess = false;
  const permissions = createFakePermissions({ contains: async () => hasAccess });
  permissions.request = async (arg) => {
    permissions.calls.request.push(arg);
    hasAccess = true;
    return true;
  };
  const { controller, sentMessages, announcer } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();

  const { hostAccessBanner, hostAccessGrantBtn, statusBanner, reloadTabBtn } = controller.els;
  assert.equal(hostAccessBanner.classList.contains('hidden'), false);
  assert.equal(announcer.textContent, 'popup_host_access_message');
  assert.equal(countMediaLoads(sentMessages), 1);

  const clickPromise = hostAccessGrantBtn.dispatchEvent({ type: 'click' });
  assert.equal(permissions.calls.request.length, 1);
  assert.deepEqual(permissions.calls.request[0], { origins: [...HOST_ACCESS_ORIGINS] });
  assert.deepEqual(permissions.calls.request[0], { origins: ['<all_urls>'] });
  assert.equal(hostAccessGrantBtn.disabled, true);
  await clickPromise;
  await settle();

  assert.equal(hostAccessBanner.classList.contains('hidden'), true);
  assert.equal(statusBanner.textContent, 'popup_status_host_access_granted');
  assert.equal(countMediaLoads(sentMessages), 2);
  assert.equal(hostAccessGrantBtn.disabled, false);
  assert.equal(reloadTabBtn.focusCount, 1);
});

test('host access banner reports a denied request and keeps the banner visible', async () => {
  const permissions = createFakePermissions({ request: async () => false });
  const { controller, sentMessages } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();

  await controller.els.hostAccessGrantBtn.dispatchEvent({ type: 'click' });
  await settle();

  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), false);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_host_access_denied');
  assert.equal(controller.els.statusBanner.classList.contains('banner-error'), true);
  assert.equal(controller.els.hostAccessGrantBtn.disabled, false);
  assert.equal(countMediaLoads(sentMessages), 1);
});

test('host access banner reports an error when the request rejects or throws synchronously', async () => {
  const rejecting = createFakePermissions({
    request: async () => {
      throw new Error('boom');
    }
  });
  const first = createHostAccessHarness(rejecting);
  await first.controller.init();
  await settle();
  await first.controller.els.hostAccessGrantBtn.dispatchEvent({ type: 'click' });
  await settle();
  assert.equal(first.controller.els.statusBanner.textContent, 'popup_status_host_access_error');
  assert.equal(first.controller.els.statusBanner.classList.contains('banner-error'), true);
  assert.equal(first.controller.els.hostAccessGrantBtn.disabled, false);

  const throwing = createFakePermissions({
    request: () => {
      throw new Error('sync boom');
    }
  });
  const second = createHostAccessHarness(throwing);
  await second.controller.init();
  await settle();
  await second.controller.els.hostAccessGrantBtn.dispatchEvent({ type: 'click' });
  await settle();
  assert.equal(second.controller.els.statusBanner.textContent, 'popup_status_host_access_error');
  assert.equal(second.controller.els.hostAccessGrantBtn.disabled, false);
});

test('host access banner stays hidden when the permission check rejects', async () => {
  const permissions = createFakePermissions({
    contains: async () => {
      throw new Error('unsupported');
    }
  });
  const { controller } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();
  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);
});

test('host access banner reacts to permissions.onAdded and reloads media exactly once', async () => {
  let hasAccess = false;
  const permissions = createFakePermissions({ contains: async () => hasAccess });
  const { controller, sentMessages } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();
  assert.equal(permissions.listeners.onAdded.length, 1);
  assert.equal(permissions.listeners.onRemoved.length, 1);
  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), false);
  assert.equal(countMediaLoads(sentMessages), 1);

  hasAccess = true;
  permissions.listeners.onAdded[0]();
  await settle();

  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);
  assert.equal(countMediaLoads(sentMessages), 2);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_host_access_granted');

  // A second notification without a state change must not reload again.
  permissions.listeners.onAdded[0]();
  await settle();
  assert.equal(countMediaLoads(sentMessages), 2);
});

test('host access grant racing with onAdded reloads media once and focuses reload once', async () => {
  let hasAccess = false;
  const permissions = createFakePermissions({ contains: async () => hasAccess });
  permissions.request = async (arg) => {
    permissions.calls.request.push(arg);
    hasAccess = true;
    permissions.listeners.onAdded[0]();
    return true;
  };
  const { controller, sentMessages } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();

  await controller.els.hostAccessGrantBtn.dispatchEvent({ type: 'click' });
  await settle();

  assert.equal(countMediaLoads(sentMessages), 2);
  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_host_access_granted');
  assert.equal(controller.els.reloadTabBtn.focusCount, 1);
});

test('host access banner reappears and announces when permissions.onRemoved fires', async () => {
  let hasAccess = true;
  const permissions = createFakePermissions({ contains: async () => hasAccess });
  const { controller } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();
  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);

  hasAccess = false;
  permissions.listeners.onRemoved[0]();
  await settle();

  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), false);
  assert.equal(controller.els.statusAnnouncer.textContent, 'popup_host_access_message');
});

test('host access granted through onAdded alone does not move focus', async () => {
  let hasAccess = false;
  const permissions = createFakePermissions({ contains: async () => hasAccess });
  const { controller, sentMessages } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();
  assert.equal(countMediaLoads(sentMessages), 1);

  hasAccess = true;
  permissions.listeners.onAdded[0]();
  await settle();

  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);
  assert.equal(countMediaLoads(sentMessages), 2);
  assert.equal(controller.els.reloadTabBtn.focusCount, 0);
});

test('host access ignores a stale check that resolves after a newer one', async () => {
  const permissions = createFakePermissions({ contains: async () => false });
  const { controller } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();
  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), false);

  let releaseFirst;
  const firstResult = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let callCount = 0;
  permissions.contains = () => {
    callCount += 1;
    return callCount === 1 ? firstResult : Promise.resolve(true);
  };

  const first = controller.refreshHostAccess();
  const second = controller.refreshHostAccess();
  assert.equal(await second, true);
  releaseFirst(false);
  await first;
  await settle();

  assert.equal(controller.els.hostAccessBanner.classList.contains('hidden'), true);
});

test('host access denial returns keyboard focus to the enabled grant button', async () => {
  const permissions = createFakePermissions({ request: async () => false });
  const { controller } = createHostAccessHarness(permissions);
  await controller.init();
  await settle();

  await controller.els.hostAccessGrantBtn.dispatchEvent({ type: 'click' });
  await settle();

  assert.equal(controller.els.hostAccessGrantBtn.focusCount, 1);
  assert.equal(controller.els.hostAccessGrantBtn.disabled, false);
});

/**
 * Builds a focus-aware fake DOM for the lightbox: focus() updates doc.activeElement, nodes
 * know their parent, and the document records its keydown listeners.
 */
function createFocusAwareLightboxDom() {
  const docListeners = [];
  const doc = {
    activeElement: null,
    addEventListener: (type, fn, capture) => docListeners.push({ type, fn, capture }),
    removeEventListener: (type, fn) => {
      const idx = docListeners.findIndex((l) => l.type === type && l.fn === fn);
      if (idx >= 0) {
        docListeners.splice(idx, 1);
      }
    },
    createElement: (tag) => makeNode(tag)
  };
  function makeNode(tag, hidden = false) {
    const classes = new Set(hidden ? ['hidden'] : []);
    const listeners = new Map();
    const attrs = new Map();
    let disabledState = false;
    const node = {
      tagName: tag.toUpperCase(),
      children: [],
      parentNode: null,
      // Like a real browser, disabling the focused element blurs it (nothing focused = null).
      get disabled() {
        return disabledState;
      },
      set disabled(value) {
        disabledState = Boolean(value);
        if (disabledState && doc.activeElement === node) {
          doc.activeElement = null;
        }
      },
      textContent: '',
      value: '',
      src: '',
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
          return on;
        },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (type, fn) => listeners.set(type, fn),
      fire: (type, ev = {}) => listeners.get(type)({ type, ...ev }),
      focus: () => {
        doc.activeElement = node;
      },
      appendChild: (child) => {
        child.parentNode = node;
        node.children.push(child);
        return child;
      },
      replaceChildren: () => {
        node.children.forEach((c) => {
          c.parentNode = null;
        });
        node.children.length = 0;
      },
      contains: (other) => {
        for (let cur = other; cur; cur = cur.parentNode) {
          if (cur === node) {
            return true;
          }
        }
        return false;
      },
      closest: () => {
        for (let cur = node; cur; cur = cur.parentNode) {
          if (cur.classList && cur.classList.contains('hidden')) {
            return cur;
          }
        }
        return null;
      },
      querySelectorAll: () => {
        const found = [];
        const walk = (n) => {
          for (const child of n.children) {
            if ((child.tagName === 'BUTTON' || child.tagName === 'INPUT') && !child.disabled
              && !child.classList.contains('hidden')) {
              found.push(child);
            }
            walk(child);
          }
        };
        walk(node);
        return found;
      }
    };
    return node;
  }
  const els = {
    imageLightbox: makeNode('div', true),
    lightboxImg: makeNode('img'),
    lightboxTitle: makeNode('span'),
    lightboxMeta: makeNode('span'),
    lightboxCloseBtn: makeNode('button'),
    lightboxCopyBtn: makeNode('button'),
    lightboxPaletteBar: makeNode('div', true),
    lightboxPaletteSwatches: makeNode('div'),
    lightboxCurrentColorBtn: makeNode('button'),
    lightboxResetColorsBtn: makeNode('button', true),
    lightboxStatus: makeNode('div', true)
  };
  const outsideBtn = makeNode('button');
  for (const name of [
    'lightboxCloseBtn', 'lightboxCopyBtn', 'lightboxPaletteBar', 'lightboxCurrentColorBtn', 'lightboxResetColorsBtn'
  ]) {
    els.imageLightbox.appendChild(els[name]);
  }
  els.lightboxPaletteBar.appendChild(els.lightboxPaletteSwatches);
  return { doc, els, docListeners, outsideBtn };
}

function openFocusAwareLightbox() {
  const dom = createFocusAwareLightboxDom();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg">'
    + '<path fill="#ff0000" d="M0 0h1v1z"/><path fill="#00ff00" d="M0 0h1v1z"/><path fill="#0000ff" d="M0 0h1v1z"/></svg>';
  const item = { url: 'https://cdn.example.com/a.svg', ext: 'svg', type: 'image', svgMarkup: svg };
  const state = { lightboxEntry: null, lightboxBg: 'checker', lightboxSvgMarkup: '' };
  const controller = createLightboxController({
    doc: dom.doc,
    els: dom.els,
    state,
    translateFn: (k) => k,
    setStatusBanner: () => {}
  });
  controller.bindLightboxEvents(() => {});
  controller.openLightbox({ item, thumbEl: null });
  return { ...dom, controller, state, svg };
}

test('lightbox keeps focus on the same swatch index after a recolor re-renders the palette', () => {
  const { doc, els, controller } = openFocusAwareLightbox();
  const before = els.lightboxPaletteSwatches.children;
  assert.equal(before.length, 3);
  const oldInput = before[1].children.find((c) => c.tagName === 'INPUT');
  oldInput.focus();
  oldInput.value = '#123456';
  oldInput.fire('change');

  const after = els.lightboxPaletteSwatches.children;
  const newInput = after[1].children.find((c) => c.tagName === 'INPUT');
  assert.notEqual(newInput, oldInput, 'the swatch was re-rendered');
  assert.equal(doc.activeElement, newInput);
  assert.ok(controller);
});

test('lightbox focuses the nearest swatch when the focused swatch no longer exists', () => {
  const { doc, els } = openFocusAwareLightbox();
  const inputs = () => els.lightboxPaletteSwatches.children.map((c) => c.children.find((n) => n.tagName === 'INPUT'));
  const last = inputs()[2];
  last.focus();
  // Recolor the last swatch to an existing colour: the palette shrinks to two entries.
  last.value = '#ff0000';
  last.fire('change');
  const now = inputs();
  assert.equal(now.length, 2);
  assert.equal(doc.activeElement, now[1]);
});

test('lightbox moves focus inside the dialog when the focused Reset button hides itself', () => {
  const { doc, els } = openFocusAwareLightbox();
  const input = els.lightboxPaletteSwatches.children[0].children.find((n) => n.tagName === 'INPUT');
  input.value = '#123456';
  input.fire('change');
  assert.equal(els.lightboxResetColorsBtn.classList.contains('hidden'), false);
  els.lightboxResetColorsBtn.focus();
  els.lightboxResetColorsBtn.fire('click');
  assert.equal(els.lightboxResetColorsBtn.classList.contains('hidden'), true);
  assert.notEqual(doc.activeElement, els.lightboxResetColorsBtn);
  assert.equal(els.imageLightbox.contains(doc.activeElement), true);
});

test('lightbox document-level trap pulls Tab back inside and is removed on close', () => {
  const { doc, els, docListeners, outsideBtn, controller } = openFocusAwareLightbox();
  assert.equal(docListeners.filter((l) => l.type === 'keydown').length, 1);
  const trap = docListeners.find((l) => l.type === 'keydown').fn;

  doc.activeElement = outsideBtn;
  let prevented = 0;
  trap({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
  assert.equal(doc.activeElement, els.lightboxCloseBtn, 'forward Tab lands on the first focusable');

  doc.activeElement = outsideBtn;
  trap({ key: 'Tab', shiftKey: true, preventDefault: () => {} });
  const focusables = els.imageLightbox.querySelectorAll();
  assert.equal(doc.activeElement, focusables[focusables.length - 1], 'Shift+Tab lands on the last focusable');

  doc.activeElement = els.lightboxCopyBtn;
  prevented = 0;
  trap({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 0, 'focus already inside the dialog is left alone');

  controller.closeLightbox();
  assert.equal(docListeners.filter((l) => l.type === 'keydown').length, 0);
});

test('history drawer restores focus to the same entry retry button after a re-render', () => {
  const { doc, els } = createFocusAwareLightboxDom();
  els.historyList = doc.createElement('ul');
  els.historyEmpty = doc.createElement('p');
  els.historyToggleBtn = doc.createElement('button');
  const controller = createHistoryController({
    doc,
    els,
    sendMessage: async () => ({ ok: true }),
    translateFn: (k) => k,
    setStatusBanner: () => {}
  });
  const entries = [
    { id: 'h1', url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', ok: true },
    { id: 'h2', url: 'https://cdn.example.com/b.mp4', filename: 'b.mp4', ok: true }
  ];
  const retryOf = (idx) => els.historyList.children[idx].children.find((c) => c.tagName === 'BUTTON');

  controller.renderHistoryEntries(entries);
  const oldRetry = retryOf(1);
  oldRetry.focus();
  controller.renderHistoryEntries(entries.map((e) => ({ ...e })));
  assert.notEqual(retryOf(1), oldRetry);
  assert.equal(doc.activeElement, retryOf(1));

  // The focused entry disappears: focus falls back to a stable drawer control.
  controller.renderHistoryEntries([entries[0]]);
  assert.equal(doc.activeElement, els.historyToggleBtn);

  // Focus held outside the list is left alone.
  const outside = doc.createElement('input');
  outside.focus();
  controller.renderHistoryEntries(entries);
  assert.equal(doc.activeElement, outside);
});

/**
 * Builds a history controller on the focus-aware fake DOM whose sendMessage can be held open.
 * @param {Array<object>} entries
 * @returns {object}
 */
function createHistoryRetryHarness(entries) {
  const { doc, els } = createFocusAwareLightboxDom();
  els.historyList = doc.createElement('ul');
  els.historyEmpty = doc.createElement('p');
  els.historyToggleBtn = doc.createElement('button');
  els.historyDrawer = doc.createElement('div');
  const sent = [];
  const gate = { release: null };
  const controller = createHistoryController({
    doc,
    els,
    sendMessage: async (msg) => {
      sent.push(msg);
      if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA && gate.release === null && gate.hold) {
        await new Promise((resolve) => {
          gate.release = resolve;
        });
      }
      if (msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
        return { ok: true, history: entries.map((e) => ({ ...e })) };
      }
      return { ok: true };
    },
    translateFn: (k) => k,
    setStatusBanner: () => {}
  });
  const retryOf = (idx) => els.historyList.children[idx].children.find((c) => c.tagName === 'BUTTON');
  return { doc, els, controller, sent, gate, retryOf };
}

const HISTORY_RETRY_ENTRIES = [
  { id: 'h1', url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', ok: true },
  { id: 'h2', url: 'https://cdn.example.com/b.mp4', filename: 'b.mp4', ok: true }
];

test('history retry keeps keyboard focus on the same entry retry button', async () => {
  const { doc, controller, retryOf } = createHistoryRetryHarness(HISTORY_RETRY_ENTRIES);
  controller.renderHistoryEntries(HISTORY_RETRY_ENTRIES);
  const oldRetry = retryOf(1);
  oldRetry.focus();
  await oldRetry.fire('click');
  assert.notEqual(retryOf(1), oldRetry);
  assert.equal(doc.activeElement, retryOf(1));
});

test('history retry ignores a second click while the first is in flight, even after a re-render', async () => {
  const harness = createHistoryRetryHarness(HISTORY_RETRY_ENTRIES);
  const { controller, sent, gate, retryOf } = harness;
  gate.hold = true;
  controller.renderHistoryEntries(HISTORY_RETRY_ENTRIES);
  const firstBtn = retryOf(0);
  const first = firstBtn.fire('click');
  await firstBtn.fire('click');
  controller.renderHistoryEntries(HISTORY_RETRY_ENTRIES.map((e) => ({ ...e })));
  await retryOf(0).fire('click');
  gate.release();
  await first;
  assert.equal(sent.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_MEDIA).length, 1);
});

test('history retry marks the re-rendered button aria-disabled only while in flight', async () => {
  const harness = createHistoryRetryHarness(HISTORY_RETRY_ENTRIES);
  const { controller, gate, retryOf } = harness;
  gate.hold = true;
  controller.renderHistoryEntries(HISTORY_RETRY_ENTRIES);
  const first = retryOf(0).fire('click');
  assert.equal(retryOf(0).getAttribute('aria-disabled'), 'true');
  assert.equal(retryOf(0).disabled, false);
  controller.renderHistoryEntries(HISTORY_RETRY_ENTRIES.map((e) => ({ ...e })));
  assert.equal(retryOf(0).getAttribute('aria-disabled'), 'true');
  assert.equal(retryOf(1).getAttribute('aria-disabled'), null);
  gate.release();
  await first;
  assert.equal(retryOf(0).getAttribute('aria-disabled'), null);
});

test('history retry moves focus to the same-url entry when the retry is recorded under a new id', async () => {
  const entries = HISTORY_RETRY_ENTRIES.map((e) => ({ ...e }));
  const { doc, controller, retryOf } = createHistoryRetryHarness(entries);
  controller.renderHistoryEntries(entries);
  const oldRetry = retryOf(1);
  oldRetry.focus();
  // The refreshed history replaces h2 with a new entry id for the same url.
  entries[1] = { id: 'h3', url: HISTORY_RETRY_ENTRIES[1].url, filename: 'b.mp4', ok: true };
  await oldRetry.fire('click');
  assert.equal(doc.activeElement, retryOf(1));
  assert.notEqual(doc.activeElement, oldRetry);
});

test('history retry falls back to the toggle button when neither the entry nor its url remains', async () => {
  const entries = HISTORY_RETRY_ENTRIES.map((e) => ({ ...e }));
  const { doc, els, controller, retryOf } = createHistoryRetryHarness(entries);
  controller.renderHistoryEntries(entries);
  const oldRetry = retryOf(1);
  oldRetry.focus();
  entries.splice(1, 1);
  await oldRetry.fire('click');
  assert.equal(doc.activeElement, els.historyToggleBtn);
});

async function createBatchFocusHarness() {
  const doc = createFakePopupDocument();
  doc.activeElement = null;
  const urls = Array.from({ length: LIMITS.BATCH_CONFIRM_THRESHOLD }, (_, idx) => `https://cdn.example.com/f_${idx}.jpg`);
  const items = urls.map((url, idx) => ({
    url, type: 'image', isStream: false, source: 'dom', suggestedFilename: `f_${idx}.jpg`
  }));
  let releaseDownload = null;
  let controller;
  const sent = [];
  const queue = createFakeBatchQueue({
    download: async () => {
      await new Promise((resolve) => {
        releaseDownload = resolve;
      });
      return { ok: true, downloadId: 1 };
    },
    onProgress: (msg) => controller.handleRuntimeMessage(msg),
    stopRequested: () => controller.state.batchAbortRequested
  });
  controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: {
        query: async () => [{ id: 12, url: 'https://example.com/gallery' }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items, hasBlobVideo: false };
          }
          sent.push(msg);
          return queue.handle(msg) || { ok: true };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    batchDelayMs: 0
  });
  await controller.init();
  for (const name of [
    'downloadAllBtn', 'downloadSelectedBtn', 'batchConfirmBtn', 'batchCancelBtn', 'stopBatchBtn', 'searchInput'
  ]) {
    const el = controller.els[name];
    el.focus = () => {
      doc.activeElement = el;
    };
  }
  return { doc, controller, queue, sent, release: () => releaseDownload && releaseDownload() };
}

test('batch confirmation: opening focuses Confirm, Cancel and Escape return focus to the opener', async () => {
  const { doc, controller } = await createBatchFocusHarness();
  const { els } = controller;

  els.downloadAllBtn.focus();
  await els.downloadAllBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.batchConfirmBar.classList.contains('hidden'), false);
  assert.equal(doc.activeElement, els.batchConfirmBtn);

  await els.batchCancelBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.batchConfirmBar.classList.contains('hidden'), true);
  assert.equal(els.downloadAllBtn.classList.contains('hidden'), false);
  assert.equal(doc.activeElement, els.downloadAllBtn);

  els.downloadAllBtn.focus();
  await els.downloadAllBtn.dispatchEvent({ type: 'click' });
  assert.equal(doc.activeElement, els.batchConfirmBtn);
  controller.handleGlobalKeyDown({ key: 'Escape' });
  assert.equal(els.batchConfirmBar.classList.contains('hidden'), true);
  assert.equal(doc.activeElement, els.downloadAllBtn);
});

test('batch confirmation: Download selection opens the prompt on Confirm and Cancel returns to the opener or search', async () => {
  const { doc, controller } = await createBatchFocusHarness();
  const { els } = controller;
  controller.state.items.forEach((item) => controller.state.selectedUrls.add(item.url));
  controller.state.items.forEach((item) => {
    const entry = controller.state.cardsByUrl.get(item.url);
    if (entry && entry.selectCheckbox) {
      entry.selectCheckbox.checked = true;
    }
  });
  const visible = controller.state.items;
  assert.ok(visible.length >= LIMITS.BATCH_CONFIRM_THRESHOLD);

  els.downloadSelectedBtn.focus();
  await els.downloadSelectedBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.batchConfirmBar.classList.contains('hidden'), false);
  assert.equal(doc.activeElement, els.batchConfirmBtn);

  await els.batchCancelBtn.dispatchEvent({ type: 'click' });
  // The selection bar is visible again, so the opener gets the focus back.
  assert.equal(els.selectionBar.classList.contains('hidden'), false);
  assert.equal(doc.activeElement, els.downloadSelectedBtn);
});

test('batch confirmation: after Confirm the Stop button receives focus', async () => {
  const { doc, controller, queue, release } = await createBatchFocusHarness();
  const { els } = controller;

  els.downloadAllBtn.focus();
  await els.downloadAllBtn.dispatchEvent({ type: 'click' });
  assert.equal(doc.activeElement, els.batchConfirmBtn);
  const running = els.batchConfirmBtn.dispatchEvent({ type: 'click' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(els.stopBatchBtn.classList.contains('hidden'), false);
  assert.equal(doc.activeElement, els.stopBatchBtn);
  controller.state.batchAbortRequested = true;
  release();
  await running;
  await queue.settled();
});

test('batch confirmation container is a labelled group and Confirm is described by the prompt text', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
  const bar = html.match(/<div id="batchConfirmBar"[^>]*>/)[0];
  assert.match(bar, /role="group"/);
  assert.match(bar, /data-i18n-aria="popup_batch_confirm_label"/);
  assert.match(html.match(/<button id="batchConfirmBtn"[^>]*>/)[0], /aria-describedby="batchConfirmText"/);
});

async function createLiveEndHarness(downloadResponse) {
  const doc = createFakePopupDocument();
  const items = [{
    url: 'https://cdn.example.com/live/master.m3u8',
    type: 'stream',
    isStream: true,
    source: 'network',
    suggestedFilename: 'live.mp4'
  }];
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: {
        query: async () => [{ id: 21, url: 'https://example.com/live' }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items, hasBlobVideo: false };
          }
          if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
            return downloadResponse;
          }
          return { ok: true };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    batchDelayMs: 0
  });
  await controller.init();
  return { controller, entry: controller.state.cardsByUrl.get(items[0].url) };
}

test('a live recording stopped by the size cap shows a warning with the formatted limit (response path)', async () => {
  const { controller, entry } = await createLiveEndHarness({
    ok: true, downloadId: 3, liveEndReason: LIVE_RECORD_END_REASONS.SIZE_CAP
  });
  await controller.triggerDownload(entry, entry.item.url);
  const limit = formatBytes(LIMITS.MAX_HLS_BUFFER_BYTES, (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k));
  const expected = `popup_status_live_truncated_size:${limit}`;
  assert.equal(controller.els.statusBanner.textContent, expected);
  assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), true);
  assert.equal(controller.els.statusBanner.classList.contains('banner-error'), false);
  assert.equal(controller.els.statusAnnouncer.textContent, expected, 'announced through the live region');
});

test('a live recording stopped by a larger cap shows the real cap, and falls back to the default for an invalid one', async () => {
  const fakeT = (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k);
  const realCap = LIMITS.MAX_HLS_BUFFER_BYTES * 4;
  const { controller, entry } = await createLiveEndHarness({
    ok: true, downloadId: 3, liveEndReason: LIVE_RECORD_END_REASONS.SIZE_CAP, liveCapBytes: realCap
  });
  await controller.triggerDownload(entry, entry.item.url);
  assert.equal(controller.els.statusBanner.textContent, `popup_status_live_truncated_size:${formatBytes(realCap, fakeT)}`);
  assert.notEqual(realCap, LIMITS.MAX_HLS_BUFFER_BYTES);

  for (const bad of [0, -1, 1.5, NaN, Infinity, '2048', null]) {
    const fallback = await createLiveEndHarness({
      ok: true, downloadId: 3, liveEndReason: LIVE_RECORD_END_REASONS.SIZE_CAP, liveCapBytes: bad
    });
    await fallback.controller.triggerDownload(fallback.entry, fallback.entry.item.url);
    assert.equal(
      fallback.controller.els.statusBanner.textContent,
      `popup_status_live_truncated_size:${formatBytes(LIMITS.MAX_HLS_BUFFER_BYTES, fakeT)}`,
      String(bad)
    );
  }
});

test('DOWNLOAD_FINISHED carrying liveCapBytes shows the real cap in the size-cap warning', async () => {
  const fakeT = (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k);
  const { controller, entry } = await createLiveEndHarness({ ok: true });
  const realCap = LIMITS.MAX_HLS_BUFFER_BYTES * 2;
  entry.activeRequestId = 'req-cap';
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED,
    requestId: 'req-cap',
    url: entry.item.url,
    ok: true,
    liveEndReason: LIVE_RECORD_END_REASONS.SIZE_CAP,
    liveCapBytes: realCap
  });
  assert.equal(controller.els.statusBanner.textContent, `popup_status_live_truncated_size:${formatBytes(realCap, fakeT)}`);
});

test('a live recording that lost its playlist shows the unreachable warning (response path)', async () => {
  const { controller, entry } = await createLiveEndHarness({
    ok: true, downloadId: 3, liveEndReason: LIVE_RECORD_END_REASONS.FAILED_POLLS
  });
  await controller.triggerDownload(entry, entry.item.url);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_live_stopped_unreachable');
  assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), true);
  assert.equal(controller.els.statusAnnouncer.textContent, 'popup_status_live_stopped_unreachable');
});

test('a live DASH recording stopped on a new period shows the multi-period warning (response path)', async () => {
  const { controller, entry } = await createLiveEndHarness({
    ok: true, downloadId: 3, liveEndReason: LIVE_RECORD_END_REASONS.MULTI_PERIOD
  });
  await controller.triggerDownload(entry, entry.item.url);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_live_stopped_multi_period');
  assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), true);
});

test('absent or unknown liveEndReason keeps the plain success message and tone', async () => {
  for (const response of [
    { ok: true, downloadId: 3 },
    { ok: true, downloadId: 3, liveEndReason: 'something_else' }
  ]) {
    const { controller, entry } = await createLiveEndHarness(response);
    await controller.triggerDownload(entry, entry.item.url);
    assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_started');
    assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), false);
  }
});

test('DOWNLOAD_FINISHED carrying liveEndReason shows the same warnings, and none keeps the plain message', async () => {
  const { controller, entry } = await createLiveEndHarness({ ok: true });
  const finish = (extra) => {
    entry.activeRequestId = 'req-live-end';
    controller.handleRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_FINISHED,
      requestId: 'req-live-end',
      url: entry.item.url,
      ok: true,
      ...extra
    });
  };
  finish({ liveEndReason: LIVE_RECORD_END_REASONS.FAILED_POLLS });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_live_stopped_unreachable');
  assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), true);

  finish({ liveEndReason: LIVE_RECORD_END_REASONS.SIZE_CAP });
  assert.match(controller.els.statusBanner.textContent, /^popup_status_live_truncated_size:/);

  finish({});
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_started');
  assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), false);
});

async function createSimpleHarness({ items, chromeExtra = {}, onSend = null, deps = {} }) {
  const doc = createFakePopupDocument();
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: {
        query: async () => [{ id: 21, url: 'https://example.com/page' }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items, hasBlobVideo: false };
          }
          if (onSend) {
            const custom = onSend(msg, controller);
            if (custom !== undefined) {
              return custom;
            }
          }
          return { ok: true };
        }
      },
      ...chromeExtra
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {},
    batchDelayMs: 0,
    ...deps
  });
  await controller.init();
  return controller;
}

const makeStreamItem = (overrides = {}) => ({
  url: 'https://cdn.example.com/vod/master.mpd',
  type: 'stream',
  isStream: true,
  source: 'network',
  suggestedFilename: 'vod.mp4',
  ...overrides
});

test('a stream cut at the segment cap shows the truncation warning with the cap, ahead of other notes', async () => {
  const { controller, entry } = await createLiveEndHarness({
    ok: true, downloadId: 3, segmentsTruncated: true, liveEndReason: LIVE_RECORD_END_REASONS.SIZE_CAP, liveSkippedSegments: 2
  });
  await controller.triggerDownload(entry, entry.item.url);
  assert.equal(controller.els.statusBanner.textContent, `popup_status_stream_truncated:${LIMITS.MAX_DASH_TIMELINE_SEGMENTS}`);
  assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), true);
});

test('skipped live segments show their count as a warning, after the end reason in severity', async () => {
  const skipped = await createLiveEndHarness({ ok: true, downloadId: 3, liveSkippedSegments: 4 });
  await skipped.controller.triggerDownload(skipped.entry, skipped.entry.item.url);
  assert.equal(skipped.controller.els.statusBanner.textContent, 'popup_status_live_segments_skipped:4');
  assert.equal(skipped.controller.els.statusBanner.classList.contains('banner-warning'), true);

  const both = await createLiveEndHarness({
    ok: true, downloadId: 3, liveEndReason: LIVE_RECORD_END_REASONS.FAILED_POLLS, liveSkippedSegments: 4
  });
  await both.controller.triggerDownload(both.entry, both.entry.item.url);
  assert.equal(both.controller.els.statusBanner.textContent, 'popup_status_live_stopped_unreachable');

  for (const bad of [0, -1, 1.5, '3', null]) {
    const plain = await createLiveEndHarness({ ok: true, downloadId: 3, liveSkippedSegments: bad });
    await plain.controller.triggerDownload(plain.entry, plain.entry.item.url);
    assert.equal(plain.controller.els.statusBanner.textContent, 'popup_status_download_started', String(bad));
  }
});

test('DOWNLOAD_FINISHED carrying the new notes shows the same warnings', async () => {
  const { controller, entry } = await createLiveEndHarness({ ok: true });
  const finish = (extra) => {
    entry.activeRequestId = 'req-notes';
    controller.handleRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_FINISHED, requestId: 'req-notes', url: entry.item.url, ok: true, ...extra
    });
  };
  finish({ segmentsTruncated: true });
  assert.equal(controller.els.statusBanner.textContent, `popup_status_stream_truncated:${LIMITS.MAX_DASH_TIMELINE_SEGMENTS}`);
  finish({ liveSkippedSegments: 2 });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_live_segments_skipped:2');
});

test('a direct VTT to SRT download shows the neutral preparing status, an HLS subtitle keeps the HLS one', async () => {
  const banners = [];
  const items = [
    { url: 'https://cdn.example.com/subs/en.vtt', type: 'subtitle', ext: 'vtt', isStream: false, source: 'network', suggestedFilename: 'en.vtt' },
    makeStreamItem({ url: 'https://cdn.example.com/master.m3u8', ext: 'mp4' })
  ];
  const controller = await createSimpleHarness({
    items,
    onSend: (msg, ctrl) => {
      if (msg.type === MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE) {
        banners.push(ctrl.els.statusBanner.textContent);
        return { ok: true };
      }
      return undefined;
    }
  });
  const vttEntry = controller.state.cardsByUrl.get(items[0].url);
  await vttEntry.subtitleSrtBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(banners, ['popup_status_preparing']);

  const streamEntry = controller.state.cardsByUrl.get(items[1].url);
  await controller.triggerSubtitleDownload(streamEntry, 'https://cdn.example.com/subs/en.m3u8', 'vtt');
  assert.equal(banners[1], 'popup_status_hls_preparing');
});

test('the tab capture button is hidden without tabCapture and offscreen APIs, shown with both, and its title follows the state', async () => {
  const items = [makeStreamItem()];
  const bare = await createSimpleHarness({ items });
  assert.equal(bare.els.tabCaptureBtn.classList.contains('hidden'), true);

  const partial = await createSimpleHarness({ items, chromeExtra: { tabCapture: { getMediaStreamId: () => {} } } });
  assert.equal(partial.els.tabCaptureBtn.classList.contains('hidden'), true);

  const full = await createSimpleHarness({
    items,
    chromeExtra: {
      tabCapture: { getMediaStreamId: () => {} },
      offscreen: { createDocument: () => {} }
    },
    onSend: (msg) => (msg.type === MESSAGE_TYPES.START_TAB_CAPTURE ? new Promise(() => {}) : undefined)
  });
  assert.equal(full.els.tabCaptureBtn.classList.contains('hidden'), false);
  full.toggleTabCapture();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(full.els.tabCaptureBtn.title, 'popup_action_stop_capture_title');
});

test('load more uses the singular key for one remaining item and the plural key otherwise', async () => {
  const makeItems = (n) => Array.from({ length: n }, (_, i) => ({
    url: `https://cdn.example.com/i${i}.png`, type: 'image', ext: 'png', source: 'dom', suggestedFilename: `i${i}.png`
  }));
  const findLoadMore = (ctrl) => ctrl.els.mediaList.children.find((c) => String(c.className).includes('load-more-btn'));

  const one = await createSimpleHarness({ items: makeItems(3), deps: { renderPageSize: 2 } });
  assert.equal(findLoadMore(one).textContent, 'popup_action_load_more_one:1');

  const many = await createSimpleHarness({ items: makeItems(5), deps: { renderPageSize: 2 } });
  assert.equal(findLoadMore(many).textContent, 'popup_action_load_more_other:3');
});

test('history entries with an error use the single detail key, not a concatenated label', async () => {
  const controller = await createSimpleHarness({
    items: [makeStreamItem()],
    onSend: (msg) => {
      if (msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
        return {
          ok: true,
          history: [
            { id: 'h1', url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', ok: false, error: 'DRM_PROTECTED' },
            { id: 'h2', url: 'https://cdn.example.com/b.mp4', filename: 'b.mp4', ok: false, error: '' }
          ]
        };
      }
      return undefined;
    }
  });
  await controller.els.historyToggleBtn.dispatchEvent({ type: 'click' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const texts = [];
  const walk = (node) => {
    texts.push(node.textContent);
    (node.children || []).forEach(walk);
  };
  walk(controller.els.historyList);
  assert.ok(texts.includes('popup_history_status_error_detail:popup_error_encrypted_stream'), texts.join('|'));
  assert.ok(texts.includes('popup_history_status_error'));
});

test('excluded stream periods show their duration as a warning, after every other note in severity', async () => {
  const excluded = await createLiveEndHarness({ ok: true, downloadId: 3, excludedDurationSec: 30 });
  await excluded.controller.triggerDownload(excluded.entry, excluded.entry.item.url);
  assert.equal(excluded.controller.els.statusBanner.textContent, 'popup_status_periods_excluded:0:30');
  assert.equal(excluded.controller.els.statusBanner.classList.contains('banner-warning'), true);

  const withSkipped = await createLiveEndHarness({ ok: true, downloadId: 3, excludedDurationSec: 30, liveSkippedSegments: 4 });
  await withSkipped.controller.triggerDownload(withSkipped.entry, withSkipped.entry.item.url);
  assert.equal(withSkipped.controller.els.statusBanner.textContent, 'popup_status_live_segments_skipped:4');

  const withTruncated = await createLiveEndHarness({ ok: true, downloadId: 3, excludedDurationSec: 30, segmentsTruncated: true });
  await withTruncated.controller.triggerDownload(withTruncated.entry, withTruncated.entry.item.url);
  assert.equal(withTruncated.controller.els.statusBanner.textContent, `popup_status_stream_truncated:${LIMITS.MAX_DASH_TIMELINE_SEGMENTS}`);

  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '30', null]) {
    const plain = await createLiveEndHarness({ ok: true, downloadId: 3, excludedDurationSec: bad });
    await plain.controller.triggerDownload(plain.entry, plain.entry.item.url);
    assert.equal(plain.controller.els.statusBanner.textContent, 'popup_status_download_started', String(bad));
  }
});

test('DOWNLOAD_FINISHED carrying excludedDurationSec shows the excluded periods note', async () => {
  const { controller, entry } = await createLiveEndHarness({ ok: true });
  entry.activeRequestId = 'req-excluded';
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED, requestId: 'req-excluded', url: entry.item.url, ok: true, excludedDurationSec: 95
  });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_periods_excluded:1:35');
});

/** Wraps a fake document so every node records focus and answers the card's first-focusable lookup. */
function withFocusTracking(doc) {
  const tracker = { focused: null };
  const findFirstButton = (node) => {
    for (const child of node.children || []) {
      if (child.tagName === 'BUTTON') {
        return child;
      }
      const nested = findFirstButton(child);
      if (nested) {
        return nested;
      }
    }
    return null;
  };
  const baseCreate = doc.createElement;
  doc.createElement = (tag) => {
    const node = baseCreate(tag);
    const baseQuery = node.querySelector;
    node.focus = () => {
      tracker.focused = node;
    };
    node.querySelector = (sel) => (sel.includes(',') ? findFirstButton(node) : baseQuery(sel));
    return node;
  };
  return tracker;
}

test('Load more keeps the same button across renders and moves focus to the first new card', async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    url: `https://cdn.example.com/lm${i}.png`, type: 'image', ext: 'png', source: 'dom', suggestedFilename: `lm${i}.png`
  }));
  const doc = createFakePopupDocument();
  const tracker = withFocusTracking(doc);
  const controller = await createSimpleHarness({ items, deps: { documentRef: doc, renderPageSize: 2 } });
  const findLoadMore = () => controller.els.mediaList.children.find((c) => String(c.className).includes('load-more-btn'));

  const first = findLoadMore();
  controller.renderList();
  assert.equal(findLoadMore(), first, 'a plain re-render reuses the same node');

  await first.dispatchEvent({ type: 'click' });
  assert.equal(findLoadMore(), first, 'the node survives the click render');
  assert.equal(first.textContent, 'popup_action_load_more_one:1');
  assert.equal(controller.els.mediaList.children.at(-1), first, 'it stays after the cards');
  const thirdCard = controller.state.cardsByUrl.get('https://cdn.example.com/lm2.png').card;
  assert.ok(tracker.focused, 'focus moved');
  const findInside = (node, target) => node === target
    || (node.children || []).some((child) => findInside(child, target));
  assert.equal(findInside(thirdCard, tracker.focused), true, 'focus lands inside the first newly shown card');

  await first.dispatchEvent({ type: 'click' });
  assert.equal(findLoadMore(), undefined, 'the button goes away once everything is shown');
});

test('the focus lookup after Load more skips tabindex="-1" elements', async () => {
  const items = Array.from({ length: 3 }, (_, i) => ({
    url: `https://cdn.example.com/ti${i}.png`, type: 'image', ext: 'png', source: 'dom', suggestedFilename: `ti${i}.png`
  }));
  const doc = createFakePopupDocument();
  withFocusTracking(doc);
  const selectors = [];
  const baseCreate = doc.createElement;
  doc.createElement = (tag) => {
    const node = baseCreate(tag);
    const base = node.querySelector;
    node.querySelector = (sel) => {
      selectors.push(sel);
      return base(sel);
    };
    return node;
  };
  const controller = await createSimpleHarness({ items, deps: { documentRef: doc, renderPageSize: 1 } });
  const loadMore = controller.els.mediaList.children.find((c) => String(c.className).includes('load-more-btn'));
  await loadMore.dispatchEvent({ type: 'click' });
  const lookup = selectors.find((sel) => sel.includes('[tabindex]'));
  assert.ok(lookup, 'the card focus lookup ran');
  assert.ok(lookup.includes('[tabindex]:not([tabindex="-1"])'), 'negative tabindex is excluded');
});

test('the empty-state Reset filters button is the same node across renders', async () => {
  const items = [{
    url: 'https://cdn.example.com/only.png', type: 'image', ext: 'png', source: 'dom', suggestedFilename: 'only.png'
  }];
  const controller = await createSimpleHarness({ items });
  controller.state.filter = 'audio';
  controller.renderList();
  const firstButton = controller.els.mediaList.querySelector('.empty-state').children[1];
  assert.ok(firstButton && String(firstButton.className).includes('empty-reset-btn'));
  controller.renderList();
  const secondButton = controller.els.mediaList.querySelector('.empty-state').children[1];
  assert.equal(secondButton, firstButton);
});

test('Refresh stays focusable (aria-disabled) while loading and ignores activation', async () => {
  let release = null;
  let queryCalls = 0;
  const controller = await createSimpleHarness({
    items: [],
    chromeExtra: {
      tabs: {
        query: () => {
          queryCalls += 1;
          if (queryCalls === 1) {
            return Promise.resolve([{ id: 21, url: 'https://example.com/page' }]);
          }
          return new Promise((resolve) => {
            release = () => resolve([{ id: 21, url: 'https://example.com/page' }]);
          });
        },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      }
    }
  });
  const baseline = queryCalls;
  const pending = controller.loadActiveTabMedia();
  assert.equal(controller.els.refreshBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(controller.els.refreshBtn.disabled, false);
  await controller.els.refreshBtn.dispatchEvent({ type: 'click' });
  assert.equal(queryCalls, baseline + 1, 'a click while loading starts nothing');
  release();
  await pending;
  assert.equal(controller.els.refreshBtn.getAttribute('aria-disabled'), null);
});

test('history clear announces the armed state, then reports success or failure', async () => {
  let clearResult = { ok: true };
  const controller = await createSimpleHarness({
    items: [],
    onSend: (msg) => {
      if (msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
        return { ok: true, history: [{ id: 'h1', url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', ok: true }] };
      }
      if (msg.type === MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY) {
        return clearResult;
      }
      return undefined;
    }
  });
  await controller.els.historyToggleBtn.dispatchEvent({ type: 'click' });
  const banner = controller.els.statusBanner;

  await controller.els.historyClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(banner.textContent, 'popup_status_confirm_clear');
  clearResult = { ok: false, error: 'CLEAR_FAILED' };
  await controller.els.historyClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(banner.textContent, 'popup_history_clear_failed');
  assert.equal(banner.classList.contains('banner-error'), true);
  assert.equal(controller.els.historyList.children.length, 1, 'entries stay visible on failure');

  clearResult = { ok: true };
  await controller.els.historyClearBtn.dispatchEvent({ type: 'click' });
  await controller.els.historyClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(banner.textContent, 'popup_history_cleared');
  assert.equal(banner.classList.contains('banner-error'), false);
  assert.equal(controller.els.historyClearBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(controller.els.historyClearBtn.disabled, false, 'the focused Clear button is not natively disabled');
  await controller.els.historyClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.historyClearBtn.textContent, 'popup_history_clear', 'an unavailable Clear ignores activation');
});

test('a companion download cancelled on the host shows the neutral cancelled status, not an error', async () => {
  const controller = await createSimpleHarness({
    items: [],
    chromeExtra: {},
    onSend: (msg) => {
      if (msg.type === MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION) {
        return { ok: false, error: 'CANCELLED' };
      }
      return undefined;
    }
  });
  await controller.els.companionPageBtn.dispatchEvent({ type: 'click' });
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_cancelled');
  assert.equal(controller.els.statusBanner.classList.contains('banner-error'), false);
});

test('a companion download names the saved file, and keeps the generic message for an older host', async () => {
  const cases = [
    ['C:\\Users\\Test\\Downloads\\MediaHarvest\\clip_1.mp4', 'popup_status_download_done:clip_1.mp4'],
    ['/home/test/Downloads/MediaHarvest/clip_2.webm', 'popup_status_download_done:clip_2.webm'],
    [undefined, 'popup_status_companion_done']
  ];
  for (const [outputFile, expected] of cases) {
    const controller = await createSimpleHarness({
      items: [],
      chromeExtra: {},
      onSend: (msg) => (msg.type === MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION ? { ok: true, outputFile } : undefined)
    });
    await controller.els.companionPageBtn.dispatchEvent({ type: 'click' });
    assert.equal(controller.els.statusBanner.textContent, expected);
  }
});

test('a card companion download sends the stem even when the MIME-derived suffix is unknown', async () => {
  const sent = [];
  const controller = await createSimpleHarness({
    items: [{
      url: 'https://cdn.example.com/clip.wav', type: 'audio', ext: 'wav', source: 'network', suggestedFilename: 'clip.xwav'
    }],
    onSend: (msg) => {
      if (msg.type === MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION) {
        sent.push(msg);
        return { ok: true };
      }
      return undefined;
    }
  });
  const entry = controller.state.cardsByUrl.get('https://cdn.example.com/clip.wav');
  assert.ok(entry && entry.companionBtn, 'precondition: the card has a companion button');
  await entry.companionBtn.dispatchEvent({ type: 'click' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.filename, 'clip');
  assert.equal(sent[0].payload.filename.includes('.xwav'), false);
});

test('the Load more button is removed when a filter empties the list', async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({
    url: `https://cdn.example.com/le${i}.png`, type: 'image', ext: 'png', source: 'dom', suggestedFilename: `le${i}.png`
  }));
  const controller = await createSimpleHarness({ items, deps: { renderPageSize: 2 } });
  const findLoadMore = () => controller.els.mediaList.children.find((c) => String(c.className).includes('load-more-btn'));
  assert.ok(findLoadMore(), 'precondition: Load more is shown');
  controller.state.filter = 'audio';
  controller.renderList();
  assert.ok(controller.els.mediaList.querySelector('.empty-state'), 'the empty state is shown');
  assert.equal(findLoadMore(), undefined, 'Load more does not stay next to the empty state');
});

test('a subtitle download carries the page address and tab id for protected playlists', async () => {
  const sent = [];
  const controller = await createSimpleHarness({
    items: [],
    onSend: (msg) => {
      sent.push(msg);
      return undefined;
    }
  });
  const item = { url: 'https://cdn.example.com/v/master.m3u8', type: 'stream', isStream: true, suggestedFilename: 'v.mp4' };

  await controller.triggerSubtitleDownload({ item }, 'https://cdn.example.com/v/en.m3u8', 'vtt');
  await controller.triggerSubtitleDownload(
    { item: { ...item, referer: 'https://player.example.com/embed' } },
    'https://cdn.example.com/v/en.m3u8',
    'srt'
  );

  const payloads = sent.filter((msg) => msg.type === MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE).map((msg) => msg.payload);
  assert.deepEqual(
    payloads.map(({ referer, tabId }) => ({ referer, tabId })),
    [
      { referer: 'https://example.com/page', tabId: 21 },
      { referer: 'https://player.example.com/embed', tabId: 21 }
    ]
  );
});

test('opening one drawer closes the other and disarms its clear confirmation', async () => {
  const controller = await createSimpleHarness({
    items: [],
    onSend: (msg) => {
      if (msg.type === MESSAGE_TYPES.GET_STICKER_PACK) {
        return { ok: true, items: [{ url: 'https://cdn.example.com/a.gif', filename: 'a.gif' }] };
      }
      if (msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
        return { ok: true, history: [{ url: 'https://cdn.example.com/a.gif', filename: 'a.gif' }] };
      }
      return undefined;
    }
  });
  const { els } = controller;

  await els.packToggleBtn.dispatchEvent({ type: 'click' });
  await els.packClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.packClearBtn.classList.contains('btn-danger'), true);

  await els.historyToggleBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.historyDrawer.classList.contains('hidden'), false);
  assert.equal(els.packDrawer.classList.contains('hidden'), true);
  assert.equal(els.packToggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(els.packClearBtn.classList.contains('btn-danger'), false);

  await els.historyClearBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.historyClearBtn.classList.contains('btn-danger'), true);

  await els.packToggleBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.packDrawer.classList.contains('hidden'), false);
  assert.equal(els.historyDrawer.classList.contains('hidden'), true);
  assert.equal(els.historyToggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(els.historyClearBtn.classList.contains('btn-danger'), false);
});

test('open drawers keep their height and leave the media list usable', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/popup/popup.css', import.meta.url), 'utf8');
  const rule = (selector) => css.match(new RegExp(`\\n${selector.replace('.', '\\.')} \\{([^}]*)\\}`))[1];
  assert.match(rule('.history-drawer'), /flex-shrink: 0;/);
  assert.match(rule('.media-list'), /min-height: [1-9]\d+px;/);
});

test('the header holds eight icon buttons, each with a tooltip and an accessible name', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  const buttons = [...header.matchAll(/<button\b[^>]*>/g)].map((match) => match[0]);

  assert.deepEqual(
    buttons.map((tag) => tag.match(/id="(\w+)"/)[1]),
    ['refreshBtn', 'reloadTabBtn', 'tabCaptureBtn', 'clearBtn', 'packToggleBtn', 'historyToggleBtn', 'sidePanelBtn', 'optionsBtn']
  );
  for (const tag of buttons) {
    assert.match(tag, /class="icon-btn[ "]/, tag);
    assert.match(tag, /data-i18n-title="\w+"/, tag);
    assert.match(tag, /data-i18n-aria="\w+"/, tag);
  }
});

test('the tab capture button is named after what it does in both states', async () => {
  let release = null;
  const controller = await createSimpleHarness({
    items: [],
    onSend: (msg) => (msg.type === MESSAGE_TYPES.START_TAB_CAPTURE
      ? new Promise((resolve) => {
        release = resolve;
      })
      : undefined)
  });
  const { els } = controller;
  const names = () => [els.tabCaptureBtn.getAttribute('aria-label'), els.tabCaptureLabel.textContent];

  const capture = controller.toggleTabCapture();
  assert.deepEqual(names(), ['popup_action_stop_capture', 'popup_action_stop_capture']);

  release({ ok: true });
  await capture;
  assert.deepEqual(names(), ['popup_action_capture_tab', 'popup_action_capture_tab']);
});

const pillOf = (controller, filter) => controller.els.filterBtns.find((btn) => btn.dataset.filter === filter);
const hiddenPills = (controller) => controller.els.filterBtns
  .filter((btn) => btn.classList.contains('hidden'))
  .map((btn) => btn.dataset.filter);

test('category pills with nothing to show are hidden, except All and the active one', async () => {
  const items = [
    { url: 'https://cdn.example.com/a.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom' }
  ];
  const controller = await createSimpleHarness({ items });
  assert.deepEqual(hiddenPills(controller), ['videos', 'svg', 'audio', 'subtitles']);

  controller.state.filter = 'audio';
  controller.state.items = items;
  await pillOf(controller, 'audio').dispatchEvent({ type: 'click' });
  assert.equal(pillOf(controller, 'audio').classList.contains('hidden'), false, 'the active pill stays');
});

test('a focused pill that disappears hands the focus to All', async () => {
  const items = [
    { url: 'https://cdn.example.com/a.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom' },
    { url: 'https://cdn.example.com/a.mp3', type: 'audio', ext: 'mp3', isStream: false, source: 'dom' }
  ];
  const fakeDocument = createFakePopupDocument();
  const controller = await createSimpleHarness({ items, deps: { documentRef: fakeDocument } });
  const audio = pillOf(controller, 'audio');
  const all = pillOf(controller, 'all');
  all.focus = () => {
    fakeDocument.activeElement = all;
  };
  fakeDocument.activeElement = audio;

  items.pop();
  await controller.loadActiveTabMedia({ showLoading: false });

  assert.equal(audio.classList.contains('hidden'), true);
  assert.equal(pillOf(controller, 'images').classList.contains('hidden'), false, 'only one category is gone');
  assert.equal(fakeDocument.activeElement, all);
});

test('no category pill is hidden while the first load is pending', async () => {
  const doc = createFakePopupDocument();
  let release;
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 3, url: 'https://example.com/' }] },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            await new Promise((resolve) => {
              release = resolve;
            });
            return { ok: true, items: [], hasBlobVideo: false };
          }
          return { ok: true };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k) => k,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  const starting = controller.init();
  while (!release) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(hiddenPills(controller), []);
  release();
  await starting;
  assert.deepEqual(hiddenPills(controller), ['videos', 'images', 'svg', 'audio', 'subtitles']);
});

test('selection actions only appear once something is selected', async () => {
  const items = [
    { url: 'https://cdn.example.com/a.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom' },
    { url: 'https://cdn.example.com/b.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom' }
  ];
  const fakeDocument = createFakePopupDocument();
  const controller = await createSimpleHarness({ items, deps: { documentRef: fakeDocument } });
  const { els } = controller;
  const contextual = ['selectionActions', 'selectionCount', 'clearSelectionBtn', 'zipRenameSelect', 'downloadSelectedBtn', 'downloadZipBtn'];
  const hidden = () => contextual.filter((name) => els[name].classList.contains('hidden'));

  assert.equal(els.selectionBar.classList.contains('hidden'), false);
  assert.deepEqual(hidden(), contextual);
  assert.equal(els.imageConvertSelect.classList.contains('hidden'), false);

  await els.selectAllBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(hidden(), []);
  assert.equal(els.selectionCount.textContent, 'popup_selection_count_other:2');

  const first = controller.state.cardsByUrl.get(items[0].url);
  first.selectCheckbox.checked = false;
  await first.selectCheckbox.dispatchEvent({ type: 'change' });
  assert.equal(els.selectionCount.textContent, 'popup_selection_count_one');

  els.selectAllBtn.focus = () => {
    fakeDocument.activeElement = els.selectAllBtn;
  };
  fakeDocument.activeElement = els.clearSelectionBtn;
  await els.clearSelectionBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(hidden(), contextual);
  assert.equal(fakeDocument.activeElement, els.selectAllBtn);
});

test('the batch download button explains why streams are left out', async () => {
  const images = [
    { url: 'https://cdn.example.com/a.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom' },
    { url: 'https://cdn.example.com/b.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom' }
  ];
  const stream = { url: 'https://cdn.example.com/s.m3u8', type: 'stream', ext: 'm3u8', isStream: true, source: 'network' };

  const plain = await createSimpleHarness({ items: images });
  assert.equal(plain.els.downloadAllBtn.title, '');
  const mixed = await createSimpleHarness({ items: [...images, stream] });
  assert.equal(mixed.els.downloadAllBtn.title, 'popup_action_download_all_title');
});

test('the header and the category pills each take a single tab stop', async () => {
  const items = [
    { url: 'https://cdn.example.com/a.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom' }
  ];
  const controller = await createSimpleHarness({ items });
  const { els } = controller;
  const stops = (buttons) => buttons.filter((btn) => btn.getAttribute('tabindex') === '0').length;
  const header = [els.refreshBtn, els.reloadTabBtn, els.tabCaptureBtn, els.clearBtn,
    els.packToggleBtn, els.historyToggleBtn, els.sidePanelBtn, els.optionsBtn];

  assert.equal(stops(header), 1);
  assert.equal(header.every((btn) => ['0', '-1'].includes(btn.getAttribute('tabindex'))), true);
  assert.equal(stops(els.filterBtns), 1);
  assert.equal(pillOf(controller, 'all').getAttribute('tabindex'), '0');

  await pillOf(controller, 'images').dispatchEvent({ type: 'click' });
  assert.equal(pillOf(controller, 'images').getAttribute('tabindex'), '0', 'the stop follows the active category');
});

test('the empty state reload button does what the header reload button does', async () => {
  const sent = [];
  const controller = await createSimpleHarness({
    items: [],
    onSend: (msg) => {
      sent.push(msg);
      return undefined;
    }
  });
  const empty = () => controller.els.mediaList.querySelector('.empty-state');
  const button = empty().children[2];

  controller.renderList();
  assert.equal(empty().children[2], button, 'the same node survives a re-render, so it keeps the focus');

  await button.dispatchEvent({ type: 'click' });
  assert.deepEqual(
    sent.filter((msg) => msg.type === MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB).map((msg) => msg.tabId),
    [21]
  );
});

test('the empty state offers no reload on a page reloading cannot help', async () => {
  const controller = await createSimpleHarness({
    items: [],
    chromeExtra: { tabs: { query: async () => [{ id: 4, url: 'chrome://extensions/' }] } }
  });
  const empty = controller.els.mediaList.querySelector('.empty-state');
  assert.equal(empty.children.length, 2);
});

test('Reset filters hands the focus to All instead of dropping it with the button', async () => {
  const items = [
    { url: 'https://cdn.example.com/a.jpg', type: 'image', ext: 'jpg', isStream: false, source: 'dom', suggestedFilename: 'a.jpg' }
  ];
  const fakeDocument = createFakePopupDocument();
  const controller = await createSimpleHarness({ items, deps: { documentRef: fakeDocument } });
  const all = pillOf(controller, 'all');
  all.focus = () => {
    fakeDocument.activeElement = all;
  };
  controller.state.searchQuery = 'nothing matches this';
  controller.renderList();
  const reset = controller.els.mediaList.querySelector('.empty-state').children[1];
  fakeDocument.activeElement = reset;

  await reset.dispatchEvent({ type: 'click' });
  // A boolean check: diffing two fake nodes on failure takes minutes.
  assert.ok(fakeDocument.activeElement === all);
});

test('Stop cancels the background queue', async () => {
  const { controller, queue, sent, release } = await createBatchFocusHarness();
  const { els } = controller;
  await els.downloadAllBtn.dispatchEvent({ type: 'click' });
  await els.batchConfirmBtn.dispatchEvent({ type: 'click' });
  await els.stopBatchBtn.dispatchEvent({ type: 'click' });
  assert.ok(sent.some((msg) => msg.type === MESSAGE_TYPES.CANCEL_BATCH_QUEUE));
  release();
  await queue.settled();
  assert.equal(els.statusBanner.textContent, 'popup_status_batch_stopped');
  assert.equal(els.stopBatchBtn.classList.contains('hidden'), true);
});

test('a popup reopened during a batch shows it again with its Stop button', async () => {
  const doc = createFakePopupDocument();
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: {
        query: async () => [{ id: 12, url: 'https://example.com/gallery' }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_BATCH_QUEUE_STATE) {
            return { ok: true, running: true, total: 15, completed: 3, startedCount: 3, failedCount: 0 };
          }
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items: [], hasBlobVideo: false };
          }
          return { ok: true };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();
  assert.equal(controller.els.stopBatchBtn.classList.contains('hidden'), false);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_batch_background:4,15');

  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, running: false, total: 15, completed: 15, startedCount: 15, failedCount: 0
  });
  assert.equal(controller.els.stopBatchBtn.classList.contains('hidden'), true);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_started');
});

test('a batch item finishing does not replace the batch progress banner', async () => {
  const { controller, queue, sent, release } = await createBatchFocusHarness();
  const { els } = controller;
  await els.downloadAllBtn.dispatchEvent({ type: 'click' });
  await els.batchConfirmBtn.dispatchEvent({ type: 'click' });
  const [first] = sent.find((msg) => msg.type === MESSAGE_TYPES.START_BATCH_QUEUE).items;
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED, requestId: first.requestId, url: first.url, ok: true
  });
  assert.equal(els.statusBanner.textContent, `popup_status_batch_progress:1,${LIMITS.BATCH_CONFIRM_THRESHOLD}`);
  controller.state.batchAbortRequested = true;
  release();
  await queue.settled();
});

const OUTCOME_STREAM_URL = 'https://cdn.example.com/show.m3u8';
const OUTCOME_FILE_URL = 'https://cdn.example.com/photo.jpg';

async function createOutcomeHarness(respond = () => ({ ok: true, downloadId: 5 }), downloads = undefined) {
  const sent = [];
  let controller;
  controller = createPopupController({
    documentRef: createFakePopupDocument(),
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      downloads,
      tabs: {
        query: async () => [{ id: 12, url: 'https://example.com/page' }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return {
              ok: true,
              items: [
                { url: OUTCOME_STREAM_URL, type: 'stream', isStream: true, source: 'network', suggestedFilename: 'show.mp4' },
                { url: OUTCOME_FILE_URL, type: 'image', source: 'dom', suggestedFilename: 'site/photo.jpg' }
              ]
            };
          }
          if (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
            sent.push(msg.payload);
            return respond(msg.payload, controller);
          }
          return { ok: true };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();
  const entry = controller.state.cardsByUrl.get(OUTCOME_FILE_URL);
  const stateChanged = (state, extra = {}) => controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED,
    downloadId: 5,
    requestId: sent.at(-1).requestId,
    state,
    error: '',
    ...extra
  });
  return { controller, entry, sent, stateChanged };
}

test('a download stays "in progress" until the browser says it completed', async () => {
  const { controller, entry, stateChanged } = await createOutcomeHarness();
  await controller.triggerDownload(entry, entry.item.url);
  assert.equal(entry.progressEl.textContent, 'popup_card_state_in_progress');
  assert.equal(entry.downloadBtn.disabled, false);

  stateChanged('complete');
  assert.equal(entry.progressEl.textContent, 'popup_card_state_done');
  assert.equal(entry.downloadBtn.disabled, false);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_done:photo.jpg');
});

test('a state received before the answer to the request is applied afterwards', async () => {
  const { controller, entry } = await createOutcomeHarness((payload, current) => {
    current.handleRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED,
      downloadId: 5,
      requestId: payload.requestId,
      state: 'interrupted',
      error: 'DOWNLOAD_FORBIDDEN'
    });
    return { ok: true, downloadId: 5 };
  });
  await controller.triggerDownload(entry, entry.item.url);
  assert.equal(entry.progressEl.className, 'error-line');
  assert.equal(entry.progressEl.textContent, 'popup_error_download_forbidden');
  assert.equal(entry.downloadBtn.disabled, false);
  assert.equal(controller.els.statusBanner.textContent, '');
});

test('a second attempt is followed under the same request and success is reported once', async () => {
  const { controller, entry, sent, stateChanged } = await createOutcomeHarness();
  await controller.triggerDownload(entry, entry.item.url);
  stateChanged('in_progress', { downloadId: 6 });
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_PROGRESS, requestId: sent[0].requestId, url: OUTCOME_FILE_URL, done: 1, total: 2
  });
  // The browser accepted the second file and is still saving it.
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED, requestId: sent[0].requestId, url: OUTCOME_FILE_URL, ok: true
  });
  assert.equal(entry.downloadBtn.disabled, false);
  assert.equal(entry.progressEl.textContent, 'popup_card_state_in_progress');
  stateChanged('complete', { downloadId: 6 });
  assert.equal(entry.activeRequestId, '');
  assert.equal(entry.downloadBtn.disabled, false);
  // The next refresh must not take the finished card for a vanished build.
  controller.state.hasActiveBuildSnapshot = true;
  controller.renderList();
  assert.equal(entry.progressEl.classList.contains('hidden'), false);
  controller.els.statusBanner.textContent = 'untouched';
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED, requestId: sent[0].requestId, url: OUTCOME_FILE_URL, ok: true
  });
  stateChanged('complete', { downloadId: 6 });
  assert.equal(controller.els.statusBanner.textContent, 'untouched');
  assert.equal(entry.progressEl.textContent, 'popup_card_state_done');
});

test('a cancelled download frees the card, and a truncated one keeps its warning', async () => {
  const cancelled = await createOutcomeHarness();
  await cancelled.controller.triggerDownload(cancelled.entry, cancelled.entry.item.url);
  cancelled.stateChanged('cancelled');
  assert.equal(cancelled.entry.progressEl.classList.contains('hidden'), true);
  assert.equal(cancelled.entry.downloadBtn.disabled, false);
  assert.equal(cancelled.controller.els.statusBanner.textContent, 'popup_status_download_cancelled');

  const truncated = await createOutcomeHarness(() => ({ ok: true, downloadId: 5, segmentsTruncated: true }));
  await truncated.controller.triggerDownload(truncated.entry, truncated.entry.item.url);
  truncated.stateChanged('complete');
  assert.match(truncated.controller.els.statusBanner.textContent, /^popup_status_stream_truncated:/);
});

test('stream progress is exposed by a progress bar, indeterminate for live recordings', async () => {
  const { controller } = await createOutcomeHarness();
  const entry = controller.state.cardsByUrl.get(OUTCOME_STREAM_URL);
  const bar = entry.progressBar;
  assert.equal(bar.getAttribute('role'), 'progressbar');
  assert.equal(bar.getAttribute('aria-label'), 'popup_progress_label');
  assert.equal(bar.classList.contains('hidden'), true);

  const progress = (extra) => controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_PROGRESS, requestId: 'req-9', url: OUTCOME_STREAM_URL, ...extra
  });
  progress({ done: 1, total: 4 });
  progress({ done: 3, total: 4 });
  assert.equal(bar.classList.contains('hidden'), false);
  assert.equal(bar.getAttribute('aria-valuenow'), '75');
  assert.equal(bar.getAttribute('aria-valuemax'), '100');

  progress({ done: 5, total: 0, isLiveRecord: true, bytes: 10 });
  assert.equal(bar.classList.contains('is-indeterminate'), true);
  assert.equal(bar.getAttribute('aria-valuenow'), null);

  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED, requestId: 'req-9', url: OUTCOME_STREAM_URL, ok: true
  });
  assert.equal(bar.classList.contains('hidden'), true);
});

function createHistoryHarness(entries, answer = () => ({ ok: true })) {
  const doc = createFakePopupDocument();
  const sent = [];
  const banners = [];
  const els = {
    historyList: doc.createElement('ul'),
    historyEmpty: doc.createElement('p'),
    historyDrawer: doc.createElement('section'),
    historyToggleBtn: doc.createElement('button')
  };
  const controller = createHistoryController({
    doc,
    els,
    sendMessage: async (msg) => {
      sent.push(msg);
      return msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY ? { ok: true, history: entries } : answer(msg);
    },
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    setStatusBanner: (text) => banners.push(text)
  });
  const row = (idx) => els.historyList.children[idx];
  const statusOf = (idx) => row(idx).children[0].children[1].textContent;
  const buttonOf = (idx, cls) => row(idx).children.find((c) => String(c.className).includes(cls));
  return { doc, els, controller, sent, banners, statusOf, buttonOf };
}

test('history reports the recorded state, and falls back to ok for older entries', async () => {
  const entry = (extra) => ({ url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', ok: true, ...extra });
  const { controller, statusOf } = createHistoryHarness([
    entry({ id: '1', state: 'in_progress' }),
    entry({ id: '2', state: 'complete' }),
    entry({ id: '3', state: 'interrupted', ok: false, error: 'DOWNLOAD_FORBIDDEN' }),
    entry({ id: '4', state: 'unknown' }),
    entry({ id: '5' })
  ]);
  await controller.refreshHistory();
  assert.deepEqual([0, 1, 2, 3, 4].map(statusOf), [
    'popup_history_status_in_progress',
    'popup_history_status_done',
    'popup_history_status_error_detail:popup_error_download_forbidden',
    'popup_history_status_unknown',
    'popup_history_status_done'
  ]);
});

test('a completed entry can be shown in its folder, by history id', async () => {
  const base = { url: 'https://cdn.example.com/a.mp4', filename: 'dir/a.mp4', ok: true };
  const { controller, sent, banners, buttonOf } = createHistoryHarness([
    { ...base, id: 'h1', state: 'complete', downloadId: 7 },
    { ...base, id: 'h2', state: 'in_progress', downloadId: 8 },
    { ...base, id: 'h3', state: 'complete', downloadId: null }
  ], () => ({ ok: false, error: 'DOWNLOAD_FILE_MISSING' }));
  await controller.refreshHistory();
  assert.equal(buttonOf(1, 'history-show-btn'), undefined);
  assert.equal(buttonOf(2, 'history-show-btn'), undefined);

  const show = buttonOf(0, 'history-show-btn');
  assert.equal(show.getAttribute('aria-label'), 'popup_history_show_named:a.mp4');
  await show.dispatchEvent({ type: 'click' });
  assert.deepEqual(sent.at(-1), { type: MESSAGE_TYPES.SHOW_DOWNLOAD, historyId: 'h1' });
  assert.deepEqual(banners, ['popup_error_file_missing']);
});

test('retrying a converted download replays the conversion', async () => {
  const { controller, sent, buttonOf } = createHistoryHarness([{
    id: 'h1', url: 'https://cdn.example.com/a.webp', filename: 'a.png', ok: false,
    convertTo: 'png', rasterSizePx: 512, svgSymbolId: 'star', tabId: 4
  }]);
  await controller.refreshHistory();
  await buttonOf(0, 'history-retry-btn').dispatchEvent({ type: 'click' });
  const { payload } = sent.find((m) => m.type === MESSAGE_TYPES.DOWNLOAD_MEDIA);
  assert.equal(payload.convertTo, 'png');
  assert.equal(payload.rasterSizePx, 512);
  assert.equal(payload.svgSymbolId, 'star');
  assert.equal(payload.tabId, 4);
  assert.ok(payload.requestId);
});

test('state changes redraw the open drawer once and keep focus on its button', async () => {
  const entries = [{ id: 'h1', url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', ok: true, state: 'complete', downloadId: 7 }];
  const { doc, els, controller, sent, buttonOf } = createHistoryHarness(entries);
  await controller.refreshHistory();
  const before = buttonOf(0, 'history-show-btn');
  doc.activeElement = before;
  let focused = null;
  const create = doc.createElement;
  doc.createElement = (tag) => {
    const node = create(tag);
    node.focus = () => { focused = node; };
    return node;
  };
  sent.length = 0;
  await Promise.all([controller.scheduleRefresh(), controller.scheduleRefresh()]);
  assert.equal(sent.length, 1);
  assert.ok(focused === buttonOf(0, 'history-show-btn'));

  els.historyDrawer.classList.add('hidden');
  await controller.scheduleRefresh();
  assert.equal(sent.length, 1);
});

test('the More panel stays open while its companion download runs', async () => {
  let release = null;
  const doc = createFakePopupDocument();
  const url = 'https://cdn.example.com/clip.mp4';
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: {
        query: async () => [{ id: 12, url: 'https://example.com/page' }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items: [{ url, type: 'video', source: 'dom', suggestedFilename: 'clip.mp4' }] };
          }
          if (msg.type === MESSAGE_TYPES.CHECK_COMPANION) {
            return { ok: true, available: true };
          }
          if (msg.type === MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION) {
            await new Promise((resolve) => {
              release = resolve;
            });
          }
          return { ok: true };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k) => k,
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();
  await new Promise((resolve) => setTimeout(resolve, 5));
  const entry = controller.state.cardsByUrl.get(url);

  await entry.moreBtn.dispatchEvent({ type: 'click' });
  const running = entry.companionBtn.dispatchEvent({ type: 'click' });
  await entry.moreBtn.dispatchEvent({ type: 'click' });
  assert.equal(entry.moreBox.classList.contains('hidden'), false);
  assert.equal(entry.moreBtn.getAttribute('aria-expanded'), 'true');

  release();
  await running;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await entry.moreBtn.dispatchEvent({ type: 'click' });
  assert.equal(entry.moreBox.classList.contains('hidden'), true);
});

test('the category pills are hidden when nothing at all is detected', async () => {
  const load = async (items) => {
    const controller = createPopupController({
      documentRef: createFakePopupDocument(),
      windowRef: { addEventListener: () => {} },
      chromeApi: {
        tabs: {
          query: async () => [{ id: 12, url: 'https://example.com/page' }],
          onUpdated: { addListener: () => {}, removeListener: () => {} },
          onRemoved: { addListener: () => {}, removeListener: () => {} }
        },
        runtime: {
          onMessage: { addListener: () => {} },
          sendMessage: async (msg) => (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB ? { ok: true, items } : { ok: true })
        }
      },
      loadSettingsFn: async () => DEFAULT_SETTINGS,
      translateFn: (k) => k,
      getUiLanguageFn: () => 'en',
      applyTranslationsFn: () => {}
    });
    await controller.init();
    return controller.els.filterBar.classList.contains('hidden');
  };
  assert.equal(await load([]), true);
  assert.equal(await load([{ url: 'https://cdn.example.com/a.jpg', type: 'image', source: 'dom' }]), false);
});

test('the secondary filter row keeps a gap under the separator above it', async () => {
  const css = await readFile(new URL('../src/popup/popup.css', import.meta.url), 'utf8');
  const rule = css.match(/\.image-filters-bar \{\r?\n {2}display[^}]*\}/)[0];
  assert.match(rule, /padding: 6px 12px;/);
});

test('the success banner names the file the browser really saved', async () => {
  const searched = [];
  const { controller, entry, stateChanged } = await createOutcomeHarness(undefined, {
    search: async (query) => {
      searched.push(query);
      return [{ filename: 'C:\\Users\\me\\Downloads\\photo (1).jpg' }];
    }
  });
  // The search of the list load is not the one under test.
  searched.length = 0;
  await controller.triggerDownload(entry, entry.item.url);
  stateChanged('complete', { downloadId: 6 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(searched, [{ id: 6 }]);
  assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_done:photo (1).jpg');
});

/** A batch of three images going through the real queue; `refused` files are rejected at start. */
async function createBatchOutcomeHarness(refused = []) {
  const urls = ['a', 'b', 'c'].map((n) => `https://cdn.example.com/${n}.jpg`);
  const banners = [];
  const payloads = [];
  let controller;
  const queue = createFakeBatchQueue({
    download: async (msg) => {
      payloads.push(msg.payload);
      return refused.includes(msg.payload.url)
        ? { ok: false, error: 'DOWNLOAD_FORBIDDEN' }
        : { ok: true, downloadId: payloads.length };
    },
    onProgress: (msg) => controller.handleRuntimeMessage(msg)
  });
  controller = createPopupController({
    documentRef: createFakePopupDocument(),
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: {
        query: async () => [{ id: 12, url: 'https://example.com/gallery' }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items: urls.map((url) => ({ url, type: 'image', source: 'dom' })) };
          }
          return queue.handle(msg) || { ok: true };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();
  const banner = controller.els.statusBanner;
  let text = banner.textContent;
  Object.defineProperty(banner, 'textContent', {
    get: () => text,
    set: (value) => {
      text = value;
      banners.push(value);
    }
  });
  const run = async () => {
    await controller.executeBatchDownloads(controller.state.items);
    await queue.settled();
  };
  const card = (idx) => controller.state.cardsByUrl.get(urls[idx]);
  const change = (idx, state, error = '') => controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED,
    downloadId: idx + 1,
    requestId: payloads.find((p) => p.url === urls[idx]).requestId,
    state,
    error
  });
  const rewritten = () => new Promise((resolve) => setTimeout(resolve, 200));
  return { controller, banner, banners, run, card, change, rewritten };
}

test('batch cards show each file as in progress, downloaded or refused without a banner per file', async () => {
  const { banner, run, card, change } = await createBatchOutcomeHarness(['https://cdn.example.com/c.jpg']);
  await run();
  assert.equal(card(0).progressEl.textContent, 'popup_card_state_in_progress');
  assert.equal(card(0).downloadBtn.disabled, false);
  assert.equal(card(2).progressEl.className, 'error-line');
  assert.equal(card(2).progressEl.textContent, 'popup_error_download_forbidden');
  const summary = banner.textContent;
  assert.equal(summary, 'popup_status_batch_partial:2,1,popup_error_download_forbidden');

  change(0, 'complete');
  assert.equal(card(0).progressEl.textContent, 'popup_card_state_done');
  assert.equal(banner.textContent, summary);
});

test('files refused after the batch ended are counted and the summary rewritten once', async () => {
  const { banner, banners, run, card, change, rewritten } = await createBatchOutcomeHarness();
  await run();
  assert.equal(banner.textContent, 'popup_status_download_started');
  banners.length = 0;

  change(0, 'interrupted', 'DOWNLOAD_FORBIDDEN');
  change(1, 'interrupted', 'DOWNLOAD_FORBIDDEN');
  assert.equal(card(1).progressEl.textContent, 'popup_error_download_forbidden');
  await rewritten();
  assert.deepEqual(banners, ['popup_status_batch_partial:1,2,popup_error_download_forbidden']);

  change(2, 'interrupted', 'DOWNLOAD_FORBIDDEN');
  await rewritten();
  assert.equal(banner.textContent, 'popup_error_download_forbidden');

  change(0, 'in_progress');
  change(1, 'complete');
  change(2, 'complete');
  await rewritten();
  assert.equal(banner.textContent, 'popup_status_download_started');
});

test('a late failure does not overwrite a banner that replaced the batch summary', async () => {
  const { controller, banner, run, change, rewritten } = await createBatchOutcomeHarness();
  await run();
  controller.els.statusBanner.textContent = 'something newer';
  change(0, 'interrupted', 'DOWNLOAD_FORBIDDEN');
  await rewritten();
  assert.equal(banner.textContent, 'something newer');
});

test('a batch file completing after the summary does not announce the summary again', async () => {
  const { banners, run, change, rewritten } = await createBatchOutcomeHarness();
  await run();
  banners.length = 0;
  change(0, 'complete');
  change(1, 'complete');
  await rewritten();
  assert.deepEqual(banners, []);
});

test('an adopted batch does not inherit the late failures of the previous one', async () => {
  const { controller, banner, run, change, rewritten } = await createBatchOutcomeHarness();
  await run();
  change(0, 'interrupted', 'DOWNLOAD_FORBIDDEN');
  await rewritten();

  const progress = (snapshot) => controller.handleRuntimeMessage({ type: MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, ...snapshot });
  progress({ running: true, total: 3, completed: 0, startedCount: 0, failedCount: 0 });
  progress({ running: false, total: 3, completed: 3, startedCount: 3, failedCount: 0 });
  assert.equal(banner.textContent, 'popup_status_download_started');
});

test('after Stop the banner keeps its text and counts every file that really failed', async () => {
  const items = ['a', 'b', 'c'].map((n) => ({ url: `https://cdn.example.com/${n}.jpg`, type: 'image', source: 'dom' }));
  let ids = [];
  const controller = await createSimpleHarness({
    items,
    onSend: (msg) => {
      if (msg.type !== MESSAGE_TYPES.START_BATCH_QUEUE) {
        return undefined;
      }
      ids = msg.items.map((item) => item.requestId);
      return { ok: true, running: true, total: 3, completed: 0 };
    }
  });
  await controller.executeBatchDownloads(items);
  const progress = (snapshot) => controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, running: true, total: 3, completed: 0, ...snapshot
  });
  progress({ activeRequestId: ids[0], startedCount: 0, failedCount: 0 });
  progress({ activeRequestId: ids[1], startedCount: 1, failedCount: 0 });
  progress({ activeRequestId: ids[2], startedCount: 1, failedCount: 1, lastError: 'DOWNLOAD_FORBIDDEN' });
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED,
    downloadId: 1,
    requestId: ids[0],
    state: 'interrupted',
    error: 'DOWNLOAD_FORBIDDEN'
  });
  progress({ running: false, aborted: true, startedCount: 1, failedCount: 2, lastError: 'DOWNLOAD_CANCELLED' });
  assert.equal(
    controller.els.statusBanner.textContent,
    'popup_status_batch_stopped popup_status_batch_partial:0,2,popup_error_download_forbidden'
  );
});

test('a late refusal the batch summary no longer covers goes to the banner', async () => {
  const replaced = await createBatchOutcomeHarness();
  await replaced.run();
  replaced.card(0).card.classList.add('hidden');
  replaced.controller.els.statusBanner.textContent = 'something newer';
  replaced.change(0, 'interrupted', 'DOWNLOAD_FORBIDDEN');
  assert.equal(replaced.banner.textContent, 'popup_status_download_failed_named:media,popup_error_download_forbidden');

  const newer = await createBatchOutcomeHarness();
  await newer.run();
  newer.controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, running: true, total: 3, completed: 0, startedCount: 0, failedCount: 0
  });
  newer.card(0).card.classList.add('hidden');
  newer.change(0, 'interrupted', 'DOWNLOAD_FORBIDDEN');
  assert.equal(newer.banner.textContent, 'popup_status_download_failed_named:media,popup_error_download_forbidden');
});

test('the popup height follows the screen, not its own viewport', async () => {
  const capFor = async (availHeight) => {
    const doc = createFakePopupDocument();
    const properties = new Map();
    doc.documentElement = { style: { setProperty: (name, value) => properties.set(name, value) } };
    await createSimpleHarness({
      items: [],
      deps: { documentRef: doc, windowRef: { addEventListener: () => {}, screen: { availHeight } } }
    });
    return properties.get('--popup-max-height');
  };
  assert.equal(await capFor(600), '480px');
  assert.equal(await capFor(1040), undefined);

  const css = await readFile(new URL('../src/popup/popup.css', import.meta.url), 'utf8');
  assert.match(css, /max-height: var\(--popup-max-height\);/);
  assert.doesNotMatch(css, /\(max-height: 559px\)/);
});

test('the side panel button is hidden inside the side panel only', async () => {
  const surfaceClasses = async (isPopup, tab) => {
    const doc = createFakePopupDocument();
    const classes = new Set();
    doc.documentElement = { classList: { add: (name) => classes.add(name), contains: (name) => classes.has(name) } };
    const win = { addEventListener: () => {} };
    await createSimpleHarness({
      items: [],
      chromeExtra: {
        extension: { getViews: () => (isPopup ? [win] : []) },
        tabs: { query: async () => [{ id: 21, url: 'https://example.com/page' }], getCurrent: async () => tab }
      },
      deps: { documentRef: doc, windowRef: win }
    });
    return [...classes];
  };
  assert.deepEqual(await surfaceClasses(false, undefined), ['is-side-panel']);
  assert.deepEqual(await surfaceClasses(true, undefined), []);
  assert.deepEqual(await surfaceClasses(false, { id: 4 }), []);

  const css = await readFile(new URL('../src/popup/popup.css', import.meta.url), 'utf8');
  assert.match(css, /\.is-side-panel \.icon-btn\.side-panel-btn \{\s*display: none;/);
  assert.match(css, /@media \(min-width: 440px\)[\s\S]*?\n {2}\.icon-btn\.side-panel-btn \{\s*display: none;/);
});

test('above the queue limit the buttons say what is queued, failures keep the notice and the rest stays selected', async () => {
  const items = Array.from({ length: LIMITS.MAX_BATCH_QUEUE_ITEMS + 2 }, (_, i) => ({
    url: `https://cdn.example.com/${i}.jpg`, type: 'image', source: 'dom'
  }));
  let controller;
  const queue = createFakeBatchQueue({
    download: async (msg) => (msg.payload.url.endsWith('/0.jpg')
      ? { ok: false, error: 'DOWNLOAD_FORBIDDEN' }
      : { ok: true }),
    onProgress: (msg) => controller.handleRuntimeMessage(msg)
  });
  controller = await createSimpleHarness({ items, onSend: (msg) => queue.handle(msg) });
  const limit = String(LIMITS.MAX_BATCH_QUEUE_ITEMS);
  const { els } = controller;
  assert.equal(els.downloadAllBtn.textContent, `popup_action_download_all:${limit}`);

  await els.downloadAllBtn.dispatchEvent({ type: 'click' });
  assert.equal(els.batchConfirmText.textContent, `popup_confirm_download_all:${limit}`);
  await els.batchConfirmBtn.dispatchEvent({ type: 'click' });
  await queue.settled();

  assert.equal(
    els.statusBanner.textContent,
    `popup_status_batch_partial:${LIMITS.MAX_BATCH_QUEUE_ITEMS - 1},1,popup_error_download_forbidden popup_status_batch_capped:${limit}`
  );
  assert.deepEqual([...controller.state.selectedUrls], items.slice(LIMITS.MAX_BATCH_QUEUE_ITEMS).map((item) => item.url));
});

test('a failure no card can show goes to the banner and the lightbox, announced once', async () => {
  const hide = {
    'a filtered out card': (controller, entry) => entry.card.classList.add('hidden'),
    'a replaced card': (controller) => controller.state.cardsByUrl.delete(OUTCOME_FILE_URL),
    'the lightbox': (controller, entry) => {
      controller.state.lightboxEntry = entry;
    }
  };
  for (const [name, apply] of Object.entries(hide)) {
    const { controller, entry, stateChanged } = await createOutcomeHarness();
    await controller.triggerDownload(entry, entry.item.url);
    apply(controller, entry);
    let announced = 0;
    const announcer = controller.els.statusAnnouncer;
    Object.defineProperty(announcer, 'textContent', { get: () => '', set: () => { announced += 1; } });
    stateChanged('interrupted', { error: 'DOWNLOAD_FORBIDDEN' });
    assert.equal(controller.els.statusBanner.textContent, 'popup_status_download_failed_named:photo.jpg,popup_error_download_forbidden', name);
    assert.equal(controller.els.statusBanner.classList.contains('banner-error'), true, name);
    assert.equal(announced, 1, name);
    if (name === 'the lightbox') {
      assert.equal(controller.els.lightboxStatus.textContent, 'popup_status_download_failed_named:photo.jpg,popup_error_download_forbidden');
    }
  }
});

test('Stop releases the controls when the queue died with its worker', async () => {
  const items = ['a', 'b'].map((n) => ({ url: `https://cdn.example.com/${n}.jpg`, type: 'image', source: 'dom' }));
  const idle = { ok: true, running: false, total: 0, completed: 0, startedCount: 0, failedCount: 0 };
  const controller = await createSimpleHarness({
    items,
    onSend: (msg) => {
      if (msg.type === MESSAGE_TYPES.START_BATCH_QUEUE) {
        return { ok: true, running: true, total: 2, completed: 0 };
      }
      return msg.type === MESSAGE_TYPES.CANCEL_BATCH_QUEUE ? idle : undefined;
    }
  });
  const { els } = controller;
  await controller.executeBatchDownloads(items);
  assert.equal(els.stopBatchBtn.classList.contains('hidden'), false);

  await els.stopBatchBtn.dispatchEvent({ type: 'click' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(els.stopBatchBtn.classList.contains('hidden'), true);
  assert.equal(controller.state.batchRunning, false);
  assert.equal(els.statusBanner.textContent, 'popup_status_download_cancelled');
});

test('a batch progress text is written once per file', async () => {
  const { banners, run } = await createBatchOutcomeHarness();
  await run();
  const progress = banners.filter((text) => text.startsWith('popup_status_batch_progress'));
  assert.deepEqual(progress, ['1,3', '2,3', '3,3'].map((step) => `popup_status_batch_progress:${step}`));
});

test('long file names wrap in the banner and in the lightbox status', async () => {
  const css = await readFile(new URL('../src/popup/popup.css', import.meta.url), 'utf8');
  assert.match(css, /\.banner,\s*\.lightbox-status \{[^}]*overflow-wrap: anywhere;/);
});

const STATE_PHOTO = { url: 'https://cdn.example.com/photo.jpg', type: 'image', source: 'dom', suggestedFilename: 'site/photo.jpg' };
const STATE_CLIP = { url: 'https://cdn.example.com/clip.mp4', type: 'video', source: 'dom', suggestedFilename: 'clip.mp4' };

/** A popup opened on a tab whose background holds the given items, builds, failures and queue. */
async function createStateHarness({
  items = [STATE_PHOTO, STATE_CLIP], builds = [], recentFailures, queue, respond, renderPageSize,
  activeTab = () => 12, media, visibility, incognito = false
} = {}) {
  const sent = [];
  const doc = createFakePopupDocument();
  doc.visibilityState = visibility;
  const visibilityListeners = [];
  const listen = doc.addEventListener;
  doc.addEventListener = (type, fn) => {
    if (type === 'visibilitychange') {
      visibilityListeners.push(fn);
    } else if (listen) {
      listen.call(doc, type, fn);
    }
  };
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    renderPageSize,
    chromeApi: {
      tabs: {
        query: async () => [{ id: activeTab(), url: 'https://example.com/page', incognito }],
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} }
      },
      runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: async (msg) => {
          sent.push(msg);
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            const answer = { ok: true, items: items.map((item) => ({ ...item })), recentFailures };
            return media ? media(msg, answer) : answer;
          }
          if (msg.type === MESSAGE_TYPES.GET_ACTIVE_BUILDS) {
            return { ok: true, builds };
          }
          if (msg.type === MESSAGE_TYPES.GET_BATCH_QUEUE_STATE) {
            return queue ? { ok: true, ...queue } : { ok: true, running: false };
          }
          return (respond && respond(msg)) || { ok: true, downloadId: 5 };
        }
      }
    },
    loadSettingsFn: async () => DEFAULT_SETTINGS,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();
  const card = (url) => controller.state.cardsByUrl.get(url);
  const banner = () => controller.els.statusBanner.textContent;
  const receive = (type, extra) => controller.handleRuntimeMessage({ type, ...extra });
  const seen = () => sent.filter((msg) => msg.type === MESSAGE_TYPES.FAILURES_SEEN);
  const lookAt = () => {
    doc.visibilityState = 'visible';
    visibilityListeners.forEach((fn) => fn());
  };
  return { controller, sent, card, banner, receive, seen, lookAt };
}

const photoBuild = { requestId: 'req-again', url: STATE_PHOTO.url, done: 0, total: 0 };

test('an image in its second attempt can be cancelled, and the button goes at the end', async () => {
  const { card, receive, sent } = await createStateHarness({ builds: [photoBuild] });
  const entry = card(STATE_PHOTO.url);
  assert.equal(entry.cancelBtn.classList.contains('hidden'), false);
  await entry.cancelBtn.dispatchEvent({ type: 'click' });
  assert.deepEqual(sent.at(-1), { type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: 'req-again' });

  receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, {
    requestId: 'req-again', url: STATE_PHOTO.url, ok: false, error: 'DOWNLOAD_CANCELLED'
  });
  assert.equal(entry.cancelBtn.classList.contains('hidden'), true);
  assert.equal(entry.downloadBtn.disabled, false);
});

test('a reopened popup releases the card of a second attempt that fails', async () => {
  const { controller, card, receive, banner, seen } = await createStateHarness({ builds: [photoBuild] });
  const entry = card(STATE_PHOTO.url);
  assert.equal(entry.downloadBtn.disabled, true);

  receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, {
    requestId: 'req-again', state: 'interrupted', error: 'DOWNLOAD_FORBIDDEN'
  });
  assert.equal(entry.progressEl.className, 'error-line');
  assert.equal(entry.progressEl.textContent, 'popup_error_download_forbidden');
  assert.equal(entry.downloadBtn.disabled, false);
  assert.equal(entry.cancelBtn.classList.contains('hidden'), true);
  assert.equal(controller.state.activeBuildsByUrl.size, 0);
  assert.equal(banner(), '', 'the card on screen carries the failure alone');
  assert.equal(seen().length, 1);
});

test('a reopened popup shows the completion of a second attempt, and ignores unknown requests', async () => {
  const { card, receive, banner } = await createStateHarness({ builds: [photoBuild] });
  receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, { requestId: 'req-elsewhere', state: 'interrupted', error: 'X' });
  assert.equal(banner(), '');

  receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, { requestId: 'req-again', state: 'complete' });
  const entry = card(STATE_PHOTO.url);
  assert.equal(entry.progressEl.textContent, 'popup_card_state_done');
  assert.equal(entry.downloadBtn.disabled, false);
  assert.equal(banner(), 'popup_status_download_done:photo.jpg');
});

test('a second attempt failing on a card that is filtered out or not rendered is named in the banner', async () => {
  const expected = 'popup_status_download_failed_named:clip.mp4,popup_error_download_forbidden';
  const failure = { requestId: 'req-clip', state: 'interrupted', error: 'DOWNLOAD_FORBIDDEN' };
  const builds = [{ requestId: 'req-clip', url: STATE_CLIP.url }];

  const filtered = await createStateHarness({ builds });
  filtered.card(STATE_CLIP.url).card.classList.add('hidden');
  filtered.receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, failure);
  assert.equal(filtered.banner(), expected);
  assert.equal(filtered.controller.state.activeBuildsByUrl.size, 0);

  const unrendered = await createStateHarness({ builds, renderPageSize: 1 });
  assert.equal(unrendered.card(STATE_CLIP.url), undefined);
  unrendered.receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, failure);
  assert.equal(unrendered.banner(), expected);
  assert.equal(unrendered.controller.state.activeBuildsByUrl.size, 0);
});

test('failures kept by the background are written on their card until it is downloaded again', async () => {
  const { controller, card, banner, seen } = await createStateHarness({
    recentFailures: [{ requestId: 'f1', url: STATE_PHOTO.url, name: 'photo.jpg', error: 'DOWNLOAD_FORBIDDEN' }]
  });
  const entry = card(STATE_PHOTO.url);
  assert.equal(entry.progressEl.className, 'error-line');
  assert.equal(entry.progressEl.textContent, 'popup_error_download_forbidden');
  assert.equal(entry.progressEl.classList.contains('hidden'), false);
  assert.equal(banner(), '');
  assert.deepEqual(seen().flatMap((msg) => msg.requestIds), ['f1']);

  controller.state.searchQuery = 'clip';
  controller.renderList();
  controller.state.searchQuery = '';
  controller.renderList();
  assert.equal(entry.progressEl.textContent, 'popup_error_download_forbidden');

  await controller.triggerDownload(entry, entry.item.url);
  controller.renderList();
  assert.equal(entry.progressEl.textContent, 'popup_card_state_in_progress');
});

test('a kept failure reaches a card rendered later', async () => {
  const { controller, card } = await createStateHarness({
    renderPageSize: 1,
    recentFailures: [{ requestId: 'f1', url: STATE_CLIP.url, name: 'clip.mp4', error: 'DOWNLOAD_FORBIDDEN' }]
  });
  controller.state.searchQuery = 'clip';
  controller.renderList();
  assert.equal(card(STATE_CLIP.url).progressEl.textContent, 'popup_error_download_forbidden');
});

test('kept failures without a card make one banner, which leaves a running batch alone', async () => {
  const lost = (name, id) => ({ requestId: id, url: name ? `https://cdn.example.com/${name}` : '', name, error: 'X' });
  const one = await createStateHarness({ recentFailures: [lost('a.zip', 'f1')] });
  assert.equal(one.banner(), 'popup_status_recent_failures_named_one:a.zip');
  const two = await createStateHarness({ recentFailures: [lost('b.zip', 'f2'), lost('a.zip', 'f1')] });
  assert.equal(two.banner(), 'popup_status_recent_failures_named_other:2,b.zip');
  const unnamed = await createStateHarness({ recentFailures: [lost('', 'f1')] });
  assert.equal(unnamed.banner(), 'popup_status_recent_failures_one');
  const unnamedTwo = await createStateHarness({ recentFailures: [lost('', 'f1'), lost('', 'f2')] });
  assert.equal(unnamedTwo.banner(), 'popup_status_recent_failures_other:2');

  const busy = await createStateHarness({
    recentFailures: [lost('a.zip', 'f1')],
    queue: { running: true, total: 4, completed: 1 }
  });
  assert.equal(busy.banner(), 'popup_status_batch_background:2,4');
  busy.controller.state.knownFailureIds.clear();
  await busy.controller.loadActiveTabMedia({ showLoading: false });
  assert.equal(busy.banner(), 'popup_status_batch_background:2,4');
});

test('a failure shown live is reported as seen', async () => {
  const refused = await createStateHarness({
    respond: (msg) => (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA ? { ok: false, error: 'HTTP 403' } : null)
  });
  await refused.controller.triggerDownload(refused.card(STATE_PHOTO.url), STATE_PHOTO.url);
  const { requestId } = refused.sent.find((msg) => msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA).payload;
  assert.deepEqual(refused.seen(), [{ type: MESSAGE_TYPES.FAILURES_SEEN, tabId: 12, requestIds: [requestId] }]);

  const finished = await createStateHarness({ builds: [photoBuild] });
  finished.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, {
    requestId: 'req-again', url: STATE_PHOTO.url, ok: false, error: 'HTTP 403'
  });
  assert.equal(finished.seen().length, 1);
});

test('a truncated batch file keeps its warning on its card and is counted in the summary', async () => {
  const { controller, card, receive, banner, sent } = await createStateHarness({
    respond: (msg) => (msg.type === MESSAGE_TYPES.START_BATCH_QUEUE
      ? { ok: true, running: true, total: 2, completed: 0 }
      : null)
  });
  await controller.executeBatchDownloads(controller.state.items);
  const [first, second] = sent.find((msg) => msg.type === MESSAGE_TYPES.START_BATCH_QUEUE).items;
  const progress = (extra) => receive(MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, {
    running: true, total: 2, completed: 0, startedCount: 0, failedCount: 0, cancelledCount: 0, partialCount: 0, ...extra
  });
  progress({ activeRequestId: first.requestId });
  receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, {
    requestId: first.requestId, url: first.url, ok: true, segmentsTruncated: true
  });
  const note = `popup_status_stream_truncated:${LIMITS.MAX_DASH_TIMELINE_SEGMENTS}`;
  progress({ completed: 1, startedCount: 1, partialCount: 1, activeRequestId: second.requestId });
  assert.equal(card(first.url).progressEl.textContent, note);
  assert.equal(card(first.url).progressEl.className, 'progress-line is-warning');
  receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, { requestId: first.requestId, state: 'complete' });
  assert.equal(card(first.url).progressEl.textContent, note);

  progress({ completed: 2, startedCount: 1, partialCount: 1, cancelledCount: 1, running: false });
  assert.equal(card(second.url).progressEl.classList.contains('hidden'), true);
  assert.equal(banner(),
    'popup_status_batch_started_one, popup_status_batch_cancelled_one. popup_status_batch_incomplete_one');
  assert.equal(controller.els.statusBanner.classList.contains('banner-warning'), true);
});

test('a popup reopened during a batch writes its summary from the counters', async () => {
  const { receive, banner } = await createStateHarness({
    queue: { running: true, total: 3, completed: 1, startedCount: 1 }
  });
  receive(MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, {
    running: false, total: 3, completed: 3, startedCount: 2, failedCount: 0, cancelledCount: 1, partialCount: 1
  });
  assert.equal(banner(),
    'popup_status_batch_started_other:2, popup_status_batch_cancelled_one. popup_status_batch_incomplete_one');
});

test('a ZIP holds a recoloured SVG in its new colours', async () => {
  const icon = { url: 'https://cdn.example.com/icons.svg', type: 'image', ext: 'svg', svgSymbolId: 'star' };
  const { controller, card, sent } = await createStateHarness({ items: [icon] });
  card(icon.url).recoloredSvgUrl = 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E';
  await controller.executeBatchZip(controller.state.items);
  const [zipped] = sent.find((msg) => msg.type === MESSAGE_TYPES.EXPORT_BATCH_ZIP).payload.items;
  assert.equal(zipped.url, card(icon.url).recoloredSvgUrl);
  assert.equal(zipped.symbolId, '');
});

test('the lightbox reports the progress and failure of its own download', async () => {
  let answer = null;
  const { controller, card, receive } = await createStateHarness({
    respond: (msg) => (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA
      ? new Promise((resolve) => { answer = resolve; })
      : null)
  });
  const entry = card(STATE_PHOTO.url);
  controller.openLightbox(entry);
  const running = controller.triggerDownload(entry, entry.item.url, '', { convertTo: 'png' });
  const lightboxStatus = () => controller.els.lightboxStatus;
  assert.equal(lightboxStatus().textContent, 'popup_status_preparing');
  receive(MESSAGE_TYPES.DOWNLOAD_PROGRESS, {
    requestId: entry.activeRequestId, url: entry.item.url, done: 1, total: 4
  });
  assert.equal(lightboxStatus().textContent, 'popup_status_hls_segments:1,4');
  answer({ ok: false, error: 'HTTP 403' });
  await running;
  assert.equal(lightboxStatus().textContent, 'popup_error_http_status:403');
  assert.equal(lightboxStatus().classList.contains('is-error'), true);
});

const PHOTO_FAILURE = { requestId: 'f1', url: STATE_PHOTO.url, name: 'photo.jpg', error: 'DOWNLOAD_FORBIDDEN' };

/** A popup whose media answers are released by the test, one by one, after the opening load. */
async function createLoadHarness() {
  let tabId = 12;
  const pending = [];
  let held = false;
  const harness = await createStateHarness({
    activeTab: () => tabId,
    media: (msg, answer) => (held
      ? new Promise((resolve) => {
        pending.push((recentFailures) => resolve({ ...answer, recentFailures }));
      })
      : answer)
  });
  held = true;
  const start = async () => {
    const done = harness.controller.loadActiveTabMedia({ showLoading: false });
    await new Promise((resolve) => setImmediate(resolve));
    return { done, answer: pending.at(-1) };
  };
  const errorShown = () => {
    const { progressEl } = harness.card(STATE_PHOTO.url);
    return !progressEl.classList.contains('hidden') && progressEl.textContent === 'popup_error_download_forbidden';
  };
  const switchTo = (id) => {
    tabId = id;
  };
  return { ...harness, start, errorShown, switchTo };
}

test('a failure carried by a superseded load is shown by the load that replaces it', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { start, errorShown } = await createLoadHarness();
    const loads = [await start(), await start()];
    for (const index of order) {
      loads[index].answer(index === 0 ? [PHOTO_FAILURE] : []);
      await loads[index].done;
    }
    assert.equal(errorShown(), true, `answers in the order ${order}`);
  }
});

test('a failure of one tab is never shown on another, and waits for its own', async () => {
  const { start, errorShown, switchTo, banner } = await createLoadHarness();
  const first = await start();
  switchTo(13);
  const second = await start();
  first.answer([PHOTO_FAILURE]);
  await first.done;
  second.answer([]);
  await second.done;
  assert.equal(errorShown(), false);
  assert.equal(banner(), '');

  switchTo(12);
  const back = await start();
  back.answer([]);
  await back.done;
  assert.equal(errorShown(), true);

  // Both tabs list the file: the card they share drops the error on the other one.
  switchTo(13);
  const again = await start();
  again.answer([]);
  await again.done;
  assert.equal(errorShown(), false);
});

test('a failure received before a later step throws is shown by the next load', async () => {
  const { controller, start, errorShown } = await createLoadHarness();
  const failing = await start();
  const { classList } = controller.els.hintBanner;
  const add = classList.add;
  classList.add = () => {
    classList.add = add;
    throw new Error('RENDER');
  };
  failing.answer([PHOTO_FAILURE]);
  await failing.done;
  const next = await start();
  next.answer([]);
  await next.done;
  assert.equal(errorShown(), true);
});

test('failures of a private window have no name and are each counted', async () => {
  const unnamed = (requestId) => ({ requestId, url: '', name: '', error: 'X' });
  const { controller, banner, start } = await createLoadHarness();
  const first = await start();
  first.answer([unnamed('p1'), unnamed('p2'), unnamed('p3')]);
  await first.done;
  assert.equal(banner(), 'popup_status_recent_failures_other:3');

  controller.els.statusBanner.textContent = '';
  const later = await start();
  later.answer([unnamed('p4')]);
  await later.done;
  assert.equal(banner(), 'popup_status_recent_failures_one');
});

const STREAM_ITEM = {
  url: 'https://cdn.example.com/master.m3u8', type: 'stream', isStream: true, source: 'network', suggestedFilename: 'show.mp4'
};
const STREAM_FAILURE = { requestId: 's1', url: STREAM_ITEM.url, name: 'show.mp4', error: 'HTTP 403' };
const STREAM_REASON = 'popup_error_http_status:403';

/** A popup on one stream, whose inspection answers when the test says so. */
async function createStreamHarness({ recentFailures } = {}) {
  let answer = null;
  const harness = await createStateHarness({
    items: [STREAM_ITEM],
    recentFailures,
    respond: (msg) => (msg.type === MESSAGE_TYPES.INSPECT_HLS
      ? new Promise((resolve) => { answer = resolve; })
      : null)
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const inspect = async (variant = {}) => {
    await settle();
    answer({ ok: true, variants: [{ url: STREAM_ITEM.url, ...variant }] });
    await settle();
  };
  const entry = harness.card(STREAM_ITEM.url);
  const line = () => (entry.progressEl.classList.contains('hidden') ? '' : entry.progressEl.textContent);
  return { ...harness, entry, inspect, line };
}

const OVER_CAP = { estimatedBytes: LIMITS.MAX_HLS_BUFFER_BYTES + 1 };
const capWarning = `popup_warning_exceeds_limit:${Math.round(LIMITS.MAX_HLS_BUFFER_BYTES / UNIT_CONVERSIONS.BYTES_PER_MB)}`;

test('a kept failure survives the inspection of its stream', async () => {
  const { inspect, line } = await createStreamHarness({ recentFailures: [STREAM_FAILURE] });
  await inspect();
  assert.equal(line(), STREAM_REASON);
});

test('a failure arriving after the inspection stays through a silent refresh', async () => {
  let failures;
  let answer = null;
  const { controller, card } = await createStateHarness({
    items: [STREAM_ITEM],
    media: (msg, response) => ({ ...response, recentFailures: failures }),
    respond: (msg) => (msg.type === MESSAGE_TYPES.INSPECT_HLS
      ? new Promise((resolve) => { answer = resolve; })
      : null)
  });
  await new Promise((resolve) => setImmediate(resolve));
  answer({ ok: true, variants: [{ url: STREAM_ITEM.url, ...OVER_CAP }] });
  await new Promise((resolve) => setImmediate(resolve));
  failures = [STREAM_FAILURE];
  await controller.loadActiveTabMedia({ showLoading: false });
  assert.equal(card(STREAM_ITEM.url).progressEl.textContent, STREAM_REASON);
  // Picking another quality redraws the size warning, which must not take the line.
  await card(STREAM_ITEM.url).qualitySelect.dispatchEvent({ type: 'change' });
  assert.equal(card(STREAM_ITEM.url).progressEl.textContent, STREAM_REASON);
  failures = [];
  await controller.loadActiveTabMedia({ showLoading: false });
  assert.equal(card(STREAM_ITEM.url).progressEl.textContent, STREAM_REASON);
});

test('a failure comes before the size warning of a stream, which returns with the next attempt', async () => {
  const { controller, entry, inspect, line } = await createStreamHarness({ recentFailures: [STREAM_FAILURE] });
  await inspect(OVER_CAP);
  assert.equal(line(), STREAM_REASON);
  await controller.loadActiveTabMedia({ showLoading: false });
  assert.equal(line(), STREAM_REASON);

  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_PROGRESS, requestId: 'req-new', url: STREAM_ITEM.url, done: 1, total: 4
  });
  assert.equal(line(), 'popup_status_hls_segments:1,4');
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_FINISHED, requestId: 'req-new', url: STREAM_ITEM.url, ok: true
  });
  assert.equal(line(), capWarning);
  assert.equal(entry.showingOutcome, false);
});

test('the state of a followed download survives the inspection and a later refresh of an oversized stream', async () => {
  const { controller, entry, inspect, line } = await createStreamHarness();
  await controller.triggerDownload(entry, STREAM_ITEM.url);
  await inspect(OVER_CAP);
  assert.equal(line(), 'popup_card_state_in_progress');
  await controller.loadActiveTabMedia({ showLoading: false });
  assert.equal(line(), 'popup_card_state_in_progress');
});

const seenIds = (harness) => harness.seen().flatMap((msg) => msg.requestIds || []);

test('only the failure the popup could put on screen is reported as seen', async () => {
  const hidden = await createStateHarness();
  hidden.card(STATE_PHOTO.url).card.classList.add('hidden');
  hidden.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, {
    requestId: 'req-x', url: STATE_PHOTO.url, ok: false, error: 'HTTP 403'
  });
  assert.equal(hidden.banner(), 'popup_status_download_failed_named:photo.jpg,popup_error_http_status:403');
  assert.deepEqual(seenIds(hidden), ['req-x']);

  const unknown = await createStateHarness();
  unknown.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, {
    requestId: 'req-y', url: 'https://cdn.example.com/elsewhere.mp4', ok: false, error: 'HTTP 403'
  });
  unknown.receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, { requestId: 'req-z', state: 'interrupted', error: 'X' });
  assert.equal(unknown.banner(), '');
  assert.deepEqual(unknown.seen(), []);
});

test('a ZIP or tab capture failure shown in the banner is reported as seen', async () => {
  const refuse = (type) => (msg) => (msg.type === type ? { ok: false, error: 'HTTP 403' } : null);
  const requestOf = (harness, type) => harness.sent.find((msg) => msg.type === type).payload.requestId;

  const zip = await createStateHarness({ respond: refuse(MESSAGE_TYPES.EXPORT_BATCH_ZIP) });
  await zip.controller.executeBatchZip(zip.controller.state.items);
  assert.deepEqual(seenIds(zip), [requestOf(zip, MESSAGE_TYPES.EXPORT_BATCH_ZIP)]);

  const capture = await createStateHarness({ respond: refuse(MESSAGE_TYPES.START_TAB_CAPTURE) });
  await capture.controller.toggleTabCapture();
  assert.deepEqual(seenIds(capture), [requestOf(capture, MESSAGE_TYPES.START_TAB_CAPTURE)]);

  const requestId = 'cap_reopened';
  const reopened = await createStateHarness({ builds: [{ requestId, isTabCapture: true, done: 1, total: 0 }] });
  reopened.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, { requestId, ok: false, error: 'HTTP 403' });
  assert.equal(reopened.banner(), STREAM_REASON);
  assert.deepEqual(seenIds(reopened), [requestId]);
});

test('a kept failure does not come back once the same address succeeded elsewhere', async () => {
  const { controller, card, receive } = await createStateHarness({ recentFailures: [PHOTO_FAILURE] });
  receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, { requestId: 'retry_1', url: STATE_PHOTO.url, ok: true });
  await controller.loadActiveTabMedia({ showLoading: false });
  controller.renderList();
  assert.notEqual(card(STATE_PHOTO.url).progressEl.textContent, 'popup_error_download_forbidden');
  assert.equal(controller.state.recentFailures.size, 0);

  // An archive names the address of its first file, which it did not download on its own.
  const zipped = await createStateHarness({ recentFailures: [PHOTO_FAILURE] });
  zipped.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, { requestId: 'zip_1', url: STATE_PHOTO.url, ok: true });
  assert.equal(zipped.controller.state.recentFailures.size, 1);
});

test('a batch file without a card that is refused late is reported as seen with the summary', async () => {
  const { controller, receive, sent, seen } = await createStateHarness({
    renderPageSize: 1,
    respond: (msg) => (msg.type === MESSAGE_TYPES.START_BATCH_QUEUE
      ? { ok: true, running: true, total: 2, completed: 0 }
      : null)
  });
  await controller.executeBatchDownloads(controller.state.items);
  const [first, second] = sent.find((msg) => msg.type === MESSAGE_TYPES.START_BATCH_QUEUE).items;
  const progress = (extra) => receive(MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, {
    running: true, total: 2, completed: 0, startedCount: 0, failedCount: 0, ...extra
  });
  progress({ activeRequestId: first.requestId });
  progress({ completed: 1, startedCount: 1, activeRequestId: second.requestId });
  progress({ completed: 2, startedCount: 2, running: false });
  assert.equal(seen().length, 0);
  receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, {
    requestId: second.requestId, state: 'interrupted', error: 'DOWNLOAD_FORBIDDEN'
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(seen().some((msg) => msg.requestIds && msg.requestIds.includes(second.requestId)));
});

test('the lightbox live region is written only when its text changes, at the announced steps', async () => {
  const { controller, card, receive } = await createStateHarness({ builds: [photoBuild] });
  controller.openLightbox(card(STATE_PHOTO.url));
  const region = controller.els.lightboxStatus;
  let text = region.textContent;
  const writes = [];
  Object.defineProperty(region, 'textContent', {
    get: () => text,
    set: (value) => {
      text = value;
      writes.push(value);
    }
  });
  const tick = (done) => receive(MESSAGE_TYPES.DOWNLOAD_PROGRESS, {
    requestId: 'req-again', url: STATE_PHOTO.url, done, total: 100
  });
  tick(1);
  tick(1);
  tick(2);
  assert.equal(writes.length, 1);
  tick(50);
  assert.equal(writes.length, 2);
});

test('a batch file without a card can fail, resume and fail again in a reopened popup', async () => {
  const requestId = 'batch_1';
  const { receive } = await createStateHarness({
    renderPageSize: 1, queue: { running: true, total: 2, completed: 0 }
  });
  receive(MESSAGE_TYPES.DOWNLOAD_PROGRESS, { requestId, url: STATE_CLIP.url, done: 1, total: 4 });
  const change = (state, error) => receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, { requestId, state, error });
  change('interrupted', 'DOWNLOAD_FORBIDDEN');
  change('in_progress');
  assert.doesNotThrow(() => change('interrupted', 'DOWNLOAD_FORBIDDEN'));
});

test('a new quality choice after a completed download brings the size warning back', async () => {
  const { controller, entry, inspect, line } = await createStreamHarness();
  await inspect(OVER_CAP);
  await controller.triggerDownload(entry, STREAM_ITEM.url);
  controller.handleRuntimeMessage({ type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, requestId: entry.trackedRequestId, state: 'complete' });
  assert.equal(line(), 'popup_card_state_done');
  await entry.qualitySelect.dispatchEvent({ type: 'change' });
  assert.equal(line(), capWarning);
});

test('a popup page nobody is looking at does not report a failure as seen', async () => {
  const harness = await createStateHarness({ visibility: 'hidden' });
  harness.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, {
    requestId: 'req-x', url: STATE_PHOTO.url, ok: false, error: 'HTTP 403'
  });
  assert.deepEqual(harness.seen(), []);
});

const LOST_ARCHIVE = { requestId: 'z1', url: '', name: 'a.zip', error: 'X' };
const LOST_UNNAMED = { requestId: 'p1', url: '', name: '', error: 'X' };

test('a kept failure held back by a running batch is shown when the batch ends, then acknowledged', async () => {
  const harness = await createStateHarness({
    recentFailures: [LOST_ARCHIVE], queue: { running: true, total: 2, completed: 1, startedCount: 1 }
  });
  assert.deepEqual(harness.seen(), []);
  harness.receive(MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, {
    running: false, total: 2, completed: 2, startedCount: 2, failedCount: 0, cancelledCount: 0, partialCount: 0
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.banner(), 'popup_status_download_started popup_status_recent_failures_named_one:a.zip');
  assert.deepEqual(seenIds(harness), ['z1']);
});

test('a kept failure held back by a tab capture is shown when the capture ends', async () => {
  const harness = await createStateHarness({
    recentFailures: [LOST_ARCHIVE], builds: [{ requestId: 'cap_1', isTabCapture: true, done: 1, total: 0 }]
  });
  assert.deepEqual(harness.seen(), []);
  harness.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, { requestId: 'cap_1', ok: true });
  assert.equal(harness.banner(), 'popup_status_download_started popup_status_recent_failures_named_one:a.zip');
  assert.deepEqual(seenIds(harness), ['z1']);
});

test('a page in the background acknowledges kept failures only once it is looked at', async () => {
  const harness = await createStateHarness({
    recentFailures: [PHOTO_FAILURE, LOST_ARCHIVE], visibility: 'hidden'
  });
  assert.deepEqual(harness.seen(), []);
  harness.lookAt();
  assert.equal(harness.banner(), 'popup_status_recent_failures_named_one:a.zip');
  assert.deepEqual(seenIds(harness).sort(), ['f1', 'z1']);
});

test('a kept failure whose card is filtered out is told in the banner', async () => {
  const harness = await createStateHarness({
    renderPageSize: 1,
    recentFailures: [{ requestId: 'f9', url: STATE_CLIP.url, name: 'clip.mp4', error: 'X' }]
  });
  assert.equal(harness.banner(), 'popup_status_recent_failures_named_one:clip.mp4');
  assert.deepEqual(seenIds(harness), ['f9']);
});

test('a failure without a name or a card is told by its reason and acknowledged', async () => {
  const icon = { url: 'https://cdn.example.com/secret.jpg', type: 'image', source: 'dom' };
  const harness = await createStateHarness({
    items: [icon], builds: [{ requestId: 'req-private', url: icon.url }], incognito: true
  });
  harness.card(icon.url).card.classList.add('hidden');
  harness.receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, {
    requestId: 'req-private', state: 'interrupted', error: 'HTTP 403'
  });
  assert.equal(harness.banner(), 'popup_error_http_status:403');
  assert.deepEqual(seenIds(harness), ['req-private']);
});

test('a refresh neither repeats nor recounts a failure whose acknowledgement is on its way', async () => {
  let release = () => {};
  let failures = [LOST_ARCHIVE, LOST_UNNAMED];
  const harness = await createStateHarness({
    media: (msg, answer) => ({ ...answer, recentFailures: failures }),
    respond: (msg) => (msg.type === MESSAGE_TYPES.FAILURES_SEEN
      ? new Promise((resolve) => { release = resolve; })
      : null)
  });
  assert.equal(harness.banner(), 'popup_status_recent_failures_named_other:2,a.zip');
  assert.equal(harness.seen().length, 1);
  release({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));

  // Another private failure is shown, and the list asked again while that is still being told.
  failures = [{ ...LOST_UNNAMED, requestId: 'p2' }];
  await harness.controller.loadActiveTabMedia({ showLoading: false });
  assert.equal(harness.banner(), 'popup_status_recent_failures_one');
  failures = [LOST_ARCHIVE];
  harness.controller.els.statusBanner.textContent = '';
  await harness.controller.loadActiveTabMedia({ showLoading: false });
  assert.equal(harness.banner(), '');
  assert.equal(harness.seen().length, 2);
  release({ ok: true });
});

test('a list asked before an acknowledgement does not show its failure a second time', async () => {
  const unnamed = { requestId: 'p1', url: '', name: '', error: 'X' };
  const { banner, start, seen } = await createLoadHarness();
  const slow = await start();
  const fast = await start();
  slow.answer([{ ...unnamed }]);
  await slow.done;
  fast.answer([{ ...unnamed }]);
  await fast.done;
  assert.equal(banner(), 'popup_status_recent_failures_one');
  assert.equal(seen().length, 1);
});

const pastRefreshDebounce = () => new Promise((resolve) => setTimeout(resolve, LIMITS.MEDIA_UPDATE_DEBOUNCE_MS + 100));

test('the notice that follows a cleared list keeps the failure the reload just showed', async () => {
  let failures = [];
  const harness = await createStateHarness({
    media: (msg, answer) => ({ ...answer, recentFailures: failures })
  });
  failures = [LOST_ARCHIVE];
  await harness.controller.els.clearBtn.dispatchEvent({ type: 'click' });
  await harness.controller.els.clearBtn.dispatchEvent({ type: 'click' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.banner(), 'popup_status_cleared popup_status_recent_failures_named_one:a.zip');
  assert.deepEqual(seenIds(harness), ['z1']);
});

test('a live failure the popup knows nothing about is read again and shown', async () => {
  for (const tell of [
    (harness) => harness.receive(MESSAGE_TYPES.DOWNLOAD_FINISHED, {
      requestId: 'z1', url: 'https://cdn.example.com/elsewhere.jpg', ok: false, error: 'X'
    }),
    (harness) => harness.receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, {
      requestId: 'z1', state: 'interrupted', error: 'X'
    })
  ]) {
    let failures = [];
    const harness = await createStateHarness({
      media: (msg, answer) => ({ ...answer, recentFailures: failures })
    });
    failures = [LOST_ARCHIVE];
    tell(harness);
    await pastRefreshDebounce();
    assert.equal(harness.banner(), 'popup_status_recent_failures_named_one:a.zip');
    assert.deepEqual(seenIds(harness), ['z1']);
  }
});

test('a page looked at again reads the failures it never acknowledged', async () => {
  let failures = [];
  const harness = await createStateHarness({
    visibility: 'hidden', media: (msg, answer) => ({ ...answer, recentFailures: failures })
  });
  failures = [LOST_ARCHIVE];
  harness.lookAt();
  await pastRefreshDebounce();
  assert.equal(harness.banner(), 'popup_status_recent_failures_named_one:a.zip');
  assert.deepEqual(seenIds(harness), ['z1']);
});

const settleAll = () => new Promise((resolve) => setImmediate(resolve));

test('every download started from the list of a private tab says it is private', async () => {
  const { controller, card, sent } = await createStateHarness({
    media: (msg, answer) => ({ ...answer, privateOrigin: true })
  });
  await controller.triggerDownload(card(STATE_PHOTO.url), STATE_PHOTO.url);
  await controller.executeBatchZip(controller.state.items);
  await controller.executeBatchDownloads(controller.state.items);
  await controller.toggleTabCapture();
  const payloadOf = (type) => sent.find((msg) => msg.type === type).payload;
  assert.equal(payloadOf(MESSAGE_TYPES.DOWNLOAD_MEDIA).privateOrigin, true);
  assert.equal(payloadOf(MESSAGE_TYPES.EXPORT_BATCH_ZIP).privateOrigin, true);
  assert.equal(payloadOf(MESSAGE_TYPES.START_TAB_CAPTURE).privateOrigin, true);
  const batch = sent.find((msg) => msg.type === MESSAGE_TYPES.START_BATCH_QUEUE).items;
  assert.deepEqual(batch.map((item) => item.privateOrigin), [true, true]);
});

test('a card that says done shows a newer failure started elsewhere, not an older one', async () => {
  for (const [requestId, expected] of [
    ['dl_9999999999999_x', 'popup_error_download_forbidden'],
    ['dl_1000000000000_x', 'popup_card_state_done']
  ]) {
    let failures = [];
    const { controller, card, receive } = await createStateHarness({
      media: (msg, answer) => ({ ...answer, recentFailures: failures })
    });
    const entry = card(STATE_PHOTO.url);
    await controller.triggerDownload(entry, STATE_PHOTO.url);
    receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, { requestId: entry.trackedRequestId, state: 'complete' });
    failures = [{ ...PHOTO_FAILURE, requestId }];
    await controller.loadActiveTabMedia({ showLoading: false });
    assert.equal(entry.progressEl.textContent, expected, requestId);
  }
});

test('a resumed download that fails again is acknowledged again', async () => {
  const { receive, seen } = await createStateHarness({ builds: [photoBuild] });
  const change = (state, error) => receive(MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, { requestId: 'req-again', state, error });
  change('interrupted', 'DOWNLOAD_FORBIDDEN');
  change('in_progress');
  change('interrupted', 'DOWNLOAD_FORBIDDEN');
  assert.equal(seen().length, 2);
});

test('a failure is acknowledged to its own tab, whatever tab is shown', async () => {
  let tabId = 12;
  let answer = null;
  const { controller, card, seen } = await createStateHarness({
    activeTab: () => tabId,
    respond: (msg) => (msg.type === MESSAGE_TYPES.DOWNLOAD_MEDIA
      ? new Promise((resolve) => { answer = resolve; })
      : null)
  });
  const running = controller.triggerDownload(card(STATE_PHOTO.url), STATE_PHOTO.url);
  await settleAll();
  tabId = 13;
  await controller.loadActiveTabMedia({ showLoading: false });
  answer({ ok: false, error: 'HTTP 403' });
  await running;
  assert.deepEqual(seen().map((msg) => msg.tabId), [12]);
});

test('more failures than a message takes are acknowledged in groups', async () => {
  const items = Array.from({ length: LIMITS.MAX_TAB_FAILURES + 2 }, (_, i) => (
    { url: `https://cdn.example.com/${i}.jpg`, type: 'image', source: 'dom' }
  ));
  const { controller, sent, receive, seen } = await createStateHarness({
    items,
    // Files without a card wait for the summary, which then acknowledges them all at once.
    renderPageSize: 1,
    respond: (msg) => (msg.type === MESSAGE_TYPES.START_BATCH_QUEUE
      ? { ok: true, running: true, total: items.length, completed: 0 }
      : null)
  });
  await controller.executeBatchDownloads(controller.state.items);
  const queued = sent.find((msg) => msg.type === MESSAGE_TYPES.START_BATCH_QUEUE).items;
  const progress = (extra) => receive(MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, {
    running: true, total: items.length, startedCount: 0, lastError: 'DOWNLOAD_FORBIDDEN', ...extra
  });
  queued.forEach((item, i) => progress({ activeRequestId: item.requestId, completed: i, failedCount: i }));
  progress({ running: false, completed: items.length, failedCount: items.length });
  const groups = seen().map((msg) => msg.requestIds.length);
  assert.ok(groups.every((size) => size <= LIMITS.MAX_TAB_FAILURES), String(groups));
  assert.equal(new Set(seenIds({ seen })).size, items.length);
});

test('the failures of a tab now on a restricted page are shown', async () => {
  const harness = await createStateHarness({
    media: () => ({ ok: false, error: 'RESTRICTED_PAGE', recentFailures: [LOST_ARCHIVE] })
  });
  assert.ok(harness.banner().endsWith('popup_status_recent_failures_named_one:a.zip'), harness.banner());
  assert.deepEqual(seenIds(harness), ['z1']);
});

test('a batch summary written on a hidden page is kept beside the failure held back', async () => {
  const harness = await createStateHarness({
    visibility: 'hidden',
    recentFailures: [LOST_ARCHIVE],
    queue: { running: true, total: 2, completed: 1, startedCount: 1 }
  });
  harness.receive(MESSAGE_TYPES.BATCH_QUEUE_PROGRESS, {
    running: false, total: 2, completed: 2, startedCount: 2, failedCount: 0, cancelledCount: 0, partialCount: 0
  });
  await settleAll();
  harness.lookAt();
  await pastRefreshDebounce();
  assert.equal(harness.banner(), 'popup_status_download_started popup_status_recent_failures_named_one:a.zip');
});

const SAVED_AT = '2026-10-01T10:00:00.000Z';

function savedItem(url) {
  return { url, state: 'complete', incognito: false, endTime: SAVED_AT };
}

async function createDownloadedHarness({ downloads = [], history = [], stored = {}, privateOrigin = false, search, meta = {} } = {}) {
  const doc = createFakePopupDocument();
  const reads = { search: 0, history: 0 };
  const saved = { downloads, history, stored, privateOrigin };
  const items = [
    { url: 'https://cdn.example.com/a.jpg', type: 'image', ext: 'jpg', source: 'dom', suggestedFilename: 'a.jpg' },
    { url: 'https://cdn.example.com/b.jpg', type: 'image', ext: 'jpg', source: 'dom', suggestedFilename: 'b.jpg' },
    ...Object.keys(meta).map((url) => ({ url, type: 'stream', isStream: true, source: 'network', suggestedFilename: 's.mp4' }))
  ];
  const controller = createPopupController({
    documentRef: doc,
    windowRef: { addEventListener: () => {} },
    chromeApi: {
      tabs: { query: async () => [{ id: 5, url: 'https://example.com/' }] },
      downloads: {
        search: async () => {
          reads.search += 1;
          return search ? search() : saved.downloads;
        }
      },
      runtime: {
        sendMessage: async (msg) => {
          if (msg.type === MESSAGE_TYPES.GET_MEDIA_FOR_TAB) {
            return { ok: true, items, privateOrigin: saved.privateOrigin };
          }
          if (msg.type === MESSAGE_TYPES.GET_DOWNLOAD_HISTORY) {
            reads.history += 1;
            return { ok: true, history: saved.history };
          }
          if (msg.type === MESSAGE_TYPES.INSPECT_HLS) {
            return { ok: true, streamFormat: 'hls', encrypted: false, variants: [], ...meta[msg.url] };
          }
          return { ok: true };
        }
      },
      storage: {
        local: {
          get: async (keys) => Object.fromEntries(
            [keys].flat().filter((key) => key in saved.stored).map((key) => [key, saved.stored[key]])
          ),
          set: async (values) => Object.assign(saved.stored, values)
        }
      }
    },
    loadSettingsFn: async () => ({ ...DEFAULT_SETTINGS }),
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    getUiLanguageFn: () => 'en',
    applyTranslationsFn: () => {}
  });
  await controller.init();
  await settle();
  const card = (url) => controller.state.cardsByUrl.get(url);
  const mark = (url) => card(url).badgesEl.children.find((c) => c.classList.contains('badge-downloaded'));
  return { controller, reads, saved, card, mark };
}

const A_URL = 'https://cdn.example.com/a.jpg';
const B_URL = 'https://cdn.example.com/b.jpg';

test('a card whose file was downloaded before says so, with the date, and keeps its button', async () => {
  const { mark, card, reads } = await createDownloadedHarness({ downloads: [savedItem(A_URL)] });
  const badge = mark(A_URL);
  const fullText = `popup_badge_downloaded_on:${new Date(SAVED_AT).toLocaleDateString('en')}`;
  assert.equal(badge.title, fullText);
  assert.deepEqual(badge.children.map((c) => c.textContent), ['popup_badge_downloaded', fullText]);
  assert.equal(badge.children[0].getAttribute('aria-hidden'), 'true');
  assert.equal(badge.children[1].className, 'visually-hidden');
  assert.ok(!mark(B_URL));
  assert.equal(card(A_URL).downloadBtn.disabled, false);
  assert.deepEqual(reads, { search: 1, history: 1 });
});

test('a private list marks nothing and reads nothing', async () => {
  const { mark, reads } = await createDownloadedHarness({ downloads: [savedItem(A_URL)], privateOrigin: true });
  assert.ok(!mark(A_URL));
  assert.deepEqual(reads, { search: 0, history: 0 });
});

test('the list shows without waiting for what was downloaded', async () => {
  const { mark, card } = await createDownloadedHarness({ search: () => new Promise(() => {}) });
  assert.ok(card(A_URL));
  assert.ok(!mark(A_URL));
});

test('a stream is marked once it is known not to be live', async () => {
  const vod = 'https://cdn.example.com/vod.m3u8';
  const live = 'https://cdn.example.com/live.m3u8';
  const { mark, card } = await createDownloadedHarness({
    meta: { [vod]: {}, [live]: { isDynamic: true } },
    history: [vod, live].map((url) => ({ url, state: 'complete', timestamp: 1000 }))
  });
  assert.equal(card(live).item.canRecordLive, true);
  assert.ok(!mark(live));
  assert.ok(mark(vod));
});

test('a completed download marks its card while the popup is open', async () => {
  const { controller, mark, saved } = await createDownloadedHarness();
  assert.ok(!mark(A_URL));
  saved.downloads = [savedItem(A_URL)];
  controller.handleRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED, requestId: 'dl_other', state: 'complete'
  });
  await new Promise((resolve) => setTimeout(resolve, LIMITS.MEDIA_UPDATE_DEBOUNCE_MS + 50));
  assert.ok(mark(A_URL));
});

test('clearing the history removes the marks and older downloads stay unmarked', async () => {
  const first = await createDownloadedHarness({ downloads: [savedItem(A_URL)] });
  assert.ok(first.mark(A_URL));
  const { els } = first.controller;
  await els.historyClearBtn.dispatchEvent({ type: 'click' });
  await els.historyClearBtn.dispatchEvent({ type: 'click' });
  await settle();
  assert.ok(!first.mark(A_URL));
  assert.ok(first.saved.stored[STORAGE_KEYS.DOWNLOADED_CLEARED_AT] > Date.parse(SAVED_AT));

  const next = await createDownloadedHarness({ downloads: [savedItem(A_URL)], stored: first.saved.stored });
  assert.ok(!next.mark(A_URL));
});

test('a tab that turns private after its marks were loaded shows none', async () => {
  const { controller, mark, saved } = await createDownloadedHarness({ downloads: [savedItem(A_URL)] });
  assert.ok(mark(A_URL));
  saved.privateOrigin = true;
  await controller.loadActiveTabMedia();
  await settle();
  assert.ok(!mark(A_URL));
});

test('the late answer of an older read of what was downloaded is ignored', async () => {
  const pending = [];
  const { controller, mark } = await createDownloadedHarness({
    search: () => new Promise((resolve) => pending.push(resolve))
  });
  await controller.loadActiveTabMedia();
  await settle();
  assert.equal(pending.length, 2);
  pending[1]([savedItem(B_URL)]);
  await settle();
  pending[0]([savedItem(A_URL)]);
  await settle();
  assert.ok(mark(B_URL));
  assert.ok(!mark(A_URL));
});
