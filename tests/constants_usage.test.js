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
import * as constants from '../src/config/constants.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
/** Guards against a scan that silently stops matching. */
const MIN_EXPECTED_READS = 300;

const frozenObjects = Object.entries(constants).filter(([, value]) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && !(value instanceof RegExp)
  && Object.isFrozen(value));

// A name preceded by a single dot is a property of something else; a spread ("...NAME.KEY") is still a read.
const READ_PATTERN = new RegExp(
  `(?<![\\w$]|(?<!\\.\\.)\\.)(${frozenObjects.map(([name]) => name).join('|')})\\??\\.([A-Za-z_$][\\w$]*)`,
  'g'
);

test('every key read on a frozen constants object exists', () => {
  const byName = new Map(frozenObjects);
  const files = fs.readdirSync(SRC, { recursive: true }).filter((file) => file.endsWith('.js'));
  const offenders = [];
  let reads = 0;

  for (const file of files) {
    const lines = fs.readFileSync(path.join(SRC, file), 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const [, name, key] of line.matchAll(READ_PATTERN)) {
        reads += 1;
        if (!(key in byName.get(name))) {
          offenders.push(`${file}:${index + 1} ${name}.${key}`);
        }
      }
    });
  }

  assert.ok(files.some((file) => file.includes(path.sep)), 'the scan reaches nested directories');
  assert.ok(reads >= MIN_EXPECTED_READS, `only ${reads} reads found`);
  assert.deepEqual(offenders, []);
});
