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

import {
  AUDIO_EXTENSIONS,
  CONTENT_LENGTH_PATTERN,
  CONTENT_RANGE_TOTAL_PATTERN,
  DEFAULT_FILENAMES,
  FILENAME_RULES,
  HTTP_STATUS_PARTIAL_CONTENT,
  IMAGE_EXTENSION_ALIASES,
  IMAGE_EXTENSIONS,
  IMAGE_FORMAT_QUERY_PARAMS,
  LIMITS,
  MEDIA_SOURCES,
  MEDIA_TYPES,
  MIME_EXTENSION_MAP,
  MIME_PREFIX_MAP,
  MSE_CONSTANTS,
  NON_MEDIA_MIME_TYPES,
  SEGMENT_EXTENSIONS,
  STREAM_EXTENSIONS,
  STREAM_MIME_TYPES,
  SUBTITLE_EXTENSIONS,
  SUBTITLE_MIME_TYPES,
  VIDEO_EXTENSIONS,
  X_INTEGRATION
} from '../config/constants.js';
import { isWindowsReservedName } from './settings.js';
import { truncateWithoutSplittingSurrogates } from './zip_builder.js';

const EXTENSION_TYPE_TABLE = [
  { extensions: STREAM_EXTENSIONS, type: MEDIA_TYPES.STREAM, isStream: true },
  { extensions: VIDEO_EXTENSIONS, type: MEDIA_TYPES.VIDEO, isStream: false },
  { extensions: IMAGE_EXTENSIONS, type: MEDIA_TYPES.IMAGE, isStream: false },
  { extensions: AUDIO_EXTENSIONS, type: MEDIA_TYPES.AUDIO, isStream: false },
  { extensions: SUBTITLE_EXTENSIONS, type: MEDIA_TYPES.SUBTITLE, isStream: false }
];

const EXTENSION_LOOKUP = new Map(
  EXTENSION_TYPE_TABLE.flatMap(({ extensions, type, isStream }) =>
    extensions.map((ext) => [ext, { type, ext, isStream }])
  )
);

const SEGMENT_SET = new Set(SEGMENT_EXTENSIONS);
const STREAM_MIME_SET = new Set(STREAM_MIME_TYPES);
const SUBTITLE_MIME_SET = new Set(SUBTITLE_MIME_TYPES);
const SUBTITLE_EXT_SET = new Set(SUBTITLE_EXTENSIONS);
const NON_MEDIA_MIME_SET = new Set(NON_MEDIA_MIME_TYPES);
const STREAM_EXT_SET = new Set(STREAM_EXTENSIONS);

const ENDPOINT_WORD_SET = new Set(FILENAME_RULES.ENDPOINT_WORDS);
const GENERIC_VIDEO_WORD_SET = new Set(FILENAME_RULES.GENERIC_VIDEO_WORDS);
const ACTION_LABEL_SET = new Set(FILENAME_RULES.ACTION_LABELS);
const VIDEO_HEIGHT_SET = new Set(FILENAME_RULES.VIDEO_HEIGHTS);
const UTF8_ENCODER = new TextEncoder();

const RASTER_DATA_URI_EXT_MAP = Object.freeze({
  png: 'png',
  jpeg: 'jpg',
  jpg: 'jpg',
  webp: 'webp',
  gif: 'gif',
  avif: 'avif'
});

/**
 * Extracts raster extension from a data:image/(png|jpeg|webp|gif|avif) URI, or empty string.
 * @param {string} rawUrl
 * @returns {string}
 */
export function extractRasterDataUrlExtension(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return '';
  }
  const match = rawUrl.trim().match(/^data:image\/(png|jpeg|jpg|webp|gif|avif)[;,]/i);
  if (!match) {
    return '';
  }
  return RASTER_DATA_URI_EXT_MAP[match[1].toLowerCase()] || '';
}

/**
 * Checks whether a URL is a standalone raster image data URI.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isRasterImageDataUrl(rawUrl) {
  return Boolean(extractRasterDataUrlExtension(rawUrl));
}

/**
 * Extracts a lowercase file extension from a URL pathname, ignoring query params.
 * @param {string} rawUrl
 * @returns {string}
 */
export function extractUrlExtension(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return '';
  }
  if (isSvgDataUrl(rawUrl)) {
    return DEFAULT_FILENAMES.SVG_EXT;
  }
  const rasterDataExt = extractRasterDataUrlExtension(rawUrl);
  if (rasterDataExt) {
    return rasterDataExt;
  }
  if (isMseUrl(rawUrl)) {
    return '';
  }

  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/');
    const lastSegment = segments[segments.length - 1] || '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) {
      return '';
    }
    return lastSegment.slice(dotIndex + 1).toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Normalizes a Content-Type header value by stripping charset or parameters.
 * @param {string} mimeHeader
 * @returns {string}
 */
export function normalizeMimeType(mimeHeader) {
  if (typeof mimeHeader !== 'string') {
    return '';
  }
  return mimeHeader.split(';')[0].trim().toLowerCase();
}

/**
 * Checks whether a URL points to an HTTP(S) resource rather than blob/data.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Checks whether a URL is a standalone SVG data URI (`data:image/svg+xml,...`).
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isSvgDataUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return false;
  }
  return /^data:image\/svg\+xml[;,]/i.test(rawUrl.trim());
}

/**
 * Checks whether a URL can be downloaded via Chrome downloads (HTTP/HTTPS or image data URI).
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isDownloadableMediaUrl(rawUrl) {
  return isHttpUrl(rawUrl) || isSvgDataUrl(rawUrl) || isRasterImageDataUrl(rawUrl);
}

/**
 * Classifies a media URL and optional MIME type into a normalized descriptor.
 * Returns null for unsupported URLs or individual HLS/DASH media segments.
 * @param {string} rawUrl
 * @param {string} [mimeHeader='']
 * @returns {{ type: string, ext: string, isStream: boolean } | null}
 */
export function classifyMedia(rawUrl, mimeHeader = '') {
  if (isSvgDataUrl(rawUrl)) {
    return {
      type: MEDIA_TYPES.IMAGE,
      ext: DEFAULT_FILENAMES.SVG_EXT,
      isStream: false
    };
  }
  const rasterDataExt = extractRasterDataUrlExtension(rawUrl);
  if (rasterDataExt) {
    return {
      type: MEDIA_TYPES.IMAGE,
      ext: rasterDataExt,
      isStream: false
    };
  }
  if (!isHttpUrl(rawUrl)) {
    return null;
  }

  const ext = extractUrlExtension(rawUrl);
  if (ext && SEGMENT_SET.has(ext)) {
    return null;
  }

  const mime = normalizeMimeType(mimeHeader);
  if (mime) {
    if (
      (mime === 'text/plain' || mime === 'application/xml' || mime === 'text/xml') &&
      (STREAM_EXT_SET.has(ext) || SUBTITLE_EXT_SET.has(ext))
    ) {
      return { ...EXTENSION_LOOKUP.get(ext) };
    }
    if (NON_MEDIA_MIME_SET.has(mime) || mime === 'text/plain') {
      return null;
    }
  }
  if (mime && STREAM_MIME_SET.has(mime)) {
    return {
      type: MEDIA_TYPES.STREAM,
      ext: MIME_EXTENSION_MAP[mime] || STREAM_EXTENSIONS[0],
      isStream: true
    };
  }
  if (mime && SUBTITLE_MIME_SET.has(mime)) {
    return {
      type: MEDIA_TYPES.SUBTITLE,
      ext: MIME_EXTENSION_MAP[mime] || SUBTITLE_EXTENSIONS[0],
      isStream: false
    };
  }

  if (ext && EXTENSION_LOOKUP.has(ext)) {
    return { ...EXTENSION_LOOKUP.get(ext) };
  }

  if (mime) {
    for (const [prefix, mediaType] of Object.entries(MIME_PREFIX_MAP)) {
      if (mime.startsWith(prefix)) {
        const mappedExt = MIME_EXTENSION_MAP[mime] || mime.slice(prefix.length).split('+')[0];
        return {
          type: mediaType,
          ext: mappedExt || DEFAULT_FILENAMES.FALLBACK_EXT,
          isStream: false
        };
      }
    }
  }

  return null;
}

// Separators, Windows-forbidden characters, '~' (Chrome rejects it), control characters (C0, DEL, C1),
// noncharacters and Unicode format characters such as ZWJ
const UNSAFE_PATH_CHARS_PATTERN = /[<>:"/\\|?*~\p{Cc}\p{Cf}\p{Noncharacter_Code_Point}]/gu;

/**
 * Removes the separators, dots and spaces a cut can leave at the ends of a segment.
 * @param {string} segment
 * @returns {string}
 */
function trimSegmentEnds(segment) {
  return segment.replace(/^_+/, '').replace(/[_.\s]+$/, '');
}

/**
 * Shortens a base name so that it fits in a UTF-8 byte budget, never inside a code point.
 * @param {string} base
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateToUtf8Bytes(base, maxBytes) {
  if (UTF8_ENCODER.encode(base).length <= maxBytes) {
    return base;
  }
  let used = 0;
  let kept = '';
  for (const codePoint of base) {
    used += UTF8_ENCODER.encode(codePoint).length;
    if (used > maxBytes) {
      break;
    }
    kept += codePoint;
  }
  return trimSegmentEnds(kept);
}

/**
 * Sanitizes a single path segment for safe cross-platform Chrome download paths.
 * @param {string} rawSegment
 * @param {number} maxLength
 * @returns {string}
 */
function sanitizePathSegment(rawSegment, maxLength = LIMITS.MAX_FILENAME_LENGTH) {
  const normalized = String(rawSegment || '')
    .replace(UNSAFE_PATH_CHARS_PATTERN, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[\s_]+/g, '_');
  // Trailing dots go with the trim after the cut: a `\.+$` pass before it is quadratic on a long run of dots.
  const cleaned = trimSegmentEnds(truncateWithoutSplittingSurrogates(normalized, maxLength));
  return isWindowsReservedName(cleaned) ? truncateWithoutSplittingSurrogates(`_${cleaned}`, maxLength) : cleaned;
}

/**
 * Reduces an address, or a title that may be one, to what both forms share.
 * @param {string} text
 * @returns {string}
 */
function toComparableAddress(text) {
  const address = decodeSegment(String(text || '').trim())
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^www\./, '');
  // Walked back by hand: a pattern anchored at the end rereads a run of slashes from each of them.
  let end = address.length;
  while (address[end - 1] === '/') {
    end -= 1;
  }
  return address.slice(0, end);
}

/**
 * Turns a page title into the single folder of the title template.
 * @param {string | undefined} title
 * @param {Array<string | undefined>} [pageAddresses] A browser titles an untitled page with its address.
 * @returns {string} Empty when the title names nothing.
 */
export function buildPageFolderName(title, pageAddresses = []) {
  const whole = String(title || '');
  const isCut = whole.length > LIMITS.MAX_PAGE_TITLE_LENGTH;
  const own = whole.slice(0, LIMITS.MAX_PAGE_TITLE_LENGTH)
    .replace(FILENAME_RULES.PAGE_TITLE_PREFIX_PATTERN, '')
    .trim();
  const comparable = toComparableAddress(own);
  const isAddress = /^https?:\/\//i.test(own) || pageAddresses.some((address) => {
    const other = address ? toComparableAddress(address) : '';
    return Boolean(other) && (isCut ? other.startsWith(comparable) : other === comparable);
  });
  if (!comparable || isAddress) {
    return '';
  }
  // The second trim covers the underscore prefix of a reserved name, which can push the cut further.
  return sanitizePathSegment(own, LIMITS.MAX_PAGE_FOLDER_LENGTH)
    .replace(/[_.\s]+$/, '')
    .replace(FILENAME_RULES.BLOCKED_FOLDER_EXTENSION_PATTERN, '_$1');
}

/**
 * Produces a cross-platform safe filename (or safe forward-slash relative path) with an explicit extension.
 * @param {string} rawName
 * @param {string} fallbackExt
 * @param {{ allowFolders?: boolean }} [options]
 * @returns {string}
 */
export function sanitizeFilename(rawName, fallbackExt = DEFAULT_FILENAMES.FALLBACK_EXT, options = {}) {
  const safeExt = (fallbackExt || DEFAULT_FILENAMES.FALLBACK_EXT)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '') || DEFAULT_FILENAMES.FALLBACK_EXT;

  const rawText = rawName || DEFAULT_FILENAMES.BASE;
  const allowFolders = Boolean(options && options.allowFolders);
  let folderPrefix = '';
  let leafSegment = rawText;

  if (allowFolders && rawText.includes('/')) {
    const parts = rawText.split('/').filter(Boolean);
    if (parts.length > 1) {
      leafSegment = parts[parts.length - 1];
      const safeFolders = parts
        .slice(0, -1)
        .map((segment) => sanitizePathSegment(segment.replace(/^\.+$/, '')))
        .filter((segment) => segment && segment !== '.' && segment !== '..');
      if (safeFolders.length > 0) {
        folderPrefix = `${safeFolders.join('/')}/`;
      }
    }
  }

  const cleanedBase = sanitizePathSegment(leafSegment, LIMITS.MAX_FILENAME_LENGTH);
  const base = cleanedBase || DEFAULT_FILENAMES.BASE;
  const suffix = `.${safeExt}`;
  const stem = base.toLowerCase().endsWith(suffix) ? base.slice(0, -suffix.length) : base;
  const fittedStem = truncateToUtf8Bytes(stem, LIMITS.MAX_FILENAME_LEAF_BYTES - suffix.length);
  // An untouched name keeps the casing of the extension it already carries.
  const finalLeaf = fittedStem === stem && stem !== base ? base : `${fittedStem || DEFAULT_FILENAMES.BASE}${suffix}`;
  return `${folderPrefix}${finalLeaf}`;
}

/**
 * Checks whether a string uses the internal virtual MSE stream scheme.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isMseUrl(rawUrl) {
  return typeof rawUrl === 'string' && rawUrl.startsWith(MSE_CONSTANTS.URL_PREFIX);
}

/**
 * Classifies an MSE codec/MIME header string into a canonical media descriptor.
 * @param {string} mimeHeader
 * @returns {{ type: string, ext: string, isStream: boolean, isMse: boolean }}
 */
export function classifyMseMime(mimeHeader) {
  const mime = normalizeMimeType(mimeHeader);
  const mappedExt = MIME_EXTENSION_MAP[mime];
  if (mime.startsWith('audio/')) {
    return {
      type: MEDIA_TYPES.AUDIO,
      ext: mappedExt || 'm4a',
      isStream: false,
      isMse: true
    };
  }
  return {
    type: MEDIA_TYPES.VIDEO,
    ext: mappedExt || 'mp4',
    isStream: false,
    isMse: true
  };
}

/**
 * Tells whether a whole text names a video quality.
 * @param {string} text
 * @returns {boolean}
 */
function isQualityText(text) {
  return FILENAME_RULES.EXPLICIT_QUALITY_PATTERN.test(text) || VIDEO_HEIGHT_SET.has(text);
}

/**
 * Builds "<title>_<suffix>". The title is cut first, so that the suffix that tells files apart
 * survives the length caps applied later.
 * @param {string} title
 * @param {string} suffix
 * @returns {string}
 */
function joinTitleSuffix(title, suffix) {
  const room = FILENAME_RULES.MAX_TITLE_WITH_SUFFIX_LENGTH - suffix.length - 1;
  const head = title.length > room ? trimSegmentEnds(truncateWithoutSplittingSurrogates(title, room)) : title;
  return `${head}_${suffix}`;
}

/**
 * Cleans a page or item title before it is used as a file name.
 * @param {string | undefined} title
 * @returns {string}
 */
export function cleanMediaTitle(title) {
  return String(title || '').trim().replace(FILENAME_RULES.NOTIFICATION_COUNTER_PATTERN, '');
}

/**
 * Picks the title that names a media: the item's own, unless it is only the text of an action or
 * quality link, else the page's.
 * @param {string | undefined} itemTitle
 * @param {string | undefined} pageTitle
 * @returns {string}
 */
export function resolveNamingTitle(itemTitle, pageTitle) {
  const own = cleanMediaTitle(itemTitle);
  const label = own.normalize('NFC').toLowerCase();
  const isLinkText = ACTION_LABEL_SET.has(label) || isQualityText(label);
  return own && !isLinkText ? own : cleanMediaTitle(pageTitle);
}

/**
 * Percent-decodes a URL path segment once; an invalid sequence keeps the raw text.
 * @param {string} segment
 * @returns {string}
 */
function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Turns decoded text into a bare name: what follows the last separator (a decoded separator must
 * never create a folder), without its extension.
 * @param {string} decoded
 * @returns {string}
 */
function toStem(decoded) {
  const leaf = decoded.normalize('NFC').split(/[/\\]/).pop();
  const dotIndex = leaf.lastIndexOf('.');
  return dotIndex > 0 ? leaf.slice(0, dotIndex) : leaf;
}

/**
 * Looks for the real file name of an endpoint such as "/image?url=...".
 * @param {URLSearchParams} params
 * @returns {string} A usable stem, or an empty string.
 */
function findQueryStem(params) {
  for (const name of FILENAME_RULES.ENDPOINT_NAME_PARAMS) {
    const value = params.get(name) || '';
    // A full address carries an encoded path and its own query; any other value is already plain text.
    const stem = toStem(isHttpUrl(value)
      ? decodeSegment(new URL(value.trim()).pathname.split('/').filter(Boolean).pop() || '')
      : value.split(/[?#]/)[0]);
    if (stem && !ENDPOINT_WORD_SET.has(stem.toLowerCase()) && !FILENAME_RULES.HEX_HASH_PATTERN.test(stem)) {
      return stem;
    }
  }
  return '';
}

/**
 * Applies the rules that only a video or a stream follows: technical names give the title, while a
 * quality or a number keeps itself after the title so that variants and episodes stay apart.
 * @param {string} stem
 * @param {string} title
 * @returns {string} The replacement name, or an empty string to keep the stem.
 */
function nameVideoStem(stem, title) {
  const word = stem.toLowerCase();
  if (GENERIC_VIDEO_WORD_SET.has(word)
    || FILENAME_RULES.CHUNKLIST_VARIANT_PATTERN.test(stem)
    || FILENAME_RULES.UUID_PATTERN.test(stem)) {
    return title;
  }
  if (VIDEO_HEIGHT_SET.has(stem)) {
    return joinTitleSuffix(title, `${stem}p`);
  }
  if (isQualityText(stem) || FILENAME_RULES.BARE_NUMBER_PATTERN.test(stem)) {
    return joinTitleSuffix(title, stem);
  }
  return '';
}

/**
 * Derives a readable filename stem from a URL, page context (e.g. X status), or page title.
 * @param {string} rawUrl
 * @param {string} [pageTitle='']
 * @param {string} [pageUrl='']
 * @param {{ mediaType?: string }} [options] One of MEDIA_TYPES, when the caller knows it.
 * @returns {string}
 */
export function deriveFilenameStem(rawUrl, pageTitle = '', pageUrl = '', { mediaType } = {}) {
  if (pageUrl) {
    try {
      const parsedPage = new URL(pageUrl);
      if (X_INTEGRATION.HOSTNAMES.includes(parsedPage.hostname.toLowerCase())) {
        const tweetMatch = parsedPage.pathname.match(X_INTEGRATION.TWEET_PATH_PATTERN);
        if (tweetMatch) {
          return `${tweetMatch[1]}_${tweetMatch[2]}`;
        }
      }
    } catch {
      // Ignore malformed pageUrl
    }
  }

  if (isMseUrl(rawUrl) || isSvgDataUrl(rawUrl) || isRasterImageDataUrl(rawUrl)) {
    return pageTitle || DEFAULT_FILENAMES.BASE;
  }

  let stem = '';
  try {
    const parsed = new URL(rawUrl);
    stem = toStem(decodeSegment(parsed.pathname.split('/').filter(Boolean).pop() || ''));
    if (ENDPOINT_WORD_SET.has(stem.toLowerCase())) {
      stem = findQueryStem(parsed.searchParams) || stem;
    }
  } catch {
    // Fall back to the page title below
  }

  if (!pageTitle || !stem) {
    return stem || pageTitle || DEFAULT_FILENAMES.BASE;
  }
  if (mediaType === MEDIA_TYPES.VIDEO || mediaType === MEDIA_TYPES.STREAM) {
    const videoName = nameVideoStem(stem, pageTitle);
    if (videoName) {
      return videoName;
    }
  }
  if (FILENAME_RULES.HEX_HASH_PATTERN.test(stem)) {
    return pageTitle;
  }
  // The minimum is about ASCII: two characters of another script can be a whole name.
  if (stem.length < FILENAME_RULES.MIN_STEM_LENGTH && /^[\x00-\x7f]*$/.test(stem)) {
    return FILENAME_RULES.SHORT_NUMBER_PATTERN.test(stem)
      ? joinTitleSuffix(pageTitle, stem.padStart(FILENAME_RULES.SHORT_NUMBER_PAD, '0'))
      : pageTitle;
  }
  return stem;
}

/**
 * Resolves the size of the whole media from the response headers of one request. A partial response
 * (206) only announces the length of its range, so the total comes from Content-Range there.
 * @param {{ statusCode: number, contentLength?: string, contentRange?: string }} headers
 * @returns {number} A safe non-negative integer, 0 when the size is unknown.
 */
export function resolveMediaSizeBytes({ statusCode, contentLength = '', contentRange = '' }) {
  const raw = statusCode === HTTP_STATUS_PARTIAL_CONTENT
    ? (CONTENT_RANGE_TOTAL_PATTERN.exec(String(contentRange).trim()) || [])[1]
    : (CONTENT_LENGTH_PATTERN.exec(String(contentLength).trim()) || [])[0];
  const size = Number(raw || 0);
  return Number.isSafeInteger(size) ? size : 0;
}

/**
 * Merges and deduplicates media entries by URL, preferring richer metadata.
 * @param {Array<object>} items
 * @returns {Array<object>}
 */
export function deduplicateMedia(items) {
  const byUrl = new Map();

  for (const item of items) {
    if (!item || !item.url) {
      continue;
    }
    const existing = byUrl.get(item.url);
    if (!existing) {
      byUrl.set(item.url, { ...item });
      continue;
    }
    const keepNetworkStream = existing.source === MEDIA_SOURCES.NETWORK
      && existing.isStream
      && item.source === MEDIA_SOURCES.DOM
      && !item.isStream;
    byUrl.set(item.url, {
      ...existing,
      ...item,
      type: keepNetworkStream ? existing.type : (item.type || existing.type),
      ext: keepNetworkStream ? existing.ext : (item.ext || existing.ext),
      isStream: keepNetworkStream ? existing.isStream : Boolean(item.isStream || existing.isStream),
      source: existing.source === MEDIA_SOURCES.NETWORK ? MEDIA_SOURCES.NETWORK : item.source,
      mimeType: item.mimeType || existing.mimeType || '',
      width: item.width || existing.width || 0,
      height: item.height || existing.height || 0,
      sizeBytes: item.sizeBytes || existing.sizeBytes || 0,
      title: item.title || existing.title || '',
      referer: item.referer || existing.referer || '',
      isMse: Boolean(item.isMse || existing.isMse),
      mseId: item.mseId || existing.mseId || '',
      blobUrl: item.blobUrl || existing.blobUrl || '',
      svgMarkup: item.svgMarkup || existing.svgMarkup || ''
    });
  }

  return Array.from(byUrl.values());
}

/**
 * Drops the network copies of images the DOM scan already lists under another address, and hands their
 * extension and MIME type (never their size) to the card that stands for them. Also drops the network
 * images the scan rejected for their displayed size and accepted nowhere.
 * @param {Array<object>} items Deduplicated media entries.
 * @param {Array<object>} domItems Every DOM entry of every frame, with its alternateUrls.
 * @param {Array<string>} [rejectedUrls=[]] Addresses rejected for their displayed size, in any frame.
 * @returns {Array<object>}
 */
export function pruneDomCoveredImages(items, domItems, rejectedUrls = []) {
  const namedUrls = new Set(domItems.map((item) => item.url));
  const coveredBy = new Map();
  for (const item of domItems) {
    for (const url of item.alternateUrls || []) {
      if (!coveredBy.has(url)) {
        coveredBy.set(url, item.url);
      }
    }
  }

  const rejected = new Set(rejectedUrls);
  const byUrl = new Map(items.map((item) => [item.url, { ...item }]));
  for (const item of items) {
    if (item.type !== MEDIA_TYPES.IMAGE || item.source !== MEDIA_SOURCES.NETWORK || namedUrls.has(item.url)) {
      continue;
    }
    const survivor = byUrl.get(coveredBy.get(item.url));
    if (survivor) {
      // The format the address itself names wins, and the type of another format does not follow.
      const named = readImageFormatExtension(survivor.url);
      survivor.ext = survivor.ext || named || item.ext;
      if (!named || named === item.ext) {
        survivor.mimeType = survivor.mimeType || item.mimeType;
      }
    }
    // A vector image is never pruned for its size, whatever its address looks like.
    if (survivor || (rejected.has(item.url) && item.ext !== DEFAULT_FILENAMES.SVG_EXT)) {
      byUrl.delete(item.url);
    }
  }
  return [...byUrl.values()];
}

/**
 * Image extension named by the format parameter of an address.
 * @param {string} rawUrl
 * @returns {string} Empty when the query names no known image format.
 */
export function readImageFormatExtension(rawUrl) {
  try {
    const query = new URL(rawUrl).searchParams;
    for (const name of IMAGE_FORMAT_QUERY_PARAMS) {
      const format = (query.get(name) || '').toLowerCase();
      const ext = IMAGE_EXTENSION_ALIASES[format] || format;
      if (IMAGE_EXTENSIONS.includes(ext)) {
        return ext;
      }
    }
  } catch {
    // Not a parsable address: no format to read
  }
  return '';
}
