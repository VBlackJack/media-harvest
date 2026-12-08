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

/** Shape of an internal error code: upper snake case, optional spaces (for example "HTTP 404" or "HTTP_404"). */
const ERROR_CODE_PATTERN = /^[A-Z0-9_ ]+$/;

/** Code returned when the caller gives no fallback. */
const DEFAULT_FALLBACK_CODE = 'STREAM_ERROR';

/**
 * Returns the message of an error when it has the shape of an internal error code, otherwise the fallback.
 * Raw browser or library messages (for example "Failed to fetch") never pass through.
 * @param {any} err
 * @param {string} [fallback='STREAM_ERROR']
 * @returns {string}
 */
export function toErrorCode(err, fallback = DEFAULT_FALLBACK_CODE) {
  const message = err && typeof err.message === 'string' ? err.message : '';
  return ERROR_CODE_PATTERN.test(message) ? message : fallback;
}
