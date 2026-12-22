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

import { LIMITS, STORAGE_KEYS } from '../config/constants.js';

/**
 * Recent failed downloads of each tab, newest first, in session storage. Nothing here is serialized:
 * the caller runs every read-modify-write on its per-tab queue.
 */

/**
 * @param {number} tabId
 * @returns {string}
 */
export function tabFailuresKey(tabId) {
  return `${STORAGE_KEYS.TAB_FAILURES_PREFIX}${tabId}`;
}

/**
 * @param {number} tabId
 * @returns {Promise<Array<{ requestId: string, url: string, name: string, error: string }>>}
 */
export async function readTabFailures(tabId) {
  const key = tabFailuresKey(tabId);
  const stored = await chrome.storage.session.get(key);
  return Array.isArray(stored[key]) ? stored[key] : [];
}

/**
 * @param {number} tabId
 * @param {Array<object>} failures
 * @returns {Promise<void>}
 */
export async function writeTabFailures(tabId, failures) {
  if (failures.length === 0) {
    await chrome.storage.session.remove(tabFailuresKey(tabId));
    return;
  }
  await chrome.storage.session.set({ [tabFailuresKey(tabId)]: failures });
}

/**
 * Removes one failure per id. An empty id stands for one private failure, which has no other name.
 * @param {Array<{ requestId: string }>} failures
 * @param {string[]} requestIds
 * @returns {Array<object>}
 */
export function withoutFailures(failures, requestIds) {
  const remaining = [...failures];
  for (const requestId of requestIds) {
    const index = remaining.findIndex((entry) => entry.requestId === requestId);
    if (index >= 0) {
      remaining.splice(index, 1);
    }
  }
  return remaining;
}

/**
 * Adds a failure, replacing the one of the same request. Entries without a request id are private and
 * cannot be told apart, so each one is kept.
 * @param {Array<{ requestId: string }>} failures
 * @param {{ requestId: string }} failure
 * @returns {Array<object>}
 */
export function withFailure(failures, failure) {
  const others = failure.requestId
    ? failures.filter((entry) => entry.requestId !== failure.requestId)
    : failures;
  return [failure, ...others].slice(0, LIMITS.MAX_TAB_FAILURES);
}
