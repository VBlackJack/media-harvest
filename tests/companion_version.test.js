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
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST } from '../src/config/constants.js';
import {
  compareHostVersions,
  isHostVersionBelow,
  parseHostVersion
} from '../src/background/companion_client.js';
import { localizeError } from '../src/popup/popup_helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCALES = ['en', 'fr'];
const HOST_SCRIPT = path.join(ROOT, 'companion', 'media_harvest_host.py');

function readMessages(locale) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, '_locales', locale, 'messages.json'), 'utf8'));
}

test('parseHostVersion accepts 1 to 3 numeric parts, a leading v, and ignores pre-release suffixes', () => {
  assert.deepEqual(parseHostVersion('1.3.0'), [1, 3, 0]);
  assert.deepEqual(parseHostVersion(' v1.3 '), [1, 3, 0]);
  assert.deepEqual(parseHostVersion('2'), [2, 0, 0]);
  assert.deepEqual(parseHostVersion('1.3.0-dev.1'), [1, 3, 0]);
  assert.deepEqual(parseHostVersion('1.3.0+build5'), [1, 3, 0]);
  for (const bad of ['', 'abc', '1.x.0', '1..0', '1.2.3.4', null, undefined, 13, {}, []]) {
    assert.equal(parseHostVersion(bad), null, String(bad));
  }
});

test('compareHostVersions compares numerically and returns NaN for missing or invalid versions', () => {
  assert.equal(compareHostVersions('1.3.0', '1.3.0'), 0);
  assert.ok(compareHostVersions('1.10.0', '1.9.0') > 0);
  assert.ok(compareHostVersions('1.2.9', '1.3.0') < 0);
  assert.ok(compareHostVersions('2.0.0', '1.99.99') > 0);
  assert.ok(Number.isNaN(compareHostVersions('', '1.3.0')));
  assert.ok(Number.isNaN(compareHostVersions('1.3.0', 'junk')));
});

test('isHostVersionBelow treats missing and invalid versions as below the requirement', () => {
  assert.equal(isHostVersionBelow('1.1.0', NATIVE_HOST.MIN_HOST_VERSION), true);
  assert.equal(isHostVersionBelow(NATIVE_HOST.MIN_HOST_VERSION, NATIVE_HOST.MIN_HOST_VERSION), false);
  assert.equal(isHostVersionBelow('1.3.0', NATIVE_HOST.MIN_HOST_VERSION), false);
  assert.equal(isHostVersionBelow('', NATIVE_HOST.MIN_HOST_VERSION), true);
  assert.equal(isHostVersionBelow(undefined, NATIVE_HOST.MIN_HOST_VERSION), true);
  assert.equal(isHostVersionBelow('not-a-version', NATIVE_HOST.MIN_HOST_VERSION), true);
});

test('host version thresholds are ordered and the shipped host satisfies the recommended version', () => {
  assert.ok(compareHostVersions(NATIVE_HOST.MIN_HOST_VERSION, NATIVE_HOST.RECOMMENDED_HOST_VERSION) <= 0);
  const source = fs.readFileSync(HOST_SCRIPT, 'utf8');
  const shipped = /^HOST_VERSION = '([^']+)'/m.exec(source);
  assert.ok(shipped, 'HOST_VERSION constant not found in the companion host');
  assert.equal(isHostVersionBelow(shipped[1], NATIVE_HOST.RECOMMENDED_HOST_VERSION), false);
});

test('hosts that could skip a file of the same name are offered an update', () => {
  assert.equal(isHostVersionBelow('1.3.2', NATIVE_HOST.RECOMMENDED_HOST_VERSION), true);
});

test('COMPANION_OUTDATED maps to a locale key that exists in every locale, with the new Options keys', () => {
  const key = localizeError('COMPANION_OUTDATED', (k) => k);
  assert.equal(key, 'popup_error_companion_outdated');
  const optionKeys = [
    'options_companion_outdated',
    'options_companion_update_recommended',
    'options_companion_version_unknown',
    'options_companion_update_steps_windows',
    'options_companion_update_steps_unix'
  ];
  for (const locale of LOCALES) {
    const messages = readMessages(locale);
    for (const name of [key, ...optionKeys]) {
      assert.ok(messages[name] && messages[name].message, `${locale} is missing ${name}`);
    }
  }
});
