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

const INCOMPLETE_END_REASONS = new Set([
  LIVE_RECORD_END_REASONS.SIZE_CAP,
  LIVE_RECORD_END_REASONS.MULTI_PERIOD,
  LIVE_RECORD_END_REASONS.FAILED_POLLS
]);

/**
 * Whether a finished download saved its file with a caveat: cut short, ended early, or with parts
 * left out.
 * @param {{ liveEndReason?: string, segmentsTruncated?: boolean, liveSkippedSegments?: number, excludedDurationSec?: number }} [result]
 * @returns {boolean}
 */
export function hasIncompleteNote(result) {
  const { liveEndReason, segmentsTruncated, liveSkippedSegments, excludedDurationSec } = result || {};
  return segmentsTruncated === true
    || INCOMPLETE_END_REASONS.has(liveEndReason)
    || (Number.isInteger(liveSkippedSegments) && liveSkippedSegments > 0)
    || (Number.isFinite(excludedDurationSec) && excludedDurationSec > 0);
}
