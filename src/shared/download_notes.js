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

import { LIVE_RECORD_END_REASONS } from '../config/constants.js';

/** End reasons under which a recording stopped before the user asked it to. */
const EARLY_END_REASONS = new Set(Object.values(LIVE_RECORD_END_REASONS));

/**
 * Tells whether a successful download result says that the file is incomplete.
 * @param {{ segmentsTruncated?: unknown, liveEndReason?: unknown, liveSkippedSegments?: unknown,
 *   excludedDurationSec?: unknown } | null | undefined} result
 * @returns {boolean}
 */
export function hasIncompleteNote(result) {
  if (!result || typeof result !== 'object') {
    return false;
  }
  return result.segmentsTruncated === true
    || EARLY_END_REASONS.has(result.liveEndReason)
    || (Number.isInteger(result.liveSkippedSegments) && result.liveSkippedSegments > 0)
    || (Number.isFinite(result.excludedDurationSec) && result.excludedDurationSec > 0);
}
