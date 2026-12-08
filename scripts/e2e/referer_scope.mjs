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

/*
 * Fixture for the "referer-scope" end-to-end flow: an HLS VOD stream whose master and media
 * playlists live on one loopback host (127.0.0.1) while the init segment and every media segment
 * are absolute URLs on a second loopback host (127.0.0.2, its own listener and port). The master
 * playlist never names the second host, so it is unknown until the media playlist is read.
 *
 * Every request under /referer/ is refused with 403 unless its Referer header equals, byte for
 * byte, the page URL the download was started from. Each request is logged as
 * { host, path, referer } so that a run can prove which host was reached and with which Referer.
 *
 * The pure helpers (page URL, playlists, log filtering, Referer check, failure description) take
 * no I/O and are unit tested in tests/e2e_helpers.test.js. Only Node built-ins are used.
 */

import http from 'node:http';
import {
  VOD_SEGMENT_COUNT,
  buildFmp4Init,
  buildFmp4Segment
} from './fixtures.mjs';

/** Host of the first listener (master and media playlists). */
export const REFERER_FIRST_HOST = '127.0.0.1';
/** Host of the second listener (init and segments). A different host from the first on purpose. */
export const REFERER_SECOND_HOST = '127.0.0.2';
/** Path prefix under which every request must carry the expected Referer. */
export const REFERER_PATH_PREFIX = '/referer/';
export const PATH_REFERER_MASTER = `${REFERER_PATH_PREFIX}master.m3u8`;
export const PATH_REFERER_MEDIA = `${REFERER_PATH_PREFIX}media.m3u8`;
export const PATH_REFERER_INIT = `${REFERER_PATH_PREFIX}init.mp4`;
/** Path of the page the download is started from (the fixture page of both runners). */
export const REFERER_PAGE_PATH = '/page.html';

const MEDIA_PLAYLIST_NAME = 'media.m3u8';
const SEGMENT_PATH = /^\/referer\/seg\/(\d+)\.m4s$/;
const MIME_HLS = 'application/vnd.apple.mpegurl';
const MIME_MP4 = 'video/mp4';
const MIME_TEXT = 'text/plain';
const CACHE_CONTROL_VALUE = 'no-store';
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const ROUTE_BASE_URL = 'http://fixture.invalid';
const BANDWIDTH_BPS = 800000;
const RESOLUTION = '320x240';
const SEGMENT_DURATION_SECONDS = '1.000';
const TARGET_DURATION_SECONDS = 1;
const HLS_VERSION = 7;
const NONE_LABEL = '(none)';
const HOST_HEADER_PORT_PATTERN = /:\d+$/;
const BRACKETED_HOST_PATTERN = /^\[(.*)\]$/;

/**
 * Builds the page URL a referer-scope download is started from, and therefore the exact
 * Referer value the server expects.
 * @param {string} baseUrl Origin of the first listener.
 * @returns {string}
 */
export function buildRefererPageUrl(baseUrl) {
  return `${baseUrl}${REFERER_PAGE_PATH}`;
}

/**
 * Tells whether a path is under the Referer gate.
 * @param {string} pathname
 * @returns {boolean}
 */
export function isRefererPath(pathname) {
  return typeof pathname === 'string' && pathname.startsWith(REFERER_PATH_PREFIX);
}

/**
 * Extracts the host name of a Host header value, without its port. The name is returned as
 * received: nothing here maps one loopback host to another.
 * @param {string|undefined} hostHeader
 * @returns {string} The host name, or '' when the header is missing.
 */
export function extractHostname(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) {
    return '';
  }
  const withoutPort = hostHeader.replace(HOST_HEADER_PORT_PATTERN, '');
  const bracketed = BRACKETED_HOST_PATTERN.exec(withoutPort);
  return bracketed ? bracketed[1] : withoutPort;
}

/**
 * Decides whether a received Referer satisfies the gate: it must equal the expected page URL
 * exactly. A missing value, a lookalike (trailing slash, other host name) or an empty expectation
 * is refused.
 * @param {string|undefined} received
 * @param {string} expected
 * @returns {boolean}
 */
export function isRefererAccepted(received, expected) {
  return typeof expected === 'string'
    && expected !== ''
    && typeof received === 'string'
    && received === expected;
}

/**
 * Keeps the entries of a request log that were made under the Referer gate.
 * @param {Array<{host: string, path: string, referer: string}>|null|undefined} log
 * @returns {Array<{host: string, path: string, referer: string}>}
 */
export function filterRefererLog(log) {
  return Array.isArray(log) ? log.filter((entry) => isRefererPath(entry.path)) : [];
}

/**
 * Counts the gated requests that reached one exact host.
 * @param {Array<{host: string, path: string, referer: string}>} log
 * @param {string} host
 * @returns {number}
 */
export function countRefererRequestsOnHost(log, host) {
  return filterRefererLog(log).filter((entry) => entry.host === host).length;
}

/**
 * Lists the gated requests whose Referer is not the expected page URL.
 * @param {Array<{host: string, path: string, referer: string}>} log
 * @param {string} expected
 * @returns {Array<{host: string, path: string, referer: string}>}
 */
export function findRefererViolations(log, expected) {
  return filterRefererLog(log).filter((entry) => !isRefererAccepted(entry.referer, expected));
}

/**
 * Describes, for each host, how many gated requests arrived, how many the gate refused and which
 * Referer values were received, next to the expected one. Meant for failure messages.
 * @param {Array<{host: string, path: string, referer: string}>} log
 * @param {string} expected
 * @returns {string}
 */
export function describeRefererLog(log, expected) {
  const gated = filterRefererLog(log);
  const header = `expected Referer "${expected}"`;
  if (gated.length === 0) {
    return `${header}; no request reached the gated paths`;
  }
  const byHost = new Map();
  for (const entry of gated) {
    const state = byHost.get(entry.host) || { total: 0, refused: 0, referers: new Map() };
    state.total += 1;
    if (!isRefererAccepted(entry.referer, expected)) {
      state.refused += 1;
    }
    const label = entry.referer ? `"${entry.referer}"` : NONE_LABEL;
    state.referers.set(label, (state.referers.get(label) || 0) + 1);
    byHost.set(entry.host, state);
  }
  const lines = [header];
  for (const [host, state] of byHost) {
    const received = [...state.referers].map(([label, count]) => `received ${label} x${count}`).join(', ');
    lines.push(`  ${host}: ${state.total} request(s), ${state.refused} refused; ${received}`);
  }
  return lines.join('\n');
}

/**
 * Renders the master playlist: one variant, a relative URI, and no host at all.
 * @returns {string}
 */
export function renderRefererMaster() {
  return [
    '#EXTM3U',
    `#EXT-X-STREAM-INF:BANDWIDTH=${BANDWIDTH_BPS},RESOLUTION=${RESOLUTION}`,
    MEDIA_PLAYLIST_NAME,
    ''
  ].join('\n');
}

/**
 * Renders the media playlist: a VOD whose init segment and segments are absolute URLs on the
 * second host.
 * @param {string} secondBaseUrl Origin of the second listener, for example http://127.0.0.2:4001.
 * @returns {string}
 */
export function renderRefererMedia(secondBaseUrl) {
  const lines = [
    '#EXTM3U',
    `#EXT-X-VERSION:${HLS_VERSION}`,
    `#EXT-X-TARGETDURATION:${TARGET_DURATION_SECONDS}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="${secondBaseUrl}${PATH_REFERER_INIT}"`
  ];
  for (let i = 0; i < VOD_SEGMENT_COUNT; i += 1) {
    lines.push(`#EXTINF:${SEGMENT_DURATION_SECONDS},`, `${secondBaseUrl}${REFERER_PATH_PREFIX}seg/${i}.m4s`);
  }
  lines.push('#EXT-X-ENDLIST');
  return `${lines.join('\n')}\n`;
}

/**
 * Creates the route handler of the referer-scope stream. The same handler serves both listeners.
 * @returns {{
 *   handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean,
 *   log: Array<{host: string, path: string, referer: string}>,
 *   configure: (settings: { expectedReferer: string, secondBaseUrl: string }) => void,
 *   reset: () => void
 * }} `log` is emptied in place by reset(), so a reference held by a caller stays valid.
 */
export function createRefererRoutes() {
  const log = [];
  const settings = { expectedReferer: '', secondBaseUrl: '' };

  function configure({ expectedReferer, secondBaseUrl }) {
    settings.expectedReferer = typeof expectedReferer === 'string' ? expectedReferer : '';
    settings.secondBaseUrl = typeof secondBaseUrl === 'string' ? secondBaseUrl : '';
  }

  function reset() {
    log.length = 0;
    settings.expectedReferer = '';
    settings.secondBaseUrl = '';
  }

  function send(res, status, contentType, body) {
    const headers = { 'Cache-Control': CACHE_CONTROL_VALUE, 'Content-Type': contentType };
    if (typeof body !== 'string') {
      headers['Content-Length'] = body.byteLength;
    }
    res.writeHead(status, headers);
    res.end(body);
  }

  function handle(req, res) {
    if (req.method !== 'GET') {
      return false;
    }
    const { pathname } = new URL(req.url, ROUTE_BASE_URL);
    if (!isRefererPath(pathname)) {
      return false;
    }
    const received = typeof req.headers.referer === 'string' ? req.headers.referer : '';
    log.push({ host: extractHostname(req.headers.host), path: pathname, referer: received });
    if (!isRefererAccepted(received, settings.expectedReferer)) {
      send(res, HTTP_FORBIDDEN, MIME_TEXT, 'referer refused');
      return true;
    }
    if (pathname === PATH_REFERER_MASTER) {
      send(res, HTTP_OK, MIME_HLS, renderRefererMaster());
      return true;
    }
    if (pathname === PATH_REFERER_MEDIA) {
      send(res, HTTP_OK, MIME_HLS, renderRefererMedia(settings.secondBaseUrl));
      return true;
    }
    if (pathname === PATH_REFERER_INIT) {
      send(res, HTTP_OK, MIME_MP4, Buffer.from(buildFmp4Init()));
      return true;
    }
    const match = SEGMENT_PATH.exec(pathname);
    if (match && Number(match[1]) < VOD_SEGMENT_COUNT) {
      send(res, HTTP_OK, MIME_MP4, Buffer.from(buildFmp4Segment(Number(match[1]))));
      return true;
    }
    send(res, HTTP_NOT_FOUND, MIME_TEXT, 'not found');
    return true;
  }

  return { handle, log, configure, reset };
}

/**
 * Starts a listener of the given request handler on the second loopback host, on its own port.
 * A host that cannot be bound (for example 127.0.0.2 on a system that only owns 127.0.0.1) does
 * not throw: it yields a skip reason, so that the caller reports the case as SKIPPED.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void} handler
 * @param {string} [host=REFERER_SECOND_HOST]
 * @returns {Promise<{ server: import('node:http').Server, baseUrl: string } | { skipped: string }>}
 */
export function listenOnSecondHost(handler, host = REFERER_SECOND_HOST) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    const onBindError = (err) => {
      resolve({ skipped: `cannot listen on ${host}: ${err && err.code ? err.code : err && err.message ? err.message : err}` });
    };
    server.once('error', onBindError);
    server.listen(0, host, () => {
      server.off('error', onBindError);
      resolve({ server, baseUrl: `http://${host}:${server.address().port}` });
    });
  });
}
