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
import { LIMITS, MESSAGE_TYPES } from '../src/config/constants.js';
import { createPackController } from '../src/popup/pack_controller.js';

function createFakeElement(tag) {
  const classes = new Set();
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    title: '',
    placeholder: '',
    children: [],
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) {
          classes.add(name);
          return true;
        }
        classes.delete(name);
        return false;
      },
      contains: (name) => classes.has(name)
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    appendChild: (child) => {
      el.children.push(child);
      return child;
    },
    replaceChildren: (...nodes) => {
      el.children = [...nodes];
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) {
        listeners.set(ev, []);
      }
      listeners.get(ev).push(fn);
    },
    dispatchEvent: async (event) => {
      for (const fn of listeners.get(event.type) || []) {
        await fn(event);
      }
    }
  };
  return el;
}

test('createPackController persists trim inputs, confirms clear, and supports cancellable export', async () => {
  const sent = [];
  let resolveExport;
  const doc = { createElement: (tag) => createFakeElement(tag) };
  const els = {
    packDrawer: createFakeElement('section'),
    packToggleBtn: createFakeElement('button'),
    packCountBadge: createFakeElement('span'),
    packList: createFakeElement('ul'),
    packEmpty: createFakeElement('p'),
    packExportBtn: createFakeElement('button'),
    packClearBtn: createFakeElement('button'),
    packPresetSelect: createFakeElement('select'),
    packNameInput: createFakeElement('input'),
    packFitSelect: createFakeElement('select'),
    packWastickersCheckbox: createFakeElement('input'),
    packWastickersLabel: createFakeElement('label'),
    packUseCompanionCheckbox: createFakeElement('input'),
    packUseCompanionLabel: createFakeElement('label')
  };
  els.packDrawer.classList.add('hidden');
  els.packPresetSelect.value = 'whatsapp_sticker';
  els.packFitSelect.value = 'contain';
  els.packExportBtn.textContent = 'Export';
  els.packClearBtn.textContent = 'Clear';

  const banners = [];
  const ctrl = createPackController({
    doc,
    els,
    translateFn: (k) => k,
    sendMessage: (msg) => {
      sent.push(msg);
      if (msg.type === MESSAGE_TYPES.EXPORT_STICKER_PACK) {
        return new Promise((resolve) => {
          resolveExport = resolve;
        });
      }
      if (msg.type === MESSAGE_TYPES.CLEAR_STICKER_PACK) {
        return Promise.resolve({ ok: true, items: [] });
      }
      return Promise.resolve({ ok: true, items: [] });
    },
    setStatusBanner: (text, isErr) => banners.push({ text, isErr: Boolean(isErr) })
  });

  ctrl.renderPackItems([
    { url: 'https://cdn.example.com/clip.mp4', filename: 'clip.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 }
  ]);
  assert.equal(els.packList.children.length, 1);

  // Trim inputs have accessible aria-label and persist via UPDATE_STICKER_PACK_ITEM
  const infoDiv = els.packList.children[0].children[0];
  const trimRow = infoDiv.children[2];
  const startInput = trimRow.children[0];
  assert.equal(startInput.getAttribute('aria-label'), 'popup_pack_trim_start_named');
  startInput.value = '1.5';
  await startInput.dispatchEvent({ type: 'change' });
  const updateMsg = sent.find((m) => m.type === MESSAGE_TYPES.UPDATE_STICKER_PACK_ITEM);
  assert.ok(updateMsg);
  assert.equal(updateMsg.patch.startSec, 1.5);

  // Export sends requestId and second click cancels via CANCEL_DOWNLOAD
  const exportPromise = ctrl.exportPack();
  const exportMsg = sent.find((m) => m.type === MESSAGE_TYPES.EXPORT_STICKER_PACK);
  assert.ok(exportMsg && exportMsg.payload.requestId);
  assert.equal(els.packExportBtn.textContent, 'popup_action_cancel');

  await ctrl.exportPack();
  const cancelMsg = sent.find((m) => m.type === MESSAGE_TYPES.CANCEL_DOWNLOAD);
  assert.ok(cancelMsg);
  assert.equal(cancelMsg.requestId, exportMsg.payload.requestId);

  resolveExport({ ok: false, error: 'DOWNLOAD_CANCELLED' });
  await exportPromise;

  // Clear requires two clicks
  await ctrl.clearPack();
  assert.equal(ctrl.getItems().length, 1);
  assert.equal(els.packClearBtn.textContent, 'popup_confirm_clear_action');
  await ctrl.clearPack();
  assert.equal(ctrl.getItems().length, 0);
});

test('createPackController labels the toggle with the count and expires an armed clear', async () => {
  const doc = { createElement: (tag) => createFakeElement(tag) };
  const els = {
    packToggleBtn: createFakeElement('button'),
    packCountBadge: createFakeElement('span'),
    packList: createFakeElement('ul'),
    packEmpty: createFakeElement('p'),
    packExportBtn: createFakeElement('button'),
    packClearBtn: createFakeElement('button'),
    packPresetSelect: createFakeElement('select')
  };
  els.packClearBtn.textContent = 'Clear';
  const ctrl = createPackController({
    doc,
    els,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    sendMessage: async () => ({ ok: true, items: [] }),
    setStatusBanner: () => {}
  });

  assert.equal(els.packToggleBtn.getAttribute('aria-label') ?? 'popup_header_pack_title', 'popup_header_pack_title');
  ctrl.renderPackItems([
    { url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 },
    { url: 'https://cdn.example.com/b.mp4', filename: 'b.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 }
  ]);
  assert.equal(els.packToggleBtn.getAttribute('aria-label'), 'popup_header_pack_title_count:2');
  ctrl.renderPackItems([]);
  assert.equal(els.packToggleBtn.getAttribute('aria-label'), 'popup_header_pack_title');

  ctrl.renderPackItems([
    { url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 }
  ]);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await ctrl.clearPack();
    assert.equal(els.packClearBtn.classList.contains('btn-danger'), true);
    mock.timers.tick(LIMITS.CLEAR_CONFIRM_TIMEOUT_MS);
    assert.equal(els.packClearBtn.classList.contains('btn-danger'), false);
    assert.equal(els.packClearBtn.textContent, 'popup_pack_clear');

    await ctrl.clearPack();
    assert.equal(els.packClearBtn.classList.contains('btn-danger'), true);
    ctrl.resetClearConfirm();
    assert.equal(els.packClearBtn.classList.contains('btn-danger'), false);
  } finally {
    mock.timers.reset();
  }
});

test('createPackController labels a captured MSE row with the MSE badge and the tab hint', () => {
  const doc = { createElement: (tag) => createFakeElement(tag) };
  const els = {
    packToggleBtn: createFakeElement('button'),
    packCountBadge: createFakeElement('span'),
    packList: createFakeElement('ul'),
    packEmpty: createFakeElement('p'),
    packExportBtn: createFakeElement('button'),
    packClearBtn: createFakeElement('button'),
    packPresetSelect: createFakeElement('select')
  };
  const ctrl = createPackController({
    doc,
    els,
    translateFn: (k) => k,
    sendMessage: async () => ({ ok: true, items: [] }),
    setStatusBanner: () => {}
  });

  ctrl.renderPackItems([
    {
      url: 'mse://mse_1',
      filename: 'capture.mp4',
      type: 'video',
      ext: 'mp4',
      isMse: true,
      mseId: 'mse_1',
      tabId: 7,
      frameId: 0,
      videoMime: 'video/mp4; codecs="avc1.42E01E"',
      startSec: 0,
      durationSec: 0
    },
    { url: 'https://cdn.example.com/clip.mp4', filename: 'clip.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 }
  ]);

  const [mseRow, directRow] = els.packList.children;
  assert.equal(mseRow.title, 'popup_pack_item_mse_hint');
  assert.equal(mseRow.children[0].children[1].textContent, 'popup_badge_mse');
  // MSE captures are video, so the trim inputs stay available.
  assert.equal(mseRow.children[0].children[2].className, 'pack-trim-inputs');

  assert.equal(directRow.title, '');
  assert.equal(directRow.children[0].children[1].textContent, 'MP4');
});

function createFocusPackHarness() {
  const doc = { activeElement: null };
  const track = (el) => {
    el.focus = () => {
      doc.activeElement = el;
    };
    return el;
  };
  doc.createElement = (tag) => track(createFakeElement(tag));
  const els = {
    packDrawer: createFakeElement('section'),
    packToggleBtn: track(createFakeElement('button')),
    packCountBadge: createFakeElement('span'),
    packList: createFakeElement('ul'),
    packEmpty: createFakeElement('p'),
    packExportBtn: createFakeElement('button'),
    packClearBtn: createFakeElement('button'),
    packPresetSelect: createFakeElement('select'),
    packNameInput: createFakeElement('input'),
    packFitSelect: createFakeElement('select'),
    packWastickersCheckbox: createFakeElement('input'),
    packWastickersLabel: createFakeElement('label'),
    packUseCompanionCheckbox: createFakeElement('input'),
    packUseCompanionLabel: createFakeElement('label')
  };
  const controller = createPackController({
    doc,
    els,
    sendMessage: async () => ({ ok: true }),
    translateFn: (k) => k,
    setStatusBanner: () => {}
  });
  return { doc, els, controller };
}

const FOCUS_PACK_ITEMS = [
  { url: 'https://cdn.example.com/a.mp4', type: 'video', ext: 'mp4', filename: 'a.mp4' },
  { url: 'https://cdn.example.com/b.mp4', type: 'video', ext: 'mp4', filename: 'b.mp4' },
  { url: 'https://cdn.example.com/c.mp4', type: 'video', ext: 'mp4', filename: 'c.mp4' }
];

function packRowControls(els, rowIndex) {
  const li = els.packList.children[rowIndex];
  const info = li.children[0];
  const trimRow = info.children[2];
  return { start: trimRow.children[0], duration: trimRow.children[1], remove: li.children[1] };
}

test('pack drawer restores focus to the same field of the same item after a re-render', () => {
  const { doc, els, controller } = createFocusPackHarness();
  controller.renderPackItems(FOCUS_PACK_ITEMS.map((i) => ({ ...i })));
  const oldDuration = packRowControls(els, 1).duration;
  oldDuration.focus();

  controller.renderPackItems(FOCUS_PACK_ITEMS.map((i) => ({ ...i, startSec: 1 })));

  const newDuration = packRowControls(els, 1).duration;
  assert.notEqual(newDuration, oldDuration);
  assert.equal(doc.activeElement, newDuration);
});

test('pack drawer focuses the same control of the next item when the focused item is removed', () => {
  const { doc, els, controller } = createFocusPackHarness();
  controller.renderPackItems(FOCUS_PACK_ITEMS.map((i) => ({ ...i })));
  packRowControls(els, 1).remove.focus();

  controller.renderPackItems([FOCUS_PACK_ITEMS[0], FOCUS_PACK_ITEMS[2]].map((i) => ({ ...i })));
  assert.equal(doc.activeElement, packRowControls(els, 1).remove, 'next item (c) takes the focus');

  // Removing the last row falls back to the previous one.
  controller.renderPackItems([FOCUS_PACK_ITEMS[0]].map((i) => ({ ...i })));
  assert.equal(doc.activeElement, packRowControls(els, 0).remove);
});

test('pack drawer falls back to a stable drawer control when the list empties, and ignores outside focus', () => {
  const { doc, els, controller } = createFocusPackHarness();
  controller.renderPackItems(FOCUS_PACK_ITEMS.map((i) => ({ ...i })));
  packRowControls(els, 0).remove.focus();
  controller.renderPackItems([]);
  assert.equal(doc.activeElement, els.packToggleBtn);

  controller.renderPackItems(FOCUS_PACK_ITEMS.map((i) => ({ ...i })));
  const outside = doc.createElement('input');
  outside.focus();
  controller.renderPackItems(FOCUS_PACK_ITEMS.map((i) => ({ ...i })));
  assert.equal(doc.activeElement, outside, 'focus outside the list is never stolen');
});

test('createPackController keeps the export button (Cancel) enabled while an export runs, even when the pack changes', async () => {
  let resolveExport;
  const doc = { createElement: (tag) => createFakeElement(tag) };
  const els = {
    packDrawer: createFakeElement('section'),
    packToggleBtn: createFakeElement('button'),
    packCountBadge: createFakeElement('span'),
    packList: createFakeElement('ul'),
    packEmpty: createFakeElement('p'),
    packExportBtn: createFakeElement('button'),
    packClearBtn: createFakeElement('button')
  };
  els.packExportBtn.textContent = 'Export';
  const ctrl = createPackController({
    doc,
    els,
    translateFn: (k) => k,
    sendMessage: (msg) => (msg.type === MESSAGE_TYPES.EXPORT_STICKER_PACK
      ? new Promise((resolve) => { resolveExport = resolve; })
      : Promise.resolve({ ok: true, items: [] })),
    setStatusBanner: () => {}
  });
  const item = { url: 'https://cdn.example.com/clip.mp4', filename: 'clip.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 };
  ctrl.renderPackItems([item]);
  const exportPromise = ctrl.exportPack();
  assert.equal(els.packExportBtn.disabled, false);

  // A pack update arriving mid-export (here: emptied) must not disable Cancel.
  ctrl.renderPackItems([]);
  assert.equal(els.packExportBtn.textContent, 'popup_action_cancel');
  assert.equal(els.packExportBtn.disabled, false);
  ctrl.renderPackItems([item]);
  assert.equal(els.packExportBtn.disabled, false);

  resolveExport({ ok: true });
  await exportPromise;
  assert.equal(els.packExportBtn.disabled, false);
  ctrl.renderPackItems([]);
  assert.equal(els.packExportBtn.disabled, true);
});

function createClearHarness(clearResponse) {
  const doc = { createElement: (tag) => createFakeElement(tag) };
  const els = {
    packToggleBtn: createFakeElement('button'),
    packCountBadge: createFakeElement('span'),
    packList: createFakeElement('ul'),
    packEmpty: createFakeElement('p'),
    packExportBtn: createFakeElement('button'),
    packClearBtn: createFakeElement('button'),
    packPresetSelect: createFakeElement('select'),
    statusBanner: createFakeElement('div')
  };
  const banners = [];
  const ctrl = createPackController({
    doc,
    els,
    translateFn: (k) => k,
    sendMessage: async (msg) => (msg.type === MESSAGE_TYPES.CLEAR_STICKER_PACK ? clearResponse : { ok: true, items: [] }),
    setStatusBanner: (text, isErr) => {
      els.statusBanner.textContent = text;
      banners.push({ text, isErr: Boolean(isErr) });
    }
  });
  ctrl.renderPackItems([
    { url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 }
  ]);
  return { ctrl, els, banners };
}

test('pack clear shows a success status after the confirmed clear and keeps Clear focusable', async () => {
  const { ctrl, els, banners } = createClearHarness({ ok: true, items: [] });
  await ctrl.clearPack();
  assert.deepEqual(banners.at(-1), { text: 'popup_status_confirm_clear', isErr: false });
  await ctrl.clearPack();
  assert.deepEqual(banners.at(-1), { text: 'popup_pack_cleared', isErr: false });
  assert.equal(ctrl.getItems().length, 0);
  assert.equal(els.packClearBtn.getAttribute('aria-disabled'), 'true');
  assert.equal(els.packClearBtn.disabled, false);
  const before = banners.length;
  await ctrl.clearPack();
  assert.equal(banners.length, before, 'an unavailable Clear ignores activation');
});

test('pack clear reports a failed clear as an error and expires the armed banner', async () => {
  const failing = createClearHarness({ ok: false, error: 'CLEAR_FAILED' });
  await failing.ctrl.clearPack();
  await failing.ctrl.clearPack();
  assert.deepEqual(failing.banners.at(-1), { text: 'popup_error_clear_failed', isErr: true });
  assert.equal(failing.ctrl.getItems().length, 1);

  const { ctrl, banners } = createClearHarness({ ok: true, items: [] });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await ctrl.clearPack();
    assert.equal(banners.at(-1).text, 'popup_status_confirm_clear');
    mock.timers.tick(LIMITS.CLEAR_CONFIRM_TIMEOUT_MS);
    assert.equal(banners.at(-1).text, '', 'the stale "click again" prompt is cleared when the arm expires');
  } finally {
    mock.timers.reset();
  }
});

test('pack export cancelled on the host shows the neutral cancelled status', async () => {
  for (const code of ['CANCELLED', 'DOWNLOAD_CANCELLED']) {
    const doc = { createElement: (tag) => createFakeElement(tag) };
    const els = {
      packToggleBtn: createFakeElement('button'),
      packCountBadge: createFakeElement('span'),
      packList: createFakeElement('ul'),
      packEmpty: createFakeElement('p'),
      packExportBtn: createFakeElement('button'),
      packClearBtn: createFakeElement('button'),
      packPresetSelect: createFakeElement('select')
    };
    const banners = [];
    const ctrl = createPackController({
      doc,
      els,
      translateFn: (k) => k,
      sendMessage: async (msg) => (msg.type === MESSAGE_TYPES.EXPORT_STICKER_PACK
        ? { ok: false, error: code }
        : { ok: true, items: [] }),
      setStatusBanner: (text, isErr) => banners.push({ text, isErr: Boolean(isErr) })
    });
    ctrl.renderPackItems([
      { url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', type: 'video', ext: 'mp4', startSec: 0, durationSec: 0 }
    ]);
    await ctrl.exportPack();
    assert.deepEqual(banners.at(-1), { text: 'popup_status_download_cancelled', isErr: false }, code);
  }
});

test('createPackController names each row control after its item', () => {
  const doc = { createElement: (tag) => createFakeElement(tag) };
  const els = {
    packToggleBtn: createFakeElement('button'),
    packCountBadge: createFakeElement('span'),
    packList: createFakeElement('ul'),
    packEmpty: createFakeElement('p'),
    packExportBtn: createFakeElement('button'),
    packClearBtn: createFakeElement('button'),
    packPresetSelect: createFakeElement('select')
  };
  const ctrl = createPackController({
    doc,
    els,
    translateFn: (k, args = []) => (args.length ? `${k}:${args.join(',')}` : k),
    sendMessage: async () => ({ ok: true }),
    setStatusBanner: () => {}
  });
  ctrl.renderPackItems([
    { url: 'https://cdn.example.com/a.mp4', filename: 'a.mp4', type: 'video', ext: 'mp4' },
    { url: 'https://cdn.example.com/b.mp4', filename: 'dir/b.mp4', type: 'video', ext: 'mp4' }
  ]);
  const names = els.packList.children.map((row) => {
    const trimRow = row.children[0].children[2];
    return [row.children[1], ...trimRow.children].map((node) => node.getAttribute('aria-label'));
  });
  assert.deepEqual(names, [
    ['popup_pack_remove_named:a.mp4', 'popup_pack_trim_start_named:a.mp4', 'popup_pack_trim_duration_named:a.mp4'],
    ['popup_pack_remove_named:b.mp4', 'popup_pack_trim_start_named:b.mp4', 'popup_pack_trim_duration_named:b.mp4']
  ]);
});
