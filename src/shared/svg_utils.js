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

const SVG_XML_NS = 'http://www.w3.org/2000/svg';

/**
 * Escapes special regular-expression characters inside an identifier string.
 * @param {string} value
 * @returns {string}
 */
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits a potential SVG sprite reference URL into base URL and symbol fragment identifier.
 * @param {string} rawUrl
 * @returns {{ baseUrl: string, symbolId: string }}
 */
export function splitSvgSpriteUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.startsWith('data:')) {
    return { baseUrl: rawUrl || '', symbolId: '' };
  }
  const hashIdx = rawUrl.indexOf('#');
  if (hashIdx < 0) {
    return { baseUrl: rawUrl, symbolId: '' };
  }
  let symbolId = rawUrl.slice(hashIdx + 1).trim();
  try {
    symbolId = decodeURIComponent(symbolId);
  } catch {
    // Keep raw fragment when percent-encoding is malformed
  }
  return {
    baseUrl: rawUrl.slice(0, hashIdx),
    symbolId
  };
}

/**
 * Decodes an inline `data:image/svg+xml` URI into raw UTF-8 SVG markup.
 * @param {string} dataUrl
 * @returns {string}
 */
export function decodeSvgDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') {
    return '';
  }
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) {
    return '';
  }
  const header = dataUrl.slice(0, commaIdx).toLowerCase();
  const body = dataUrl.slice(commaIdx + 1);
  if (header.includes(';base64')) {
    try {
      if (typeof atob === 'function') {
        const binary = atob(body.replace(/\s+/g, ''));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        if (typeof TextDecoder === 'function') {
          return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        }
        return binary;
      }
      return Buffer.from(body, 'base64').toString('utf8');
    } catch {
      return '';
    }
  }
  try {
    return decodeURIComponent(body);
  } catch {
    return body;
  }
}

const WHITESPACE_CHAR = /\s/;
const EVENT_ATTRIBUTE_TAIL = /on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/iy;
const SCRIPT_HREF_TAIL = /(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^']*')/iy;
const DEFS_CLOSE_PATTERN = /<\/defs>/iy;

/**
 * Tells whether the character at `index` is whitespace under the same definition as the \s class.
 * @param {string} text
 * @param {number} index
 * @returns {boolean}
 */
function isWhitespaceAt(text, index) {
  return WHITESPACE_CHAR.test(text[index]);
}

/**
 * Returns the end of the whitespace run that starts at `from`.
 * @param {string} text
 * @param {number} from
 * @returns {number}
 */
function skipWhitespace(text, from) {
  let pos = from;
  while (pos < text.length && isWhitespaceAt(text, pos)) {
    pos += 1;
  }
  return pos;
}

/**
 * Finds the first '>' at or after a position, remembering the last answer so a run of unterminated
 * openers asks the question once instead of rescanning the rest of the input each time.
 * @param {string} text
 * @returns {(from: number) => number}
 */
function createNextGreaterThanFinder(text) {
  let cachedFrom = -1;
  let cachedAt = -1;
  return (from) => {
    if (cachedFrom !== -1 && from >= cachedFrom && (cachedAt === -1 || cachedAt >= from)) {
      return cachedAt;
    }
    cachedFrom = from;
    cachedAt = text.indexOf('>', from);
    return cachedAt;
  };
}

/**
 * Removes every span that starts at a literal opener and ends at the first closer after it, in one forward
 * pass. An opener whose closer is absent ends the pass: no later opener can find one either.
 * @param {string} text
 * @param {string} opener
 * @param {string} closer
 * @returns {string}
 */
function stripLiteralSpans(text, opener, closer) {
  const parts = [];
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf(opener, pos);
    if (open === -1) {
      break;
    }
    const close = text.indexOf(closer, open + opener.length);
    if (close === -1) {
      break;
    }
    parts.push(text.slice(pos, open));
    pos = close + closer.length;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

/**
 * Removes `<name ...> ... </name>` blocks (case-insensitive), then optionally `<name .../>` tags.
 * Both passes are forward-only, and an absent closer is never searched for again.
 * @param {string} text
 * @param {string} name
 * @param {{ selfClosing: boolean }} options
 * @returns {string}
 */
function stripNamedElements(text, name, { selfClosing }) {
  const openPattern = new RegExp(`<${name}\\b`, 'gi');
  const closePattern = new RegExp(`<\\/${name}>`, 'gi');
  let working = text;

  const parts = [];
  let pos = 0;
  const nextGreaterThan = createNextGreaterThanFinder(working);
  for (;;) {
    openPattern.lastIndex = pos;
    const open = openPattern.exec(working);
    if (!open) {
      break;
    }
    const tagEnd = nextGreaterThan(open.index + open[0].length);
    if (tagEnd === -1) {
      break;
    }
    closePattern.lastIndex = tagEnd + 1;
    const close = closePattern.exec(working);
    if (!close) {
      break;
    }
    parts.push(working.slice(pos, open.index));
    pos = close.index + close[0].length;
  }
  parts.push(working.slice(pos));
  working = parts.join('');
  if (!selfClosing) {
    return working;
  }

  const kept = [];
  pos = 0;
  let searchFrom = 0;
  const nextTagEnd = createNextGreaterThanFinder(working);
  const lastNonWhitespaceBefore = new Map();
  const lastNonWhitespaceIndex = (tagEnd) => {
    if (!lastNonWhitespaceBefore.has(tagEnd)) {
      let index = tagEnd - 1;
      while (index >= 0 && isWhitespaceAt(working, index)) {
        index -= 1;
      }
      lastNonWhitespaceBefore.set(tagEnd, index);
    }
    return lastNonWhitespaceBefore.get(tagEnd);
  };
  for (;;) {
    openPattern.lastIndex = searchFrom;
    const open = openPattern.exec(working);
    if (!open) {
      break;
    }
    const nameEnd = open.index + open[0].length;
    const tagEnd = nextTagEnd(nameEnd);
    if (tagEnd === -1) {
      break;
    }
    const slashAt = lastNonWhitespaceIndex(tagEnd);
    if (slashAt >= nameEnd && working[slashAt] === '/') {
      kept.push(working.slice(pos, open.index));
      pos = tagEnd + 1;
      searchFrom = pos;
    } else {
      searchFrom = open.index + 1;
    }
  }
  kept.push(working.slice(pos));
  return kept.join('');
}

/**
 * Removes `<!DOCTYPE ...>` declarations in one forward pass.
 * @param {string} text
 * @returns {string}
 */
function stripDoctypes(text) {
  const openPattern = /<!DOCTYPE/gi;
  const nextGreaterThan = createNextGreaterThanFinder(text);
  const parts = [];
  let pos = 0;
  for (;;) {
    openPattern.lastIndex = pos;
    const open = openPattern.exec(text);
    if (!open) {
      break;
    }
    const close = nextGreaterThan(open.index + open[0].length);
    if (close === -1) {
      break;
    }
    parts.push(text.slice(pos, open.index));
    pos = close + 1;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

/**
 * Removes `<?xml ... ?>` prologs in one forward pass.
 * @param {string} text
 * @returns {string}
 */
function stripXmlProlog(text) {
  const openPattern = /<\?xml/gi;
  const parts = [];
  let pos = 0;
  for (;;) {
    openPattern.lastIndex = pos;
    const open = openPattern.exec(text);
    if (!open) {
      break;
    }
    const close = text.indexOf('?>', open.index + open[0].length);
    if (close === -1) {
      break;
    }
    parts.push(text.slice(pos, open.index));
    pos = close + 2;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

/**
 * Removes every whitespace run that is followed by a match of the sticky `tailPattern`, together with that
 * match. Each whitespace run is examined once, so long runs of spaces stay linear.
 * @param {string} text
 * @param {RegExp} tailPattern A sticky pattern that matches what follows the whitespace.
 * @returns {string}
 */
function stripWhitespaceLedMatches(text, tailPattern) {
  const parts = [];
  let copyFrom = 0;
  let pos = 0;
  while (pos < text.length) {
    if (!isWhitespaceAt(text, pos)) {
      pos += 1;
      continue;
    }
    const runEnd = skipWhitespace(text, pos);
    tailPattern.lastIndex = runEnd;
    const match = tailPattern.exec(text);
    if (match) {
      parts.push(text.slice(copyFrom, pos));
      copyFrom = runEnd + match[0].length;
      pos = copyFrom;
    } else {
      pos = runEnd;
    }
  }
  parts.push(text.slice(copyFrom));
  return parts.join('');
}

/**
 * Removes `<defs ...>` elements that hold nothing but whitespace.
 * @param {string} text
 * @returns {string}
 */
function stripEmptyDefs(text) {
  const openPattern = /<defs\b/gi;
  const nextGreaterThan = createNextGreaterThanFinder(text);
  const parts = [];
  let pos = 0;
  let searchFrom = 0;
  let memoTagEnd = -2;
  let memoCloseAt = -1;
  for (;;) {
    openPattern.lastIndex = searchFrom;
    const open = openPattern.exec(text);
    if (!open) {
      break;
    }
    const tagEnd = nextGreaterThan(open.index + open[0].length);
    if (tagEnd === -1) {
      break;
    }
    if (tagEnd !== memoTagEnd) {
      memoTagEnd = tagEnd;
      const afterWhitespace = skipWhitespace(text, tagEnd + 1);
      DEFS_CLOSE_PATTERN.lastIndex = afterWhitespace;
      memoCloseAt = DEFS_CLOSE_PATTERN.test(text) ? afterWhitespace + '</defs>'.length : -1;
    }
    if (memoCloseAt === -1) {
      searchFrom = open.index + 1;
      continue;
    }
    parts.push(text.slice(pos, open.index));
    pos = memoCloseAt;
    searchFrom = pos;
  }
  parts.push(text.slice(pos));
  return parts.join('');
}

/**
 * Removes whitespace that sits between a '>' and the next '<'.
 * @param {string} text
 * @returns {string}
 */
function collapseInterTagWhitespace(text) {
  const parts = [];
  let copyFrom = 0;
  let pos = 0;
  while (pos < text.length) {
    if (!isWhitespaceAt(text, pos)) {
      pos += 1;
      continue;
    }
    const runEnd = skipWhitespace(text, pos);
    if (pos > 0 && text[pos - 1] === '>' && text[runEnd] === '<') {
      parts.push(text.slice(copyFrom, pos));
      copyFrom = runEnd;
    }
    pos = runEnd;
  }
  parts.push(text.slice(copyFrom));
  return parts.join('');
}

/**
 * Strips prologs, comments, metadata blocks, active scripts/foreignObjects,
 * inline event attributes, javascript: hrefs, empty defs, and redundant whitespace.
 * Every step is a single forward pass, so hostile input (long space runs, repeated unterminated
 * openers) cannot make it quadratic.
 * @param {string} svgXml
 * @returns {string}
 */
export function optimizeSvgMarkup(svgXml) {
  if (typeof svgXml !== 'string') {
    return '';
  }
  let cleaned = svgXml.replace(/^\uFEFF/, '');
  cleaned = stripXmlProlog(cleaned);
  cleaned = stripDoctypes(cleaned);
  cleaned = stripLiteralSpans(cleaned, '<!--', '-->');
  cleaned = stripNamedElements(cleaned, 'metadata', { selfClosing: false });
  cleaned = stripNamedElements(cleaned, 'script', { selfClosing: true });
  cleaned = stripNamedElements(cleaned, 'foreignObject', { selfClosing: true });
  cleaned = stripWhitespaceLedMatches(cleaned, EVENT_ATTRIBUTE_TAIL);
  cleaned = stripWhitespaceLedMatches(cleaned, SCRIPT_HREF_TAIL);
  cleaned = stripEmptyDefs(cleaned);
  cleaned = collapseInterTagWhitespace(cleaned);
  return cleaned.trim();
}

/**
 * Extracts a targeted `<symbol id="...">` from an external SVG sprite into a standalone SVG document.
 * Preserves sprite `<defs>` blocks and `<symbol viewBox>` when present, then optimizes output.
 * Returns empty string if the symbol cannot be located.
 * @param {string} spriteXml
 * @param {string} symbolId
 * @returns {string}
 */
export function extractSymbolFromSvgSprite(spriteXml, symbolId) {
  if (typeof spriteXml !== 'string' || !spriteXml || !symbolId) {
    return '';
  }
  const cleanId = escapeRegex(symbolId.trim());
  if (!cleanId) {
    return '';
  }
  const symbolRegex = new RegExp(
    `<symbol\\b([^>]*\\bid\\s*=\\s*(?:"${cleanId}"|'${cleanId}')[^>]*)>([\\s\\S]*?)<\\/symbol>`,
    'i'
  );
  const match = symbolRegex.exec(spriteXml);
  if (!match) {
    return '';
  }
  const openAttrs = match[1] || '';
  const innerBody = match[2] || '';
  const viewBoxMatch = /\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(openAttrs);
  const viewBoxValue = viewBoxMatch ? (viewBoxMatch[1] || viewBoxMatch[2] || '').trim() : '';
  const viewBoxAttr = viewBoxValue ? ` viewBox="${viewBoxValue}"` : '';

  const defsMatches = spriteXml.match(/<defs\b[^>]*>[\s\S]*?<\/defs>/gi) || [];
  const defsBlock = defsMatches.join('');

  const standalone = `<svg xmlns="${SVG_XML_NS}"${viewBoxAttr}>${defsBlock}${innerBody}</svg>`;
  return optimizeSvgMarkup(standalone);
}

const SKIP_SVG_COLORS = new Set(['none', 'transparent', 'currentcolor', 'inherit', 'initial', 'unset']);

/**
 * Normalizes a CSS/SVG hex or rgb() color string to lowercase `#rrggbb` when possible.
 * Returns empty string for non-paint keywords (`none`, `transparent`, `currentColor`, `url(...)`).
 * @param {string} rawColor
 * @returns {string}
 */
export function normalizeSvgColor(rawColor) {
  if (typeof rawColor !== 'string') {
    return '';
  }
  const clean = rawColor.trim().toLowerCase();
  if (!clean || SKIP_SVG_COLORS.has(clean) || clean.startsWith('url(') || clean.startsWith('var(')) {
    return '';
  }
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(clean);
  if (hexMatch) {
    const digits = hexMatch[1];
    if (digits.length === 3 || digits.length === 4) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
    }
    return `#${digits.slice(0, 6)}`;
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/i.exec(clean);
  if (rgbMatch) {
    const toHex = (n) => Math.min(255, Math.max(0, Number(n))).toString(16).padStart(2, '0');
    return `#${toHex(rgbMatch[1])}${toHex(rgbMatch[2])}${toHex(rgbMatch[3])}`;
  }
  return clean;
}

/**
 * Extracts a deduplicated ordered color palette (`#rrggbb` / CSS named colors) from SVG markup.
 * Inspects `fill`, `stroke`, `stop-color`, and inline `style` paint declarations.
 * @param {string} svgXml
 * @returns {string[]}
 */
export function extractSvgPalette(svgXml) {
  if (typeof svgXml !== 'string' || !svgXml) {
    return [];
  }
  const seen = new Set();
  const attrRegex = /\b(?:fill|stroke|stop-color)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let match;
  while ((match = attrRegex.exec(svgXml)) !== null) {
    const norm = normalizeSvgColor(match[1] ?? match[2] ?? '');
    if (norm) {
      seen.add(norm);
    }
  }

  const styleRegex = /\b(?:fill|stroke|stop-color)\s*:\s*([^;}"']+)/gi;
  while ((match = styleRegex.exec(svgXml)) !== null) {
    const norm = normalizeSvgColor(match[1] || '');
    if (norm) {
      seen.add(norm);
    }
  }
  return Array.from(seen);
}

/**
 * Replaces occurrences of `targetColor` inside SVG paint attributes and inline CSS styles.
 * @param {string} svgXml
 * @param {string} targetColor
 * @param {string} newColor
 * @returns {string}
 */
export function replaceSvgColor(svgXml, targetColor, newColor) {
  if (typeof svgXml !== 'string' || !svgXml || !targetColor || !newColor) {
    return svgXml || '';
  }
  const normalizedTarget = normalizeSvgColor(targetColor);
  if (!normalizedTarget) {
    return svgXml;
  }
  const cleanReplacement = String(newColor).trim();

  let updated = svgXml.replace(
    /(\b(?:fill|stroke|stop-color)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,
    (full, prefix, dq, sq) => {
      const val = dq ?? sq ?? '';
      return normalizeSvgColor(val) === normalizedTarget ? `${prefix}"${cleanReplacement}"` : full;
    }
  );

  updated = updated.replace(
    /(\b(?:fill|stroke|stop-color)\s*:\s*)([^;}"']+)/gi,
    (full, prefix, val) => (
      normalizeSvgColor(val) === normalizedTarget ? `${prefix}${cleanReplacement}` : full
    )
  );

  return updated;
}

/**
 * Converts all explicit paint colors in SVG markup to `currentColor`.
 * @param {string} svgXml
 * @returns {string}
 */
export function convertSvgToCurrentColor(svgXml) {
  if (typeof svgXml !== 'string' || !svgXml) {
    return svgXml || '';
  }
  let updated = svgXml;
  for (const color of extractSvgPalette(svgXml)) {
    updated = replaceSvgColor(updated, color, 'currentColor');
  }
  return updated;
}
