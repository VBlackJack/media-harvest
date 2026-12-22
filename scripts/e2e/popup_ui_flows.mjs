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

/*
 * Real action popup flow of the Chromium end-to-end run.
 *
 * The popup is opened the way a user opens it (chrome.action.openPopup on the focused window,
 * the fixture tab being the active one) and driven only with trusted CDP mouse events: the
 * card GIF button, then "+ Pack", then the pack drawer toggle and its export button. Every
 * result is read back from the downloads the extension wrote, not from the popup.
 *
 * The only scripted steps are the two form values of the pack drawer (preset and pack name):
 * they are set on the element and announced with input and change events, because a native
 * select list cannot be driven with mouse events over CDP.
 *
 * The popup closes as soon as another tab is activated, so no other tab is activated while it
 * is open. A popup that closes on its own fails the flow with an explicit message; the flow is
 * never retried.
 */

import { ANIMATED_EXPORT_PRESETS, DEFAULT_FILENAMES } from '../../src/config/constants.js';
import { checkAnimatedGif } from './containers.mjs';
import { BATCH_IMAGE_COUNT } from './fixtures.mjs';
import { evalInPage, pollUntil } from './flows.mjs';
import { summarizeMseItem } from './recorded_media.mjs';

const POPUP_PAGE_SUFFIX = '/src/popup/popup.html';
const TARGET_TYPE_PAGE = 'page';
const POPUP_SELECTORS = Object.freeze({
  mediaCard: '#mediaList .media-card',
  cardName: '.filename',
  gifButton: '.gif-export-btn',
  packAddButton: '.pack-add-btn',
  statusBanner: '#statusBanner',
  packToggle: '#packToggleBtn',
  packDrawer: '#packDrawer',
  packItem: '#packList .pack-item',
  packPreset: '#packPresetSelect',
  packName: '#packNameInput',
  packExport: '#packExportBtn',
  downloadAll: '#downloadAllBtn',
  batchConfirm: '#batchConfirmBtn'
});
const CLASS_HIDDEN = 'hidden';
const CLASS_BANNER_ERROR = 'banner-error';
const LOCALE_KEYS = Object.freeze({
  gif: 'popup_action_export_gif',
  packExport: 'popup_pack_export'
});
const PRESET_GIF = ANIMATED_EXPORT_PRESETS.GIF;
const EXT_GIF = DEFAULT_FILENAMES.GIF_EXT;
const EXT_ZIP = DEFAULT_FILENAMES.ZIP_EXT;
const POPUP_PACK_NAME = 'e2e_popup_pack';
const POPUP_EXPECTED_PACK_ITEMS = 1;
const GIF_MIN_FRAMES = 2;
const MOUSE_EVENTS = Object.freeze({ move: 'mouseMoved', press: 'mousePressed', release: 'mouseReleased' });
const DOWNLOAD_STATES = Object.freeze({ complete: 'complete', interrupted: 'interrupted' });
const MOUSE_BUTTON_LEFT = 'left';
const MOUSE_BUTTONS_LEFT_MASK = 1;
const MOUSE_BUTTONS_NONE = 0;
const MOUSE_CLICK_COUNT = 1;

const POPUP_OPEN_TIMEOUT_MS = 15000;
const POPUP_CARD_TIMEOUT_MS = 20000;
const POPUP_EXPORT_TIMEOUT_MS = 120000;
const POPUP_UI_TIMEOUT_MS = 10000;
const TAB_ACTIVE_TIMEOUT_MS = 10000;
const BATCH_FINISH_TIMEOUT_MS = 60000;
/** Files started before the popup is closed: the rest must come from the background queue. */
const BATCH_STARTED_BEFORE_CLOSE = 2;
const BATCH_URL_MARKER = '/batch/image_';
const POLL_MS = 150;
const BANNER_TEXT_MAX_CHARS = 200;

const LABELS = Object.freeze({
  gif: 'MSE capture to GIF through the popup',
  pack: 'MSE pack export through the popup'
});

/**
 * Pauses for a number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Tells whether a CDP target still exists.
 * @param {object} cdp
 * @param {string} targetId
 * @returns {Promise<boolean>}
 */
async function targetExists(cdp, targetId) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  return targetInfos.some((info) => info.targetId === targetId);
}

/**
 * Throws the explicit "popup closed" failure when the popup target is gone.
 * @param {{ cdp: object, targetId: string }} popup
 * @param {string} what What the flow was doing.
 * @returns {Promise<void>}
 */
async function assertPopupOpen(popup, what) {
  if (!(await targetExists(popup.cdp, popup.targetId))) {
    throw new Error(`the action popup closed on its own while ${what}`);
  }
}

/**
 * Reads the status banner of the popup.
 * @param {{ cdp: object, sessionId: string }} popup
 * @returns {Promise<{ present: boolean, hidden: boolean, error: boolean, text: string }>}
 */
async function readBanner(popup) {
  return evalInPage(popup, `(() => {
    const banner = document.querySelector(${JSON.stringify(POPUP_SELECTORS.statusBanner)});
    if (!banner) return { present: false, hidden: true, error: false, text: '' };
    return {
      present: true,
      hidden: banner.classList.contains(${JSON.stringify(CLASS_HIDDEN)}),
      error: banner.classList.contains(${JSON.stringify(CLASS_BANNER_ERROR)}),
      text: banner.textContent.slice(0, ${BANNER_TEXT_MAX_CHARS})
    };
  })()`);
}

/**
 * Formats the banner for a failure message.
 * @param {{ cdp: object, sessionId: string }} popup
 * @returns {Promise<string>}
 */
async function describeBanner(popup) {
  try {
    const banner = await readBanner(popup);
    return `banner ${JSON.stringify({ hidden: banner.hidden, error: banner.error, text: banner.text })}`;
  } catch (err) {
    return `banner unreadable (${err.message})`;
  }
}

/**
 * Polls a probe until it returns a truthy value. Fails at once when the popup closed, and
 * (with watchBanner) when the popup shows an error banner.
 * @param {{ cdp: object, sessionId: string, targetId: string }} popup
 * @param {() => Promise<*>} probe
 * @param {string} what What the flow waits for, for the messages.
 * @param {number} timeoutMs
 * @param {boolean} [watchBanner=false]
 * @returns {Promise<*>}
 */
async function pollPopup(popup, probe, what, timeoutMs, watchBanner = false) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await assertPopupOpen(popup, `waiting for ${what}`);
    let value;
    try {
      value = await probe();
    } catch (err) {
      await assertPopupOpen(popup, `waiting for ${what}`);
      throw err;
    }
    if (value) {
      return value;
    }
    if (watchBanner) {
      const banner = await readBanner(popup);
      if (banner.error) {
        throw new Error(`the popup showed an error banner while waiting for ${what}: ${JSON.stringify(banner.text)}`);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what} (${await describeBanner(popup)})`);
    }
    await sleep(POLL_MS);
  }
}

/**
 * Returns the ids of every download the browser knows.
 * @param {object} ctx Extension page session.
 * @returns {Promise<Set<number>>}
 */
async function listDownloadIds(ctx) {
  const items = await evalInPage(ctx, 'chrome.downloads.search({}).then((items) => items.map((item) => item.id))', true);
  return new Set(items);
}

/**
 * Waits for a download that is not in the snapshot and has the expected extension to
 * complete, and returns its id.
 * @param {object} ctx Extension page session.
 * @param {object} popup Popup session, for the liveness and banner checks.
 * @param {Set<number>} knownIds
 * @param {string} ext File extension, without the dot.
 * @param {string} what
 * @returns {Promise<number>}
 */
async function waitNewDownload(ctx, popup, knownIds, ext, what) {
  const suffix = `.${ext}`;
  return pollPopup(popup, async () => {
    const items = await evalInPage(
      ctx,
      'chrome.downloads.search({}).then((items) => items.map((item) => ({ id: item.id, state: item.state, filename: item.filename, error: item.error || "" })))',
      true
    );
    const newItems = items.filter((item) => !knownIds.has(item.id));
    const interrupted = newItems.find((item) => item.state === DOWNLOAD_STATES.interrupted);
    if (interrupted) {
      throw new Error(`download ${interrupted.id} (${JSON.stringify(interrupted.filename)}) interrupted: ${interrupted.error}`);
    }
    const fresh = newItems.filter((item) => String(item.filename).toLowerCase().endsWith(suffix));
    const complete = fresh.find((item) => item.state === DOWNLOAD_STATES.complete);
    return complete ? complete.id : 0;
  }, what, POPUP_EXPORT_TIMEOUT_MS, true);
}

/**
 * Builds the expression that resolves the card of an item (or null).
 * @param {string} itemUrl
 * @returns {string}
 */
function cardExpression(itemUrl) {
  return `([...document.querySelectorAll(${JSON.stringify(POPUP_SELECTORS.mediaCard)})].find((card) => {
    const name = card.querySelector(${JSON.stringify(POPUP_SELECTORS.cardName)});
    return Boolean(name) && name.title.includes(${JSON.stringify(itemUrl)});
  }) || null)`;
}

/**
 * Builds the expression that resolves an element inside the card of an item (or null).
 * @param {string} itemUrl
 * @param {string} selector
 * @returns {string}
 */
function cardElementExpression(itemUrl, selector) {
  return `(((${cardExpression(itemUrl)})?.querySelector(${JSON.stringify(selector)})) || null)`;
}

/**
 * Builds the expression that resolves a document element (or null).
 * @param {string} selector
 * @returns {string}
 */
function documentElementExpression(selector) {
  return `document.querySelector(${JSON.stringify(selector)})`;
}

/**
 * Clicks an element with trusted mouse events at its centre: scrolls it into view, checks
 * that it is the element under the pointer, then moves, presses and releases the left button.
 * @param {{ cdp: object, sessionId: string, targetId: string }} popup
 * @param {string} elementExpr Expression resolving the element.
 * @param {string} what Name of the element, for the messages.
 * @returns {Promise<void>}
 */
async function clickElement(popup, elementExpr, what) {
  const point = await evalInPage(popup, `(() => {
    const el = ${elementExpr};
    if (!el) return { found: false };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      found: true,
      x,
      y,
      width: rect.width,
      height: rect.height,
      disabled: Boolean(el.disabled),
      covered: !hit || !(el === hit || el.contains(hit)),
      hit: hit ? hit.tagName + '.' + hit.className : ''
    };
  })()`);
  if (!point || !point.found) {
    throw new Error(`${what} not found in the popup`);
  }
  if (point.width <= 0 || point.height <= 0) {
    throw new Error(`${what} has no visible area in the popup (${point.width}x${point.height})`);
  }
  if (point.disabled) {
    throw new Error(`${what} is disabled in the popup`);
  }
  if (point.covered) {
    throw new Error(`${what} is covered by ${point.hit} at (${Math.round(point.x)}, ${Math.round(point.y)})`);
  }
  try {
    const base = { x: point.x, y: point.y };
    await popup.cdp.send('Input.dispatchMouseEvent', { type: MOUSE_EVENTS.move, ...base }, popup.sessionId);
    await popup.cdp.send('Input.dispatchMouseEvent', {
      type: MOUSE_EVENTS.press, ...base, button: MOUSE_BUTTON_LEFT, buttons: MOUSE_BUTTONS_LEFT_MASK, clickCount: MOUSE_CLICK_COUNT
    }, popup.sessionId);
    await popup.cdp.send('Input.dispatchMouseEvent', {
      type: MOUSE_EVENTS.release, ...base, button: MOUSE_BUTTON_LEFT, buttons: MOUSE_BUTTONS_NONE, clickCount: MOUSE_CLICK_COUNT
    }, popup.sessionId);
  } catch (err) {
    await assertPopupOpen(popup, `clicking ${what}`);
    throw err;
  }
}

/**
 * Sets the value of a form control and announces it with input and change events. This is
 * the only scripted interaction of the flow.
 * @param {{ cdp: object, sessionId: string }} popup
 * @param {string} selector
 * @param {string} value
 * @returns {Promise<void>}
 */
async function setControlValue(popup, selector, value) {
  const applied = await evalInPage(popup, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return el.value === ${JSON.stringify(value)};
  })()`);
  if (!applied) {
    throw new Error(`could not set ${selector} to ${JSON.stringify(value)} in the popup`);
  }
}

/**
 * Opens the real action popup for the active tab and attaches to it. Never activates a tab
 * afterwards.
 * @param {object} ctx Extension page session.
 * @param {string} fixtureTargetId Target of the fixture page.
 * @param {number} tabId Tab of the fixture page.
 * @param {Set<string>} before Target ids that existed before the popup was requested.
 * @returns {Promise<{ cdp: object, sessionId: string, targetId: string }>}
 */
async function openActionPopup(ctx, fixtureTargetId, tabId, before) {
  await ctx.cdp.send('Target.activateTarget', { targetId: fixtureTargetId });
  const active = await pollUntil(
    () => evalInPage(ctx, `chrome.tabs.get(${Number(tabId)}).then((tab) => tab.active)`, true),
    TAB_ACTIVE_TIMEOUT_MS,
    POLL_MS
  );
  if (!active) {
    throw new Error(`the fixture tab ${tabId} did not become active within ${TAB_ACTIVE_TIMEOUT_MS}ms`);
  }
  await evalInPage(
    ctx,
    'chrome.windows.getLastFocused().then((win) => chrome.action.openPopup({ windowId: win.id })).then(() => true)',
    true
  );
  const popupTarget = await pollUntil(async () => {
    const { targetInfos } = await ctx.cdp.send('Target.getTargets');
    return targetInfos.find((info) => !before.has(info.targetId)
      && info.type === TARGET_TYPE_PAGE
      && info.url.endsWith(POPUP_PAGE_SUFFIX));
  }, POPUP_OPEN_TIMEOUT_MS, POLL_MS);
  if (!popupTarget) {
    throw new Error(`no new ${POPUP_PAGE_SUFFIX} target appeared within ${POPUP_OPEN_TIMEOUT_MS}ms after chrome.action.openPopup`);
  }
  const { sessionId } = await ctx.cdp.send('Target.attachToTarget', { targetId: popupTarget.targetId, flatten: true });
  const popup = { cdp: ctx.cdp, sessionId, targetId: popupTarget.targetId };
  await ctx.cdp.send('Runtime.enable', {}, sessionId);
  return popup;
}

/**
 * Returns the ids of every current target.
 * @param {object} cdp
 * @returns {Promise<Set<string>>}
 */
async function listTargetIds(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  return new Set(targetInfos.map((info) => info.targetId));
}

/**
 * Closes every popup target that was not there before the flow, attached or not.
 * @param {object} cdp
 * @param {Set<string>} before
 * @returns {Promise<void>}
 */
async function closeNewPopupTargets(cdp, before) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const stray = targetInfos.filter((info) => !before.has(info.targetId) && info.url.endsWith(POPUP_PAGE_SUFFIX));
  for (const info of stray) {
    await cdp.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
  }
}

/**
 * Reads a localized message in the popup.
 * @param {{ cdp: object, sessionId: string }} popup
 * @param {string} key
 * @returns {Promise<string>}
 */
async function readLocaleMessage(popup, key) {
  const message = await evalInPage(popup, `chrome.i18n.getMessage(${JSON.stringify(key)})`);
  if (!message) {
    throw new Error(`locale message ${key} is empty in the popup`);
  }
  return message;
}

/**
 * Waits for the text of an element to be a given value again, then asserts that the popup
 * shows no error banner.
 * @param {object} popup
 * @param {string} elementExpr
 * @param {string} expectedText
 * @param {string} what
 * @returns {Promise<void>}
 */
async function expectIdleControl(popup, elementExpr, expectedText, what) {
  await pollPopup(
    popup,
    () => evalInPage(popup, `(() => { const el = ${elementExpr}; return Boolean(el) && el.textContent === ${JSON.stringify(expectedText)}; })()`),
    `${what} to show ${JSON.stringify(expectedText)} again`,
    POPUP_UI_TIMEOUT_MS,
    true
  );
  const banner = await readBanner(popup);
  if (banner.error) {
    throw new Error(`the popup shows an error banner after ${what}: ${JSON.stringify(banner.text)}`);
  }
}

/**
 * Drives the real action popup for an MSE capture held by the fixture tab: GIF button, then
 * "+ Pack", then the pack drawer export. Checks the downloads the extension wrote.
 * @param {object} ctx Runner context (the CDP session is the extension page one).
 * @param {{ pageTargetId: string, tabId: number, item: object }} capture Open fixture page and
 *   its listed MSE item.
 * @param {{
 *   readDownloadById: (ctx: object, id: number, ext: string, label: string) => Promise<{ name: string, bytes: Buffer }>,
 *   checkMsePackZip: (name: string, bytes: Buffer, label: string, expectedPackName?: string) => string,
 *   clearStickerPack: (ctx: object) => Promise<void>
 * }} deps Checks shared with the message flows.
 * @returns {Promise<{ detail: string }>}
 */
export async function runMsePopupUiFlow(ctx, capture, deps) {
  const itemUrl = capture.item.url;
  const itemLabel = JSON.stringify(summarizeMseItem(capture.item));
  let popup = null;
  let succeeded = false;
  const targetsBefore = await listTargetIds(ctx.cdp);
  await deps.clearStickerPack(ctx);
  try {
    let known = await listDownloadIds(ctx);
    popup = await openActionPopup(ctx, capture.pageTargetId, capture.tabId, targetsBefore);
    const gifLabel = await readLocaleMessage(popup, LOCALE_KEYS.gif);
    const packExportLabel = await readLocaleMessage(popup, LOCALE_KEYS.packExport);

    await pollPopup(
      popup,
      () => evalInPage(popup, `Boolean(${cardElementExpression(itemUrl, POPUP_SELECTORS.gifButton)}) && Boolean(${cardElementExpression(itemUrl, POPUP_SELECTORS.packAddButton)})`),
      `a card for the MSE item ${itemLabel} with its GIF and pack buttons`,
      POPUP_CARD_TIMEOUT_MS
    );

    // Step 1: the GIF button of the card.
    const gifStart = Date.now();
    await clickElement(popup, cardElementExpression(itemUrl, POPUP_SELECTORS.gifButton), 'the card GIF button');
    const gifId = await waitNewDownload(ctx, popup, known, EXT_GIF, 'a new .gif download after the GIF button click');
    await expectIdleControl(popup, cardElementExpression(itemUrl, POPUP_SELECTORS.gifButton), gifLabel, 'the card GIF button');
    const gifFile = await deps.readDownloadById(ctx, gifId, EXT_GIF, `GIF button of the popup for MSE item ${itemLabel}`);
    const gif = checkAnimatedGif(gifFile.bytes, GIF_MIN_FRAMES, `${LABELS.gif} "${gifFile.name}"`);
    const gifMs = Date.now() - gifStart;
    known = await listDownloadIds(ctx);

    // Step 2: add the card to the pack, open the drawer.
    await clickElement(popup, cardElementExpression(itemUrl, POPUP_SELECTORS.packAddButton), 'the card pack button');
    await clickElement(popup, documentElementExpression(POPUP_SELECTORS.packToggle), 'the pack drawer toggle');
    await pollPopup(
      popup,
      () => evalInPage(popup, `(() => {
        const drawer = ${documentElementExpression(POPUP_SELECTORS.packDrawer)};
        return Boolean(drawer) && !drawer.classList.contains(${JSON.stringify(CLASS_HIDDEN)})
          && document.querySelectorAll(${JSON.stringify(POPUP_SELECTORS.packItem)}).length === ${POPUP_EXPECTED_PACK_ITEMS};
      })()`),
      `the pack drawer to open with ${POPUP_EXPECTED_PACK_ITEMS} item`,
      POPUP_CARD_TIMEOUT_MS,
      true
    );

    // Step 3: the drawer export, with the GIF preset.
    const packStart = Date.now();
    await setControlValue(popup, POPUP_SELECTORS.packPreset, PRESET_GIF);
    await setControlValue(popup, POPUP_SELECTORS.packName, POPUP_PACK_NAME);
    await pollPopup(
      popup,
      () => evalInPage(popup, `Boolean(${documentElementExpression(POPUP_SELECTORS.packExport)}) && !${documentElementExpression(POPUP_SELECTORS.packExport)}.disabled`),
      'the pack export button to be enabled',
      POPUP_UI_TIMEOUT_MS
    );
    await clickElement(popup, documentElementExpression(POPUP_SELECTORS.packExport), 'the pack export button');
    const zipId = await waitNewDownload(ctx, popup, known, EXT_ZIP, 'a new .zip download after the pack export click');
    await expectIdleControl(popup, documentElementExpression(POPUP_SELECTORS.packExport), packExportLabel, 'the pack export button');
    const zipFile = await deps.readDownloadById(ctx, zipId, EXT_ZIP, `pack export of the popup for MSE item ${itemLabel}`);
    const zipDetail = deps.checkMsePackZip(zipFile.name, zipFile.bytes, LABELS.pack, POPUP_PACK_NAME);
    const packMs = Date.now() - packStart;
    succeeded = true;
    return {
      detail: `popup GIF button: ${gifFile.name} ${gif.width}x${gif.height}, ${gif.frameCount} frames (${gifMs} ms); popup pack export: ${zipDetail} (${packMs} ms)`
    };
  } finally {
    await closeNewPopupTargets(ctx.cdp, targetsBefore).catch(() => {});
    try {
      await deps.clearStickerPack(ctx);
    } catch (err) {
      if (succeeded) {
        throw err;
      }
      ctx.log(`  popup pack cleanup after a failure: ${err.message}`);
    }
  }
}

/**
 * Lists the downloads of the batch fixture images that are not in the snapshot.
 * @param {object} ctx Extension page session.
 * @param {Set<number>} knownIds
 * @returns {Promise<Array<{ id: number, state: string, error: string }>>}
 */
async function listBatchDownloads(ctx, knownIds) {
  const items = await evalInPage(
    ctx,
    `chrome.downloads.search({}).then((items) => items.filter((item) => item.url.includes(${JSON.stringify(BATCH_URL_MARKER)})).map((item) => ({ id: item.id, state: item.state, error: item.error || "" })))`,
    true
  );
  return items.filter((item) => !knownIds.has(item.id));
}

/**
 * Starts "Download all" from the real action popup, closes the popup after the first files and
 * checks that every file still ends complete.
 * @param {object} ctx Extension page session.
 * @param {{ pageTargetId: string, pageUrl: string }} page Open batch fixture page.
 * @returns {Promise<{ detail: string }>}
 */
export async function runBatchPopupFlow(ctx, page) {
  const tabId = await evalInPage(
    ctx,
    `chrome.tabs.query({ url: ${JSON.stringify(page.pageUrl)} }).then((tabs) => tabs.length ? tabs[0].id : 0)`,
    true
  );
  if (!tabId) {
    throw new Error(`no tab shows ${page.pageUrl}`);
  }
  const targetsBefore = await listTargetIds(ctx.cdp);
  try {
    const known = await listDownloadIds(ctx);
    const popup = await openActionPopup(ctx, page.pageTargetId, tabId, targetsBefore);
    await pollPopup(
      popup,
      () => evalInPage(popup, `document.querySelectorAll(${JSON.stringify(POPUP_SELECTORS.mediaCard)}).length === ${BATCH_IMAGE_COUNT}`),
      `${BATCH_IMAGE_COUNT} image cards`,
      POPUP_CARD_TIMEOUT_MS
    );
    await clickElement(popup, documentElementExpression(POPUP_SELECTORS.downloadAll), 'the Download all button');
    await clickElement(popup, documentElementExpression(POPUP_SELECTORS.batchConfirm), 'the batch confirmation button');
    await pollPopup(
      popup,
      async () => (await listBatchDownloads(ctx, known)).length >= BATCH_STARTED_BEFORE_CLOSE,
      `the first ${BATCH_STARTED_BEFORE_CLOSE} batch downloads`,
      POPUP_UI_TIMEOUT_MS,
      true
    );
    await ctx.cdp.send('Target.closeTarget', { targetId: popup.targetId });
    const atClose = (await listBatchDownloads(ctx, known)).length;
    if (atClose >= BATCH_IMAGE_COUNT) {
      throw new Error(`all ${BATCH_IMAGE_COUNT} downloads had started before the popup closed: the flow proves nothing`);
    }
    let last = [];
    const done = await pollUntil(async () => {
      last = await listBatchDownloads(ctx, known);
      const interrupted = last.find((item) => item.state === DOWNLOAD_STATES.interrupted);
      if (interrupted) {
        throw new Error(`batch download ${interrupted.id} interrupted: ${interrupted.error}`);
      }
      return last.filter((item) => item.state === DOWNLOAD_STATES.complete).length === BATCH_IMAGE_COUNT;
    }, BATCH_FINISH_TIMEOUT_MS, POLL_MS);
    if (!done) {
      throw new Error(`${last.filter((item) => item.state === DOWNLOAD_STATES.complete).length} of ${BATCH_IMAGE_COUNT} downloads complete ${BATCH_FINISH_TIMEOUT_MS}ms after the popup closed`);
    }
    return { detail: `popup closed after ${atClose} of ${BATCH_IMAGE_COUNT} downloads had started, all ${BATCH_IMAGE_COUNT} complete` };
  } finally {
    await closeNewPopupTargets(ctx.cdp, targetsBefore).catch(() => {});
  }
}
