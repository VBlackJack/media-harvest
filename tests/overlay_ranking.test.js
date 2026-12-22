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

const CONTENT = path.resolve(import.meta.dirname, '..', 'src/content');
const VIEWPORT = { width: 1000, height: 800 };

/**
 * Just enough of a selector engine for the two overlays: tag, class and one attribute test.
 * Other selectors match nothing.
 */
function matches(element, selector) {
  if (selector.includes(', ')) {
    return selector.split(', ').some((one) => matches(element, one));
  }
  const parts = /^([a-z0-9-]*)(?:\.([\w-]+))?(?:\[([\w-]+)(?:(\*?=)"([^"]*)")?\])?$/i.exec(selector);
  if (!parts) {
    return false;
  }
  const [, tag, className, name, operator, value] = parts;
  if ((tag && element.tagName !== tag.toUpperCase()) || (className && !element.classList.contains(className))) {
    return false;
  }
  if (!name) {
    return true;
  }
  const actual = element.getAttribute(name);
  if (actual === null) {
    return false;
  }
  return !operator || (operator === '=' ? actual === value : actual.includes(value));
}

class FakeElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.style = { setProperty() {}, removeProperty() {} };
    this.videoWidth = 1280;
    this.videoHeight = 720;
    this.classList = {
      add: (...names) => {
        this.className = [...new Set([...this.className.split(' '), ...names])].filter(Boolean).join(' ');
      },
      remove: (...names) => {
        this.className = this.className.split(' ').filter((n) => !names.includes(n)).join(' ');
      },
      contains: (name) => this.className.split(' ').includes(name),
      toggle: (name, force) => this.classList[force ? 'add' : 'remove'](name)
    };
  }

  appendChild(node) {
    node.parentElement = this;
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  append(...nodes) {
    nodes.forEach((node) => this.appendChild(node));
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (matches(node, selector)) {
        return node;
      }
    }
    return null;
  }

  querySelectorAll(selector) {
    return this.children.flatMap((child) => [
      ...(matches(child, selector) ? [child] : []),
      ...child.querySelectorAll(selector)
    ]);
  }

  querySelector() {
    return null;
  }
}

const element = (tag, parent, attributes = {}) => {
  const node = new FakeElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    node.setAttribute(name, value);
  }
  parent?.appendChild(node);
  return node;
};

const STATES = {
  audible: { paused: false, ended: false, muted: false, volume: 1, currentTime: 5 },
  muted: { paused: false, ended: false, muted: true, volume: 1, currentTime: 5 },
  volumeZero: { paused: false, ended: false, muted: false, volume: 0, currentTime: 5 },
  started: { paused: true, ended: false, currentTime: 5 },
  fresh: { paused: true, ended: false, currentTime: 0 },
  ended: { paused: true, ended: true, currentTime: 10 },
  image: {}
};

// ad: "title" marks the video itself, a class name wraps it in an ad container
const media = (state, width, height, { top = 0, left = 0, gif = false, floating = false, ad = '' } = {}) => (
  { state, rect: { top, left, width, height }, gif, floating, ad }
);

const sourceOf = ({ state, gif }, index) => {
  if (state === 'image') {
    return `https://media.giphy.com/media/id${index}/giphy.gif`;
  }
  return gif
    ? `https://video.twimg.com/tweet_video/gif${index}.mp4`
    : `https://video.twimg.com/ext_tw_video/${index}/pu/vid/a.mp4`;
};

/** Adds the row's media to a parent and returns them in order. */
function mount(row, parent) {
  return row.media.map((spec, index) => {
    const source = sourceOf(spec, index);
    let holder = parent;
    if (spec.ad && spec.ad !== 'title') {
      holder = element('div', parent);
      holder.className = spec.ad;
    }
    const attributes = spec.ad === 'title' ? { src: source, title: 'Advertisement' } : { src: source };
    const node = element(spec.state === 'image' ? 'img' : 'video', holder, attributes);
    return Object.assign(node, STATES[spec.state], { rect: spec.rect, currentSrc: source, src: source });
  });
}

function createPage(row, hostname) {
  const body = new FakeElement('body');
  const sent = [];
  const document = {
    title: 'page',
    body,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    querySelectorAll: (selector) => body.querySelectorAll(selector)
  };
  const sandbox = {
    document,
    window: { innerWidth: VIEWPORT.width, innerHeight: VIEWPORT.height, location: { hostname, href: `https://${hostname}/` } },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout,
    clearTimeout,
    chrome: {
      i18n: { getMessage: (key) => key },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (message) => {
          sent.push(message);
          return { ok: false };
        }
      }
    }
  };
  const run = (name) => {
    const file = path.join(CONTENT, name);
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: pathToFileURL(file).href });
  };
  const float = (nodes) => {
    document.pictureInPictureElement = nodes[row.media.findIndex((spec) => spec.floating)] || null;
  };
  const click = async (className) => {
    // The click's own failure label restores itself on a timer the test does not need
    sandbox.setTimeout = () => 0;
    const [button] = body.querySelectorAll(`.${className}`);
    await button.listeners.get('click')({ isTrusted: true, preventDefault() {}, stopPropagation() {} });
    return sent.at(-1).payload;
  };
  return { body, sandbox, run, float, click };
}

/** Each entry returns the source the click would download. */
const ENTRIES = {
  shared(row) {
    const page = createPage(row, 'example.com');
    page.run('overlay_common.js');
    const nodes = mount(row, page.body);
    page.float(nodes);
    const chosen = page.sandbox.__mediaHarvestOverlayCommon.pickActiveElement(nodes, VIEWPORT, {
      isAnimatedImage: (node) => row.media[nodes.indexOf(node)].gif
    });
    return chosen.currentSrc;
  },
  async x(row) {
    const page = createPage(row, 'x.com');
    const article = element('article', page.body, { 'data-testid': 'tweet' });
    element('a', article, { href: 'https://x.com/someone/status/1' });
    page.float(mount(row, article));
    element('div', article, { role: 'group' });
    page.run('overlay_common.js');
    page.run('x_overlay.js');
    await new Promise((resolve) => setImmediate(resolve));
    return (await page.click('mh-x-download-btn')).directSrc;
  },
  /** One button for a post container. */
  async site(row) {
    const page = createPage(row, row.media[0].state === 'image' ? 'giphy.com' : 'www.reddit.com');
    const container = element(row.media[0].state === 'image' ? 'figure' : 'article', page.body);
    page.float(mount(row, container));
    page.run('overlay_common.js');
    page.run('site_overlay.js');
    return (await page.click('mh-site-download-btn')).directVideoUrl;
  },
  /** One button for videos stacked in a plain parent. */
  async stacked(row) {
    const page = createPage(row, 'example.com');
    page.float(mount(row, element('div', page.body)));
    page.run('overlay_common.js');
    page.run('site_overlay.js');
    return (await page.click('mh-site-download-btn')).directVideoUrl;
  }
};

const main = (state) => media(state, 640, 360);
const small = (state, extra = {}) => media(state, 224, 144, { top: 400, ...extra });
const half = (state, extra = {}) => media(state, 400, 300, extra);
const beside = (state, extra = {}) => media(state, 400, 300, { left: 500, ...extra });
const floating = (state) => media(state, 0, 0, { floating: true });
const gridCell = (state, column, top) => media(state, 400, 300, { left: column * 400, top });

const ad = (state, marker = 'title') => media(state, 640, 360, { ad: marker });

const ROWS = [
  ['pre-roll ad over a content not started', [main('fresh'), ad('muted')], 0, ['site', 'stacked']],
  ['mid-roll ad with sound over the content', [main('started'), ad('audible')], 0, ['site', 'stacked']],
  ['ad listed before the content', [ad('audible'), main('started')], 1, ['site', 'stacked']],
  ['IMA ad container', [main('started'), ad('audible', 'ima-ad-container')], 0, ['site']],
  ['JW Player IMA plugin', [main('started'), ad('audible', 'jw-plugin-googima')], 0, ['site']],
  ['YouTube ad layer', [main('started'), ad('audible', 'video-ads')], 0, ['site']],
  ['no marker on the video over the content, tier rule', [main('fresh'), main('muted')], 1, ['site', 'stacked']],
  ['paused video beside a looping GIF not flagged muted',
    [half('started'), beside('audible', { gif: true })], 0, ['x']],
  ['main started beside a muted preview', [main('started'), small('muted')], 0, ['site']],
  ['main never started beside a muted preview', [main('fresh'), small('muted')], 0, ['site']],
  ['main ended beside a thumbnail', [main('ended'), small('fresh')], 0, ['site']],
  ['main ended beside a muted preview', [main('ended'), small('muted')], 0, ['site']],
  ['two equal videos, first ended', [half('ended'), beside('fresh')], 0, ['x']],
  ['stacked, first ended and next preloaded', [main('ended'), main('fresh')], 0, ['stacked']],
  ['stacked, first ended and second playing', [main('ended'), main('muted')], 1, ['stacked']],
  ['muted content beside a larger ended ad', [main('ended'), media('muted', 480, 360, { top: 400 })], 1, ['site']],
  ['main never started beside a started thumbnail', [main('fresh'), small('started')], 0, ['site']],
  ['muted video of a grid, its row partly scrolled out',
    [gridCell('muted', 0, -60), gridCell('fresh', 1, -60), gridCell('fresh', 0, 250), gridCell('fresh', 1, 250)],
    0, ['x']],
  ['paused video beside a playing GIF', [half('started'), beside('muted', { gif: true })], 0, ['x']],
  ['never started video beside a playing GIF', [half('fresh'), beside('muted', { gif: true })], 1, ['x']],
  ['a GIF alone', [half('muted', { gif: true })], 0, ['x']],
  ['muted off screen, audible on screen', [media('muted', 640, 360, { top: 3000 }), main('audible')], 1, ['site', 'x']],
  ['picture in picture with sound', [main('started'), floating('audible')], 1, ['site', 'x']],
  ['picture in picture muted', [main('started'), floating('muted')], 1, ['site', 'x']],
  ['picture in picture paused', [main('started'), floating('started')], 1, ['site', 'x']],
  ['picture in picture scrolled out', [main('started'), media('audible', 640, 360, { top: 3000, floating: true })], 1,
    ['site', 'x']],
  ['volume zero beside a larger muted video', [small('volumeZero'), media('muted', 400, 300)], 1, ['site']],
  ['small video with sound beside a larger muted one', [main('muted'), small('audible')], 1, ['site']],
  ['muted video half as large again as a paused one', [main('started'), media('muted', 480, 270, { top: 400 })], 1,
    ['site']],
  ['equal videos, one muted playing', [main('started'), media('muted', 640, 360, { top: 400 })], 1, ['site']],
  ['audible beside a paused video', [main('started'), media('audible', 640, 360, { top: 400 })], 1, ['site', 'x']],
  ['never started, the most visible',
    [media('fresh', 400, 300, { top: 3000 }), media('fresh', 400, 300, { top: -200 }), media('fresh', 400, 300, { top: 100 })],
    2, ['site']],
  ['ended off screen beside a video on screen',
    [media('ended', 400, 300, { top: 3000 }), media('fresh', 400, 300, { top: -200 })], 1, ['site']],
  ['two images', [media('image', 640, 360, { top: -200 }), media('image', 640, 360, { top: 300 })], 1, ['site']],
  ['nothing on screen, playing wins', [media('fresh', 640, 360, { top: 3000 }), media('muted', 640, 360, { top: 4000 })],
    1, ['site']],
  ['nothing on screen, ended beats never started',
    [media('fresh', 640, 360, { top: 3000 }), media('ended', 640, 360, { top: 4000 })], 1, ['site']],
  ['nothing on screen, the first of equals',
    [media('fresh', 640, 360, { top: 3000 }), media('fresh', 640, 360, { top: 4000 })], 0, ['site']]
].map(([name, list, expected, entries]) => ({ name, media: list, expected, entries }));

test('the button of several media downloads the one watched, from every entry point', async () => {
  const failures = [];
  for (const row of ROWS) {
    // The shared function knows nothing of ads: it is the site overlay that leaves them out
    const entries = row.media.some((spec) => spec.ad) ? row.entries : ['shared', ...row.entries];
    for (const entry of entries) {
      const actual = await ENTRIES[entry](row);
      const expected = sourceOf(row.media[row.expected], row.expected);
      if (actual !== expected) {
        failures.push(`${row.name} [${entry}]: ${actual}`);
      }
    }
  }
  assert.deepEqual(failures, []);
  const page = createPage(ROWS[0], 'example.com');
  page.run('overlay_common.js');
  assert.equal(page.sandbox.__mediaHarvestOverlayCommon.pickActiveElement([], VIEWPORT), null);
});

test('an ad video over a content video gets no button of its own', () => {
  const page = createPage({ media: [] }, 'example.com');
  const player = element('div', page.body);
  mount({ media: [main('started'), ad('audible', 'ima-ad-container')] }, player);
  page.run('overlay_common.js');
  page.run('site_overlay.js');
  assert.equal(page.body.querySelectorAll('.mh-site-download-btn').length, 1);
});
