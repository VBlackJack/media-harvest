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

const SOURCE = path.resolve(import.meta.dirname, '..', 'src/content/overlay_common.js');

function loadOverlayCommon(sandbox = {}) {
  vm.runInNewContext(fs.readFileSync(SOURCE, 'utf8'), sandbox, { filename: pathToFileURL(SOURCE).href });
  return sandbox.__mediaHarvestOverlayCommon;
}

const VIEWPORT = { width: 1000, height: 800 };
const media = (top, extra = {}) => ({
  getBoundingClientRect: () => ({ left: 0, top, width: 400, height: 300 }),
  ...extra
});

test('pickActiveElement takes the playing media, then the most visible, then the first', () => {
  const { pickActiveElement } = loadOverlayCommon();
  const offscreen = media(2000, { paused: true });
  const partly = media(-200, { paused: true });
  const shown = media(100, { paused: true });
  const playing = media(100, { paused: false, ended: false });
  const finished = media(3000, { paused: false, ended: true });

  assert.equal(pickActiveElement([shown, playing], VIEWPORT), playing);
  assert.equal(pickActiveElement([offscreen, partly, shown], VIEWPORT), shown);
  assert.equal(pickActiveElement([finished, partly], VIEWPORT), partly);
  assert.equal(pickActiveElement([offscreen, finished], VIEWPORT), offscreen);
  // An image has no playback state
  const image = media(100);
  assert.equal(pickActiveElement([media(-200), image], VIEWPORT), image);
  assert.equal(pickActiveElement([], VIEWPORT), null);
});

const box = (top, width, height, extra = {}) => ({
  getBoundingClientRect: () => ({ left: 0, top, width, height }),
  ...extra
});

test('pickActiveElement never prefers a small muted preview or an off screen video to the one watched', () => {
  const { pickActiveElement } = loadOverlayCommon();
  const playing = (extra) => ({ paused: false, ended: false, ...extra });

  const main = box(0, 640, 360, { paused: true });
  const preview = box(400, 224, 144, playing({ muted: true }));
  assert.equal(pickActiveElement([main, preview], VIEWPORT), main);

  const hidden = box(2000, 640, 360, playing({ muted: true }));
  const heard = box(0, 640, 360, playing({ muted: false }));
  assert.equal(pickActiveElement([hidden, heard], VIEWPORT), heard);

  const large = box(0, 640, 360, playing({ muted: true }));
  const small = box(400, 224, 144, playing({ muted: false }));
  assert.equal(pickActiveElement([large, small], VIEWPORT), small);
  const tied = box(0, 640, 360, playing({ muted: true }));
  assert.equal(pickActiveElement([main, tied], VIEWPORT), tied);
});

const playingBox = (top, width, height, extra = {}) => box(top, width, height, { paused: false, ended: false, ...extra });
const pausedBox = (top, width, height) => box(top, width, height, { paused: true, ended: false });

test('pickActiveElement keeps a silent playing video over an ended ad left larger', () => {
  const { pickActiveElement } = loadOverlayCommon();
  const content = playingBox(0, 480, 360, { muted: true });
  const ad = box(0, 640, 360, { paused: true, ended: true });
  assert.equal(pickActiveElement([ad, content], VIEWPORT), content);
});

test('pickActiveElement treats a silent playing video as a preview only beside one four times larger', () => {
  const { pickActiveElement } = loadOverlayCommon();
  const main = pausedBox(0, 640, 360);
  const preview = playingBox(400, 224, 144, { muted: true });
  assert.equal(pickActiveElement([main, preview], VIEWPORT), main);
  assert.equal(pickActiveElement([main, preview], VIEWPORT, { isAnyPlayingPreferred: true }), preview);
  const half = playingBox(400, 480, 270, { muted: true });
  assert.equal(pickActiveElement([main, half], VIEWPORT), half);
});

test('pickActiveElement counts a video at volume zero as silent', () => {
  const { pickActiveElement } = loadOverlayCommon();
  const small = playingBox(400, 224, 144, { muted: false, volume: 0 });
  const large = playingBox(0, 400, 300, { muted: true });
  assert.equal(pickActiveElement([small, large], VIEWPORT), large);
});

test('pickActiveElement takes the picture in picture video wherever its box is', () => {
  const sandbox = { document: {} };
  const { pickActiveElement } = loadOverlayCommon(sandbox);
  const shown = pausedBox(0, 640, 360);
  for (const floating of [playingBox(0, 0, 0, { volume: 1 }), playingBox(3000, 640, 360), playingBox(0, 0, 0, { muted: true })]) {
    sandbox.document.pictureInPictureElement = floating;
    assert.equal(pickActiveElement([shown, floating], VIEWPORT), floating);
  }
});
