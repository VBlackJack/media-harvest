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

import { DEFAULT_FILENAMES, LIMITS } from '../config/constants.js';

const MAX_TIMELINE_SEGMENTS = LIMITS.MAX_DASH_TIMELINE_SEGMENTS;
// Absorbs float noise so an exact multiple (6.0 / 2) is not bumped up by Math.ceil.
const SEGMENT_COUNT_EPSILON = 1e-9;
const DECIMAL_RADIX = 10;
const LEADING_INTEGER_PATTERN = /^\s*([+-]?\d+)/;
const TIMEZONE_SUFFIX_PATTERN = /(Z|[+-]\d{2}:?\d{2})$/i;
const UTC_SUFFIX = 'Z';
const MS_PER_SEC = 1000;

/**
 * Decodes standard XML entities in attribute values and text nodes.
 * @param {string} raw
 * @returns {string}
 */
export function decodeXmlEntities(raw) {
  if (typeof raw !== 'string' || !raw.includes('&')) {
    return raw || '';
  }
  const safeFromCodePoint = (value, fallback) => (
    Number.isInteger(value) && value >= 0 && value <= 0x10ffff
      ? String.fromCodePoint(value)
      : fallback
  );
  return raw.replace(
    /&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g,
    (match, entity, dec, hex) => {
      if (entity === 'amp') return '&';
      if (entity === 'lt') return '<';
      if (entity === 'gt') return '>';
      if (entity === 'quot') return '"';
      if (entity === 'apos') return "'";
      if (dec) return safeFromCodePoint(Number.parseInt(dec, 10), match);
      if (hex) return safeFromCodePoint(Number.parseInt(hex, 16), match);
      return match;
    }
  );
}

/**
 * Parses an ISO-8601 duration (e.g. PT1M30.5S) into exact (fractional) seconds.
 * @param {string} iso
 * @returns {number}
 */
export function parseIsoDurationSecExact(iso) {
  if (typeof iso !== 'string' || !iso) {
    return 0;
  }
  const match = iso.match(
    /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
  );
  if (!match) {
    return 0;
  }
  const years = Number.parseInt(match[1] || '0', 10);
  const months = Number.parseInt(match[2] || '0', 10);
  const weeks = Number.parseInt(match[3] || '0', 10);
  const days = Number.parseFloat(match[4] || '0');
  const hours = Number.parseFloat(match[5] || '0');
  const minutes = Number.parseFloat(match[6] || '0');
  const seconds = Number.parseFloat(match[7] || '0');
  return (years * 365 * 86400) +
    (months * 30 * 86400) +
    (weeks * 7 * 86400) +
    (days * 86400) +
    (hours * 3600) +
    (minutes * 60) +
    seconds;
}

/**
 * Parses an ISO-8601 duration (e.g. PT1M30.5S) into whole seconds (rounded, for display).
 * @param {string} iso
 * @returns {number}
 */
export function parseIsoDurationSec(iso) {
  return Math.round(parseIsoDurationSecExact(iso));
}

/**
 * Parses the leading integer of a timeline attribute as a BigInt so values above
 * Number.MAX_SAFE_INTEGER keep full precision.
 * @param {string | undefined} raw
 * @returns {bigint}
 */
function parseTimelineTicks(raw) {
  const match = typeof raw === 'string' ? raw.match(LEADING_INTEGER_PATTERN) : null;
  return match ? BigInt(match[1]) : 0n;
}

/**
 * Parses XML attributes from a tag header string.
 * @param {string} attrChunk
 * @returns {Record<string, string>}
 */
function parseXmlAttributes(attrChunk) {
  const attrs = {};
  const namePattern = new RegExp(XML_ATTR_NAME_SOURCE, 'y');
  const length = attrChunk.length;
  let pos = 0;

  // Single forward pass: an unterminated quoted value ends the attribute list.
  while (pos < length) {
    namePattern.lastIndex = pos;
    const nameMatch = namePattern.exec(attrChunk);
    if (nameMatch === null) {
      pos += 1;
      continue;
    }
    const name = nameMatch[0];
    pos += name.length;
    pos = skipXmlWhitespace(attrChunk, pos);
    if (attrChunk[pos] !== '=') {
      continue;
    }
    pos = skipXmlWhitespace(attrChunk, pos + 1);
    const quote = attrChunk[pos];
    if (quote !== '"' && quote !== "'") {
      continue;
    }
    const close = attrChunk.indexOf(quote, pos + 1);
    if (close === -1) {
      break;
    }
    attrs[name] = decodeXmlEntities(attrChunk.slice(pos + 1, close));
    pos = close + 1;
  }
  return attrs;
}

/**
 * Returns the index of the first non-whitespace character at or after `from`.
 * @param {string} text
 * @param {number} from
 * @returns {number}
 */
function skipXmlWhitespace(text, from) {
  let pos = from;
  while (pos < text.length && /\s/.test(text[pos])) {
    pos += 1;
  }
  return pos;
}

const XML_TAG_NAME_SOURCE = '(\\/?)([A-Za-z0-9_:-]+)';
const XML_ATTR_NAME_SOURCE = '[A-Za-z0-9_:-]+';
const XML_COMMENT_OPEN ='<!--';
const XML_COMMENT_CLOSE = '-->';
const XML_CDATA_OPEN = '<![CDATA[';
const XML_CDATA_CLOSE = ']]>';
const XML_PI_OPEN = '<?';
const XML_PI_CLOSE = '?>';
const XML_DECLARATION_OPEN = '<!';
const XML_DECLARATION_CLOSE = '>';

/**
 * Removes comments, processing instructions and declarations, and unwraps CDATA sections, in one
 * forward pass. An unterminated construct is skipped to the next '>' (or ends the document when there is
 * none), and a marker found absent is never searched again, so the cost stays linear.
 * @param {string} text
 * @returns {string}
 */
function stripXmlNonElementMarkup(text) {
  const parts = [];
  const absentCloseTokens = new Set();
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf('<', pos);
    if (open === -1) {
      parts.push(text.slice(pos));
      break;
    }
    parts.push(text.slice(pos, open));
    let openToken;
    let closeToken;
    if (text.startsWith(XML_COMMENT_OPEN, open)) {
      openToken = XML_COMMENT_OPEN;
      closeToken = XML_COMMENT_CLOSE;
    } else if (text.startsWith(XML_CDATA_OPEN, open)) {
      openToken = XML_CDATA_OPEN;
      closeToken = XML_CDATA_CLOSE;
    } else if (text.startsWith(XML_PI_OPEN, open)) {
      openToken = XML_PI_OPEN;
      closeToken = XML_PI_CLOSE;
    } else if (text.startsWith(XML_DECLARATION_OPEN, open)) {
      openToken = XML_DECLARATION_OPEN;
      closeToken = XML_DECLARATION_CLOSE;
    } else {
      parts.push('<');
      pos = open + 1;
      continue;
    }
    const bodyStart = open + openToken.length;
    const close = absentCloseTokens.has(closeToken) ? -1 : text.indexOf(closeToken, bodyStart);
    if (close === -1) {
      // Lenient recovery: remember the marker never closes again, then skip this opener to the next '>'.
      absentCloseTokens.add(closeToken);
      const recoverAt = absentCloseTokens.has(XML_DECLARATION_CLOSE)
        ? -1
        : text.indexOf(XML_DECLARATION_CLOSE, bodyStart);
      if (recoverAt === -1) {
        absentCloseTokens.add(XML_DECLARATION_CLOSE);
        break;
      }
      pos = recoverAt + XML_DECLARATION_CLOSE.length;
      continue;
    }
    if (openToken === XML_CDATA_OPEN) {
      parts.push(text.slice(bodyStart, close));
    }
    pos = close + closeToken.length;
  }
  return parts.join('');
}

/**
 * Minimal pure-JS XML parser for DASH MPD documents (safe in MV3 Service Workers and Node).
 * @param {string} xmlText
 * @returns {object | null}
 */
export function parseXmlTree(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    return null;
  }
  const cleaned = stripXmlNonElementMarkup(xmlText);

  const root = { tag: '#root', attrs: {}, text: '', children: [] };
  const stack = [root];
  const tagNamePattern = new RegExp(XML_TAG_NAME_SOURCE, 'y');
  let lastIndex = 0;
  let searchFrom = 0;

  // Forward-only tokenizer: a '<' without a closing '>' ends the document instead of being rescanned.
  while (searchFrom < cleaned.length) {
    const tagStart = cleaned.indexOf('<', searchFrom);
    if (tagStart === -1) {
      break;
    }
    tagNamePattern.lastIndex = tagStart + 1;
    const nameMatch = tagNamePattern.exec(cleaned);
    if (nameMatch === null) {
      searchFrom = tagStart + 1;
      continue;
    }
    const tagEnd = cleaned.indexOf('>', tagStart + 1 + nameMatch[0].length);
    if (tagEnd === -1) {
      break;
    }
    searchFrom = tagEnd + 1;

    const parent = stack[stack.length - 1];
    if (tagStart > lastIndex) {
      const textChunk = decodeXmlEntities(cleaned.slice(lastIndex, tagStart)).trim();
      if (textChunk) {
        parent.text += textChunk;
      }
    }
    lastIndex = tagEnd + 1;

    const isClosing = nameMatch[1] === '/';
    const rawName = nameMatch[2];
    const tag = rawName.includes(':') ? rawName.split(':').pop() : rawName;
    const rawAttrs = cleaned.slice(tagStart + 1 + nameMatch[0].length, tagEnd);
    const attrStr = rawAttrs.endsWith('/') ? rawAttrs.slice(0, -1) : rawAttrs;
    const isSelfClosing = rawAttrs.endsWith('/') || rawAttrs.trimEnd().endsWith('/');

    if (isClosing) {
      if (stack.length > 1) {
        stack.pop();
      }
    } else {
      const node = {
        tag,
        attrs: parseXmlAttributes(attrStr),
        text: '',
        children: []
      };
      parent.children.push(node);
      if (!isSelfClosing) {
        stack.push(node);
      }
    }
  }

  return root.children[0] || null;
}

/**
 * Resolves a child URL or BaseURL against an existing base URL safely.
 * @param {string} raw
 * @param {string} baseUrl
 * @returns {string}
 */
function resolveUrlSafe(raw, baseUrl) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return baseUrl;
  }
  try {
    const resolved = new URL(raw.trim(), baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return '';
    }
    return resolved.href;
  } catch {
    return '';
  }
}

/**
 * Collects direct child elements matching a tag name.
 * @param {object} node
 * @param {string} tagName
 * @returns {Array<object>}
 */
function findChildren(node, tagName) {
  return (node && node.children ? node.children : []).filter((c) => c.tag === tagName);
}

/**
 * Resolves hierarchical BaseURL value for a DASH element.
 * @param {object} node
 * @param {string} parentBase
 * @returns {string}
 */
function resolveElementBaseUrl(node, parentBase) {
  const baseNode = findChildren(node, 'BaseURL')[0];
  if (!baseNode || !baseNode.text) {
    return parentBase;
  }
  return resolveUrlSafe(baseNode.text, parentBase);
}

/**
 * Substitutes DASH SegmentTemplate placeholders ($Number$, $Time$, $RepresentationID$, $Bandwidth$).
 * @param {string} template
 * @param {{ repId: string, bandwidth: number, number: number, time: number | string }} vars
 * @returns {string}
 */
export function expandDashTemplate(template, vars) {
  if (!template) {
    return '';
  }
  return template.replace(
    /\$\$|\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$/g,
    (full, name, widthStr) => {
      if (full === '$$') {
        return '$';
      }
      if (name === 'RepresentationID') {
        return vars.repId || '';
      }
      const rawValue = name === 'Bandwidth'
        ? vars.bandwidth
        : (name === 'Number' ? vars.number : vars.time);
      const str = String(rawValue ?? 0);
      const width = widthStr
        ? Math.min(Number.parseInt(widthStr, DECIMAL_RADIX), LIMITS.DASH_TEMPLATE_MAX_PAD_WIDTH)
        : 0;
      return width > 0 ? str.padStart(width, '0') : str;
    }
  );
}

/**
 * Merges inherited SegmentTemplate / SegmentList fields from ancestor containers.
 * @param {object} node
 * @param {object | null} inheritedTemplate
 * @param {object | null} inheritedList
 * @returns {{ template: object | null, list: object | null }}
 */
function mergeSegmentConfigs(node, inheritedTemplate, inheritedList) {
  const ownTemplate = findChildren(node, 'SegmentTemplate')[0];
  const ownList = findChildren(node, 'SegmentList')[0];

  let template = inheritedTemplate;
  if (ownTemplate) {
    const timeline = findChildren(ownTemplate, 'SegmentTimeline')[0]
      || (inheritedTemplate && inheritedTemplate.timeline)
      || null;
    template = {
      attrs: { ...(inheritedTemplate ? inheritedTemplate.attrs : {}), ...ownTemplate.attrs },
      timeline
    };
  }

  let list = inheritedList;
  if (ownList) {
    list = ownList;
  }

  return { template, list };
}

/**
 * Expands SegmentTimeline <S> nodes into segment entries.
 * @param {object} template
 * @param {string} repBaseUrl
 * @param {{ repId: string, bandwidth: number, startNumber: number, timescale: number }} ctx
 * @param {number} periodDurationSec
 * @returns {{ segments: Array<{ url: string, duration: number, byteRange: null }>, truncated: boolean }}
 */
function buildTimelineSegments(template, repBaseUrl, ctx, periodDurationSec) {
  const { repId, bandwidth, startNumber, timescale } = ctx;
  const segments = [];
  let truncated = false;
  // The running time is a BigInt: live epoch timestamps exceed Number.MAX_SAFE_INTEGER.
  let currentTime = 0n;
  let segNumber = startNumber;
  const sNodes = findChildren(template.timeline, 'S');

  for (const [sIndex, sNode] of sNodes.entries()) {
    if (sNode.attrs.t !== undefined) {
      currentTime = parseTimelineTicks(sNode.attrs.t);
    }
    const dTicks = parseTimelineTicks(sNode.attrs.d);
    const d = Number(dTicks);
    let r = sNode.attrs.r !== undefined ? Number.parseInt(sNode.attrs.r, 10) : 0;
    if (r < 0) {
      const nextNode = sNodes[sIndex + 1];
      if (d > 0 && nextNode && nextNode.attrs.t !== undefined) {
        // A negative repeat on a non-last S runs up to the start of the next S (ISO/IEC 23009-1).
        const spanTicks = Number(parseTimelineTicks(nextNode.attrs.t) - currentTime);
        r = Math.max(0, Math.min(MAX_TIMELINE_SEGMENTS, Math.ceil(spanTicks / d) - 1));
      } else if (d > 0 && periodDurationSec > 0) {
        const totalTicks = Math.ceil(((periodDurationSec * timescale) - Number(currentTime)) / d);
        r = Math.max(0, Math.min(MAX_TIMELINE_SEGMENTS, totalTicks - 1));
      } else {
        r = 0;
      }
    }
    const remaining = MAX_TIMELINE_SEGMENTS - segments.length;
    const count = Math.min(r + 1, remaining);
    if (r + 1 > remaining) {
      truncated = true;
    }
    for (let i = 0; i < count; i += 1) {
      const mediaPath = expandDashTemplate(template.attrs.media, {
        repId,
        bandwidth,
        number: segNumber,
        time: String(currentTime)
      });
      const url = mediaPath ? resolveUrlSafe(mediaPath, repBaseUrl) : '';
      if (url) {
        segments.push({ url, duration: d / timescale, byteRange: null });
      }
      currentTime += dTicks;
      segNumber += 1;
    }
    if (segments.length >= MAX_TIMELINE_SEGMENTS) {
      if (sIndex < sNodes.length - 1) {
        truncated = true;
      }
      break;
    }
  }
  return { segments, truncated };
}

/**
 * Expands duration-based SegmentTemplate attributes into segment entries.
 * @param {Record<string, string>} attrs
 * @param {string} repBaseUrl
 * @param {{ repId: string, bandwidth: number, startNumber: number, timescale: number }} ctx
 * @param {number} periodDurationSec
 * @returns {{ segments: Array<{ url: string, duration: number, byteRange: null }>, truncated: boolean }}
 */
function buildDurationSegments(attrs, repBaseUrl, ctx, periodDurationSec) {
  const { repId, bandwidth, startNumber, timescale } = ctx;
  const segDurationTicks = Number.parseInt(attrs.duration, 10) || 0;
  const segDurationSec = segDurationTicks / timescale;
  if (segDurationSec <= 0 || periodDurationSec <= 0 || !attrs.media) {
    return { segments: [], truncated: false };
  }

  const segments = [];
  const wanted = Math.ceil((periodDurationSec / segDurationSec) - SEGMENT_COUNT_EPSILON);
  const count = Math.min(MAX_TIMELINE_SEGMENTS, wanted);
  const offsetTicks = parseTimelineTicks(attrs.presentationTimeOffset);
  for (let i = 0; i < count; i += 1) {
    const mediaPath = expandDashTemplate(attrs.media, {
      repId,
      bandwidth,
      number: startNumber + i,
      time: String(offsetTicks + BigInt(i) * BigInt(segDurationTicks))
    });
    const url = resolveUrlSafe(mediaPath, repBaseUrl);
    if (url) {
      segments.push({ url, duration: segDurationSec, byteRange: null });
    }
  }
  return { segments, truncated: wanted > MAX_TIMELINE_SEGMENTS };
}

/**
 * Parses an MPD availabilityStartTime into epoch seconds. A value without a timezone is read as UTC.
 * @param {string | undefined} raw
 * @returns {number} Epoch seconds, or NaN when missing or invalid.
 */
function parseAvailabilityStartSec(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return Number.NaN;
  }
  const text = raw.trim();
  const ms = Date.parse(TIMEZONE_SUFFIX_PATTERN.test(text) ? text : `${text}${UTC_SUFFIX}`);
  return ms / MS_PER_SEC;
}

/**
 * Builds the MPD-level live context shared by every period of one parse call.
 * Returns null when live expansion does not apply (static MPD, no clock, bad availabilityStartTime).
 * @param {object} mpd
 * @param {boolean} isDynamic
 * @param {{ nowMs?: number | null, liveStartMs?: number | null }} options
 * @returns {{ astSec: number, nowSec: number, anchorSec: number, tsbdSec: number } | null}
 */
function buildLiveContext(mpd, isDynamic, options) {
  const nowMs = options.nowMs;
  if (!isDynamic || typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return null;
  }
  const astSec = parseAvailabilityStartSec(mpd.attrs.availabilityStartTime);
  if (!Number.isFinite(astSec)) {
    return null;
  }
  const startMs = typeof options.liveStartMs === 'number' && Number.isFinite(options.liveStartMs)
    ? options.liveStartMs
    : nowMs;
  const tsbdRaw = mpd.attrs.timeShiftBufferDepth;
  return {
    astSec,
    nowSec: nowMs / MS_PER_SEC,
    anchorSec: (startMs / MS_PER_SEC) - LIMITS.DASH_LIVE_WINDOW_SEC,
    // A missing or unparsable depth means an unbounded buffer.
    tsbdSec: (tsbdRaw && parseIsoDurationSecExact(tsbdRaw)) || Number.POSITIVE_INFINITY
  };
}

/**
 * Computes start and end (presentation time, seconds) of every Period.
 * A start that cannot be computed is null; an open end is Infinity.
 * @param {Array<object>} periods
 * @param {number} mpdDurationSec MPD@mediaPresentationDuration in seconds, 0 when absent
 * @returns {Array<{ startSec: number | null, endSec: number }>}
 */
function computePeriodBounds(periods, mpdDurationSec) {
  const hasAttr = (period, name) => period.attrs[name] !== undefined && period.attrs[name] !== '';
  const bounds = [];
  periods.forEach((period, index) => {
    const previous = bounds[index - 1];
    let startSec = null;
    if (hasAttr(period, 'start')) {
      startSec = parseIsoDurationSecExact(period.attrs.start);
    } else if (index === 0) {
      startSec = 0;
    } else if (previous && previous.startSec !== null && previous.durationSec > 0) {
      startSec = previous.startSec + previous.durationSec;
    }
    bounds.push({
      startSec,
      durationSec: hasAttr(period, 'duration') ? parseIsoDurationSecExact(period.attrs.duration) : 0,
      endSec: Number.POSITIVE_INFINITY
    });
  });
  bounds.forEach((bound, index) => {
    const next = periods[index + 1];
    if (next && hasAttr(next, 'start')) {
      bound.endSec = parseIsoDurationSecExact(next.attrs.start);
    } else if (bound.startSec !== null && bound.durationSec > 0) {
      bound.endSec = bound.startSec + bound.durationSec;
    }
  });
  // The presentation ends at mediaPresentationDuration, measured from the start of the first period.
  const lastBound = bounds[bounds.length - 1];
  if (lastBound && mpdDurationSec > 0) {
    lastBound.endSec = Math.min(lastBound.endSec, mpdDurationSec);
  }
  return bounds;
}

/**
 * Returns the duration implied by computed period bounds, or 0 when the start is unknown or the end is open.
 * @param {{ startSec: number | null, endSec: number } | undefined} bounds
 * @returns {number}
 */
function boundedPeriodDurationSec(bounds) {
  if (!bounds || bounds.startSec === null || !Number.isFinite(bounds.endSec)) {
    return 0;
  }
  return Math.max(0, bounds.endSec - bounds.startSec);
}

/**
 * Derives the per-period live view from the MPD live context.
 * A period whose start cannot be computed gets a NaN start, which yields no live segments.
 * @param {object | null} liveContext
 * @param {{ startSec: number | null, endSec: number } | undefined} bounds
 * @returns {object | null}
 */
function buildPeriodLive(liveContext, bounds) {
  if (!liveContext) {
    return null;
  }
  if (!bounds || bounds.startSec === null) {
    return { ...liveContext, periodStartSec: Number.NaN, periodEndSec: Number.NaN };
  }
  return { ...liveContext, periodStartSec: bounds.startSec, periodEndSec: bounds.endSec };
}

/**
 * Expands a duration-based SegmentTemplate of a dynamic MPD into the segments exposed at the live edge.
 * @param {Record<string, string>} attrs
 * @param {string} repBaseUrl
 * @param {{ repId: string, bandwidth: number, startNumber: number, timescale: number }} ctx
 * @param {{ astSec: number, nowSec: number, anchorSec: number, tsbdSec: number, periodStartSec: number, periodEndSec: number }} live
 * @returns {Array<{ url: string, duration: number, byteRange: null }>}
 */
function buildLiveDurationSegments(attrs, repBaseUrl, ctx, live) {
  const { repId, bandwidth, startNumber, timescale } = ctx;
  const segDurationTicks = Number.parseInt(attrs.duration, 10) || 0;
  const segDurationSec = segDurationTicks / timescale;
  if (segDurationSec <= 0 || !attrs.media || !Number.isFinite(live.periodStartSec)) {
    return [];
  }

  const periodOffsetSec = live.astSec + live.periodStartSec;
  const elapsedSec = live.nowSec - periodOffsetSec;
  if (elapsedSec < 0) {
    return [];
  }
  // Newest exposed: last segment whose end is at or before the live edge margin.
  let newest = Math.floor((elapsedSec / segDurationSec) - LIMITS.DASH_LIVE_EDGE_SEGMENTS + SEGMENT_COUNT_EPSILON) - 1;
  if (Number.isFinite(live.periodEndSec)) {
    const periodSegments = Math.ceil(((live.periodEndSec - live.periodStartSec) / segDurationSec) - SEGMENT_COUNT_EPSILON);
    newest = Math.min(newest, periodSegments - 1);
  }
  // Oldest exposed: still inside the time shift buffer and ending after the anchor.
  const anchorSec = live.anchorSec - periodOffsetSec;
  const firstAfterAnchor = Math.floor((anchorSec / segDurationSec) + SEGMENT_COUNT_EPSILON);
  const firstInBuffer = Number.isFinite(live.tsbdSec)
    ? Math.floor(((elapsedSec - live.tsbdSec) / segDurationSec) + SEGMENT_COUNT_EPSILON)
    : 0;
  let oldest = Math.max(0, firstAfterAnchor, firstInBuffer);
  if (newest - oldest + 1 > MAX_TIMELINE_SEGMENTS) {
    oldest = newest - MAX_TIMELINE_SEGMENTS + 1;
  }

  const offsetTicks = parseTimelineTicks(attrs.presentationTimeOffset);
  const segments = [];
  for (let k = oldest; k <= newest; k += 1) {
    const mediaPath = expandDashTemplate(attrs.media, {
      repId,
      bandwidth,
      number: startNumber + k,
      time: String(offsetTicks + (BigInt(k) * BigInt(segDurationTicks)))
    });
    const url = mediaPath ? resolveUrlSafe(mediaPath, repBaseUrl) : '';
    if (url) {
      segments.push({ url, duration: segDurationSec, byteRange: null });
    }
  }
  return segments;
}

/**
 * Parses a DASH byte range written "first-last" (both inclusive) into the HLS byte range shape.
 * @param {string | undefined} raw
 * @returns {{ offset: number, length: number } | null}
 */
function parseDashByteRange(raw) {
  const match = typeof raw === 'string' ? raw.match(/^\s*(\d+)\s*-\s*(\d+)\s*$/) : null;
  if (!match) {
    return null;
  }
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first) {
    return null;
  }
  return { offset: first, length: last - first + 1 };
}

/**
 * Resolves SegmentList child entries into validated HTTP(S) segment descriptors.
 * @param {object} list
 * @param {string} repBaseUrl
 * @returns {{ initSegmentUrl: string | null, initSegmentByteRange?: { offset: number, length: number }, segments: Array<{ url: string, duration: number, byteRange: { offset: number, length: number } | null }>, isProgressive: boolean }}
 */
function buildSegmentListEntries(list, repBaseUrl) {
  const initEl = findChildren(list, 'Initialization')[0];
  const initRange = initEl ? parseDashByteRange(initEl.attrs.range) : null;
  let initSegmentUrl = null;
  if (initEl && initEl.attrs.sourceURL) {
    initSegmentUrl = resolveUrlSafe(initEl.attrs.sourceURL, repBaseUrl) || null;
  } else if (initRange && repBaseUrl) {
    // An Initialization with only a range addresses the Representation BaseURL.
    initSegmentUrl = repBaseUrl;
  }
  const timescale = Number.parseInt(list.attrs.timescale, 10) || 1;
  const duration = (Number.parseInt(list.attrs.duration, 10) || 0) / timescale;
  const segments = findChildren(list, 'SegmentURL')
    .map((s) => {
      const byteRange = parseDashByteRange(s.attrs.mediaRange);
      if (!s.attrs.media && !byteRange) {
        return null;
      }
      return {
        // A SegmentURL without @media addresses the Representation BaseURL (its byte range selects the part).
        url: s.attrs.media ? resolveUrlSafe(s.attrs.media, repBaseUrl) : repBaseUrl,
        duration,
        byteRange
      };
    })
    .filter((s) => s !== null && Boolean(s.url));
  return {
    initSegmentUrl,
    ...(initSegmentUrl && initRange ? { initSegmentByteRange: initRange } : {}),
    segments,
    isProgressive: false
  };
}

/**
 * Builds resolved init segment and media segment URLs for a Representation.
 * @param {object} repNode
 * @param {string} repBaseUrl
 * @param {{ template: object | null, list: object | null }} segConfig
 * @param {number} periodDurationSec
 * @param {object | null} live
 * @returns {{ initSegmentUrl: string | null, segments: Array<{ url: string, duration: number, byteRange: null }>, isProgressive: boolean, targetDurationSec?: number }}
 */
function buildRepresentationSegments(repNode, repBaseUrl, segConfig, periodDurationSec, live = null) {
  const repId = repNode.attrs.id || '';
  const bandwidth = Number.parseInt(repNode.attrs.bandwidth, 10) || 0;
  const { template, list } = segConfig;

  if (template) {
    const attrs = template.attrs;
    const timescale = Number.parseInt(attrs.timescale, 10) || 1;
    const parsedStart = Number.parseInt(attrs.startNumber, 10);
    const startNumber = Number.isFinite(parsedStart) ? parsedStart : 1;
    const initUrlCandidate = attrs.initialization
      ? resolveUrlSafe(expandDashTemplate(attrs.initialization, { repId, bandwidth, number: startNumber, time: 0 }), repBaseUrl)
      : '';
    const ctx = { repId, bandwidth, startNumber, timescale };
    if (!template.timeline && live && (Number.parseInt(attrs.duration, 10) || 0) > 0) {
      return {
        initSegmentUrl: initUrlCandidate || null,
        segments: buildLiveDurationSegments(attrs, repBaseUrl, ctx, live),
        isProgressive: false,
        targetDurationSec: Number.parseInt(attrs.duration, 10) / timescale
      };
    }
    const { segments, truncated } = template.timeline
      ? buildTimelineSegments(template, repBaseUrl, ctx, periodDurationSec)
      : buildDurationSegments(attrs, repBaseUrl, ctx, periodDurationSec);
    return {
      initSegmentUrl: initUrlCandidate || null,
      segments,
      isProgressive: false,
      ...(truncated ? { segmentsTruncated: true } : {})
    };
  }

  if (list) {
    return buildSegmentListEntries(list, repBaseUrl);
  }

  const segmentBase = findChildren(repNode, 'SegmentBase')[0];
  if (segmentBase && repBaseUrl) {
    const initNode = findChildren(segmentBase, 'Initialization')[0];
    return {
      initSegmentUrl: null,
      segments: [{ url: repBaseUrl, duration: periodDurationSec, byteRange: null }],
      isProgressive: true,
      segmentBase: {
        indexRange: segmentBase.attrs.indexRange || '',
        initRange: (initNode && initNode.attrs && initNode.attrs.range) || ''
      }
    };
  }

  const ownBase = findChildren(repNode, 'BaseURL')[0];
  if (ownBase && ownBase.text && repBaseUrl) {
    return {
      initSegmentUrl: null,
      segments: [{ url: repBaseUrl, duration: periodDurationSec, byteRange: null }],
      isProgressive: true
    };
  }

  return { initSegmentUrl: null, segments: [], isProgressive: false };
}

/**
 * Checks a DASH node for ContentProtection DRM declarations.
 * @param {object} node
 * @returns {string}
 */
function readContentProtectionMethod(node) {
  const prot = findChildren(node, 'ContentProtection')[0];
  if (!prot) {
    return '';
  }
  return prot.attrs.value || prot.attrs.schemeIdUri || 'DRM';
}

/**
 * Filters a track list to prefer MP4 representations when both MP4 and WebM exist.
 * @param {Array<object>} entries
 * @param {string} preferredMime
 * @returns {Array<object>}
 */
function preferMp4Entries(entries, preferredMime) {
  const hasPreferred = entries.some((entry) => entry.mimeType === preferredMime);
  return hasPreferred
    ? entries.filter((entry) => !entry.mimeType || entry.mimeType === preferredMime)
    : entries;
}

/**
 * Representation id of each collected track, used only to match renditions across Periods. Kept off the
 * returned objects on purpose: consumers (stream planner audio selection) react to a public `id` field.
 * @type {WeakMap<object, string>}
 */
const representationIds = new WeakMap();

/**
 * Collects video/audio representations and DRM flags from a single AdaptationSet.
 * @param {object} adaptation
 * @param {{ baseUrl: string, periodBaseUrl: string, periodConfig: object, periodDurationSec: number, live?: object | null, periodIndex?: number }} ctx
 * @param {{ variants: Array<object>, audioTracks: Array<object>, markProtection: (node: object) => void }} out
 */
function collectAdaptationTracks(adaptation, ctx, out) {
  out.markProtection(adaptation);
  const adaptationBaseUrl = resolveElementBaseUrl(adaptation, ctx.periodBaseUrl);
  const adaptationConfig = mergeSegmentConfigs(adaptation, ctx.periodConfig.template, ctx.periodConfig.list);
  const contentType = (adaptation.attrs.contentType || '').toLowerCase();
  const adaptationMime = (adaptation.attrs.mimeType || '').toLowerCase();
  const lang = adaptation.attrs.lang || '';

  for (const rep of findChildren(adaptation, 'Representation')) {
    out.markProtection(rep);
    const repMime = (rep.attrs.mimeType || adaptationMime).toLowerCase();
    const isAudio = contentType === 'audio' || repMime.startsWith('audio/');
    const isVideo = contentType === 'video' || repMime.startsWith('video/');
    if (!isAudio && !isVideo) {
      continue;
    }

    const repBaseUrl = resolveElementBaseUrl(rep, adaptationBaseUrl);
    const repConfig = mergeSegmentConfigs(rep, adaptationConfig.template, adaptationConfig.list);
    const built = buildRepresentationSegments(rep, repBaseUrl, repConfig, ctx.periodDurationSec, ctx.live || null);
    if (built.segments.length === 0) {
      continue;
    }
    // Provenance for S-03: the Period of every segment and the init segment that Period declared.
    const periodIndex = ctx.periodIndex || 0;
    const segments = built.segments.map((segment) => ({ ...segment, periodIndex }));
    const periodInits = [{
      periodIndex,
      initSegmentUrl: built.initSegmentUrl,
      initSegmentByteRange: built.initSegmentByteRange || null
    }];

    const width = Number.parseInt(rep.attrs.width || adaptation.attrs.width, 10) || 0;
    const height = Number.parseInt(rep.attrs.height || adaptation.attrs.height, 10) || 0;
    const bandwidth = Number.parseInt(rep.attrs.bandwidth, 10) || 0;
    const repId = rep.attrs.id || `${width}x${height}_${bandwidth}`;

    if (isAudio) {
      const track = {
        groupId: 'dash-audio',
        name: lang || repId || 'audio',
        language: lang,
        mimeType: repMime,
        bandwidth,
        url: `${ctx.baseUrl}#dash-audio-${repId}`,
        initSegmentUrl: built.initSegmentUrl,
        ...(built.initSegmentByteRange ? { initSegmentByteRange: built.initSegmentByteRange } : {}),
        segments,
        periodInits,
        isProgressive: built.isProgressive,
        ...(built.segmentsTruncated ? { segmentsTruncated: true } : {})
      };
      representationIds.set(track, repId);
      out.audioTracks.push(track);
    } else {
      const track = {
        id: repId,
        bandwidth,
        width,
        height,
        resolution: width && height ? `${width}x${height}` : '',
        mimeType: repMime,
        audioGroup: 'dash-audio',
        url: `${ctx.baseUrl}#dash-video-${repId}`,
        initSegmentUrl: built.initSegmentUrl,
        ...(built.initSegmentByteRange ? { initSegmentByteRange: built.initSegmentByteRange } : {}),
        segments,
        periodInits,
        isProgressive: built.isProgressive,
        ...(built.segmentsTruncated ? { segmentsTruncated: true } : {}),
        ...(built.targetDurationSec ? { targetDurationSec: built.targetDurationSec } : {})
      };
      representationIds.set(track, repId);
      out.variants.push(track);
    }
  }
}

/**
 * Merge group key of a video track across Periods.
 * @param {{ mimeType: string, width: number, height: number }} track
 * @returns {string}
 */
function videoGroupKey(track) {
  return `${track.mimeType}|${track.width}x${track.height}`;
}

/**
 * Merge group key of an audio track across Periods.
 * @param {{ mimeType: string, language?: string }} track
 * @returns {string}
 */
function audioGroupKey(track) {
  return `${track.mimeType}|${track.language || ''}`;
}

/**
 * Picks the track of one non-template Period that continues a rendition chain. Matching is by Representation
 * id (video and audio alike) when any candidate shares it, otherwise by nearest bandwidth (ties go to the
 * higher bandwidth). When several candidates match equally, the one at the same document position as the
 * template track within its group is preferred when it is among them, else the first of them.
 * @param {Array<object>} candidates tracks of one Period in one group, in document order
 * @param {object} templateTrack
 * @param {number} templatePosition document position of templateTrack within the template Period's group
 * @returns {object}
 */
function pickChainContinuation(candidates, templateTrack, templatePosition) {
  const templateId = representationIds.get(templateTrack);
  let matches = templateId === undefined
    ? []
    : candidates.filter((candidate) => representationIds.get(candidate) === templateId);
  if (matches.length === 0) {
    let bestGap = Infinity;
    let bestBandwidth = -Infinity;
    for (const candidate of candidates) {
      const gap = Math.abs(candidate.bandwidth - templateTrack.bandwidth);
      if (gap < bestGap || (gap === bestGap && candidate.bandwidth > bestBandwidth)) {
        bestGap = gap;
        bestBandwidth = candidate.bandwidth;
      }
    }
    matches = candidates.filter((candidate) => candidate.bandwidth === bestBandwidth);
  }
  const atPosition = candidates[templatePosition];
  return atPosition && matches.includes(atPosition) ? atPosition : matches[0];
}

/**
 * Builds rendition chains across Periods. Per group, the first Period with the most tracks is the template:
 * each of its tracks starts a chain, and every other Period of the group contributes exactly one track to
 * each chain. Tracks of one Period are therefore never concatenated into the same chain.
 * @param {Array<Array<object>>} tracksByPeriod tracks collected per Period, in document order
 * @param {(track: object) => string} groupKeyOf
 * @returns {Array<object>}
 */
function buildRenditionChains(tracksByPeriod, groupKeyOf) {
  const groups = new Map();
  for (const periodTracks of tracksByPeriod) {
    const inPeriod = new Map();
    for (const track of periodTracks) {
      const key = groupKeyOf(track);
      if (!inPeriod.has(key)) {
        inPeriod.set(key, []);
      }
      inPeriod.get(key).push(track);
    }
    for (const [key, tracks] of inPeriod) {
      if (!groups.has(key)) {
        groups.set(key, []);
      }
      groups.get(key).push(tracks);
    }
  }

  const chains = [];
  for (const periodsOfGroup of groups.values()) {
    const template = periodsOfGroup.reduce((best, tracks) => (tracks.length > best.length ? tracks : best));
    for (const [templatePosition, templateTrack] of template.entries()) {
      const chain = { ...templateTrack, segments: [], periodInits: [] };
      let contributions = 0;
      for (const candidates of periodsOfGroup) {
        const track = candidates === template
          ? templateTrack
          : pickChainContinuation(candidates, templateTrack, templatePosition);
        chain.segments.push(...track.segments);
        chain.periodInits.push(...track.periodInits);
        contributions += 1;
        if (track.segmentsTruncated) {
          chain.segmentsTruncated = true;
        }
      }
      chain.isProgressive = contributions > 1 ? false : templateTrack.isProgressive;
      chains.push(chain);
    }
  }
  return chains;
}

/**
 * Parses a DASH MPD XML manifest into a unified stream descriptor compatible with HLS inspection and muxing.
 * Flags DRM-protected (ContentProtection) and dynamic manifests; callers decide whether to refuse them.
 * @param {string} xmlText
 * @param {string} baseUrl
 * @param {{ nowMs?: number | null, liveStartMs?: number | null }} [options] nowMs enables live expansion of
 *   dynamic SegmentTemplate @duration manifests; liveStartMs pins the window anchor across re-parses.
 * @returns {object}
 */
export function parseDashManifest(xmlText, baseUrl, { nowMs = null, liveStartMs = null } = {}) {
  const mpd = parseXmlTree(xmlText);
  if (!mpd || mpd.tag !== 'MPD') {
    throw new Error('INVALID_DASH_MANIFEST');
  }

  const isDynamic = (mpd.attrs.type || 'static').toLowerCase() === 'dynamic';
  // Exact seconds drive segment counts; totalDurationSec stays rounded for display.
  const mpdDurationSec = parseIsoDurationSecExact(mpd.attrs.mediaPresentationDuration);
  const mpdBaseUrl = resolveElementBaseUrl(mpd, baseUrl);
  const mpdConfig = mergeSegmentConfigs(mpd, null, null);

  let encrypted = false;
  let encryptionMethod = 'NONE';
  const variants = [];
  const audioTracks = [];
  let totalDurationSec = Math.round(mpdDurationSec);

  const markProtection = (node) => {
    const method = readContentProtectionMethod(node);
    if (method) {
      encrypted = true;
      encryptionMethod = method;
    }
  };

  const periods = findChildren(mpd, 'Period');
  const liveContext = buildLiveContext(mpd, isDynamic, { nowMs, liveStartMs });
  // Static multi-period manifests derive a missing Period@duration from the Period starts (S-05).
  const deriveStaticDurations = !isDynamic && periods.length > 1;
  const periodBounds = liveContext || deriveStaticDurations ? computePeriodBounds(periods, mpdDurationSec) : [];
  let summedPeriodDurationSec = 0;

  if (periods.length <= 1) {
    for (const [periodIndex, period] of periods.entries()) {
      const periodBaseUrl = resolveElementBaseUrl(period, mpdBaseUrl);
      const periodDurationSec = parseIsoDurationSecExact(period.attrs.duration) || mpdDurationSec;
      const live = buildPeriodLive(liveContext, periodBounds[periodIndex]);
      if (!totalDurationSec && periodDurationSec) {
        totalDurationSec = Math.round(periodDurationSec);
      }
      const periodConfig = mergeSegmentConfigs(period, mpdConfig.template, mpdConfig.list);
      for (const adaptation of findChildren(period, 'AdaptationSet')) {
        collectAdaptationTracks(
          adaptation,
          { baseUrl, periodBaseUrl, periodConfig, periodDurationSec, live, periodIndex },
          { variants, audioTracks, markProtection }
        );
      }
    }
  } else {
    const videoByPeriod = [];
    const audioByPeriod = [];
    for (const [periodIndex, period] of periods.entries()) {
      const periodBaseUrl = resolveElementBaseUrl(period, mpdBaseUrl);
      const periodDurationSec = parseIsoDurationSecExact(period.attrs.duration)
        || (deriveStaticDurations ? boundedPeriodDurationSec(periodBounds[periodIndex]) : 0);
      const live = buildPeriodLive(liveContext, periodBounds[periodIndex]);
      summedPeriodDurationSec += periodDurationSec;
      const periodConfig = mergeSegmentConfigs(period, mpdConfig.template, mpdConfig.list);
      const periodOut = { variants: [], audioTracks: [], markProtection };
      for (const adaptation of findChildren(period, 'AdaptationSet')) {
        collectAdaptationTracks(
          adaptation,
          { baseUrl, periodBaseUrl, periodConfig, periodDurationSec, live, periodIndex },
          periodOut
        );
      }
      videoByPeriod.push(periodOut.variants);
      audioByPeriod.push(periodOut.audioTracks);
    }
    variants.push(...buildRenditionChains(videoByPeriod, videoGroupKey));
    audioTracks.push(...buildRenditionChains(audioByPeriod, audioGroupKey));
    if (!totalDurationSec && summedPeriodDurationSec > 0) {
      totalDurationSec = Math.round(summedPeriodDurationSec);
    }
  }

  const filteredVariants = preferMp4Entries(variants, 'video/mp4')
    .sort((a, b) => (b.width * b.height - a.width * a.height) || (b.bandwidth - a.bandwidth));
  const filteredAudio = preferMp4Entries(audioTracks, 'audio/mp4')
    .sort((a, b) => b.bandwidth - a.bandwidth);

  if (!totalDurationSec && filteredVariants.length > 0) {
    totalDurationSec = Math.round(
      filteredVariants[0].segments.reduce((acc, s) => acc + (s.duration || 0), 0)
    );
  }

  return {
    format: 'dash',
    isMaster: filteredVariants.length > 0,
    isDynamic,
    encrypted,
    encryptionMethod,
    variants: filteredVariants,
    audioTracks: filteredAudio,
    initSegmentUrl: null,
    segments: [],
    totalDurationSec,
    outputExtension: DEFAULT_FILENAMES.HLS_FMP4_EXT
  };
}
