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

function loadOverlayCommon() {
  const sandbox = {};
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
  const playing = media(3000, { paused: false, ended: false });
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
