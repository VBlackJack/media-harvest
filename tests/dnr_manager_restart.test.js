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

// Lives in its own file on purpose: the test runner starts one process per test file, so the module
// below is a fresh instance (a service-worker restart, counters back to zero) without a second import
// of the same module in one process, which would make the coverage report undercount dnr_manager.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addTemporaryRefererRule } from '../src/background/dnr_manager.js';

test('addTemporaryRefererRule re-seeds the priority counter above surviving session rules after a restart', async () => {
  const originalChrome = globalThis.chrome;
  const addedRules = [];
  const survivingPriority = 50;
  globalThis.chrome = {
    runtime: { id: 'test_extension_id' },
    declarativeNetRequest: {
      getSessionRules: async () => [{ id: 9005, priority: survivingPriority }],
      updateSessionRules: async ({ addRules = [] }) => {
        addedRules.push(...addRules);
      }
    }
  };
  try {
    await addTemporaryRefererRule('https://example.org/a.mp4', 'https://page.test/p');
    assert.ok(addedRules[0].priority > survivingPriority);
    assert.ok(addedRules[0].id > 9005);
  } finally {
    globalThis.chrome = originalChrome;
  }
});
