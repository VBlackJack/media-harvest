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

/** Upper bound of the downloads whose outcome is still followed by one popup session. */
export const MAX_REMEMBERED_DOWNLOADS = 50;

/**
 * Adds a value to a map that forgets its oldest entry beyond the bound.
 * @param {Map<string, object>} map
 * @param {string} key
 * @param {object} value
 */
function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_REMEMBERED_DOWNLOADS) {
    map.delete(map.keys().next().value);
  }
}

/**
 * Keeps what the popup needs to report the real end of the downloads it started, keyed by request
 * id because the browser download id changes when a refused file is fetched a second time.
 * A state can arrive before the answer to the download request, so it is held until then.
 * @returns {{
 *   get: (requestId: string) => object | null,
 *   hold: (message: { requestId: string }) => void,
 *   track: (requestId: string, record: object) => object | null
 * }} track returns the state message received before the record existed, if any.
 */
export function createDownloadOutcomeTracker() {
  const records = new Map();
  const early = new Map();
  return {
    get: (requestId) => records.get(requestId) || null,
    hold: (message) => remember(early, message.requestId, message),
    track(requestId, record) {
      remember(records, requestId, record);
      const pending = early.get(requestId) || null;
      early.delete(requestId);
      return pending;
    }
  };
}
