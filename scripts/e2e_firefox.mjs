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
 * Headless Firefox end-to-end smoke check for the packaged Firefox build.
 *
 * Usage:
 *   node scripts/e2e_firefox.mjs [--strict]
 *
 * The script packages the Firefox zip into a temp directory, launches a headless
 * Firefox with a throwaway profile, installs the zip as a temporary add-on over
 * WebDriver BiDi, and sends runtime messages from an extension page to the
 * background to exercise the features that rely on the offscreen work:
 * image conversion, HLS subtitles, audio export, animated GIF, ZIP batch, and
 * the clean TAB_CAPTURE_UNAVAILABLE error code.
 *
 * It then grants the <all_urls> host permission (content scripts and cross-origin fetches need
 * it on Firefox) by clicking the Allow access button of the popup banner, and runs the
 * extended cases of scripts/e2e/firefox_flows.mjs (EXTENDED_CASE_NAMES): MSE capture to GIF
 * on a generated fragmented MP4 H.264 clip, the shared real download flows (direct, HLS VOD,
 * ZIP, live refused, live stop, live end, referer-scope across two loopback hosts), recording video and audio inside Firefox, then on
 * that recorded media MSE capture download, MSE capture to GIF, progressive video + audio
 * merge, GIF and WhatsApp sticker export and Sticker & GIF Pack export.
 *
 * Each case ends as PASS, FAIL or SKIPPED (a case that cannot run in this browser, for example
 * H.264 without a decoder). The flows never know about strict mode; the runner decides.
 *
 * Strict mode (--strict flag or CI_E2E_STRICT=1) must not shrink coverage. The run fails
 * (non-zero exit) when no Firefox binary is found, when E2E_FIREFOX_SKIP_SMOKE=1 is set,
 * when a case is skipped, and when any expected case (the six smoke cases plus
 * EXTENDED_CASE_NAMES) has no result. Outside strict mode a missing binary is reported as
 * SKIPPED and exits 0, a skipped case does not fail the run, and cases that never ran are
 * listed as NOT RUN without failing the run by themselves. Any failed case always fails the run.
 *
 * Environment:
 *   FIREFOX_PATH              Firefox binary; takes precedence over every built-in candidate.
 *   E2E_FIREFOX_SKIP_SMOKE=1  Skips the six smoke cases (the slow subtitle case lasts about a
 *                             minute) while iterating on the extended cases. Refused in strict mode.
 *   E2E_FIREFOX_TIMEOUT_MS    Global watchdog in ms (positive integer, default 300000). On
 *                             expiry the run is marked failed, BiDi is closed and Firefox killed.
 *
 * Once the run is aborted (watchdog expiry or Firefox exit mid-run), no further case starts and
 * page waits stop at once; the remaining cases are reported as not run.
 *   MOZ_LOG                   Passed to Firefox as is when set; otherwise the media decoder
 *                             modules are logged so that decoding failures reach the output.
 *
 * Firefox stdout and stderr are kept in a bounded ring buffer that is printed only when the
 * run fails (failed case, strict failure, thrown error, Firefox exit mid-run, watchdog).
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS } from '../src/config/constants.js';
import { packageExtension } from './package_extension.mjs';
import { createMediaRoutes } from './e2e/fixtures.mjs';
import { createRefererRoutes, listenOnSecondHost } from './e2e/referer_scope.mjs';
import { EXTENDED_CASE_NAMES, runExtendedCases } from './e2e/firefox_flows.mjs';
import { createRecordedMediaRoutes } from './e2e/recorded_media.mjs';

const FIREFOX_CANDIDATES = [
  process.env.FIREFOX_PATH || '',
  'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
  'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
  '/usr/bin/firefox',
  '/Applications/Firefox.app/Contents/MacOS/firefox'
].filter(Boolean);

const GECKO_ID = 'media-harvest@julienbombled.dev';
const EXTENSION_UUID = '5b1c7e0a-3f1d-4c8e-9a62-0d4f6b7a1e23';
const OPTIONS_PAGE_PATH = '/src/options/options.html';
const FIXTURE_PAGE_PATH = '/page.html';
const FIXTURE_TITLE = 'Media Harvest Firefox E2E Fixture';
const LOCALHOST = '127.0.0.1';

const BIDI_CONNECT_TIMEOUT_MS = 45000;
const BIDI_CONNECT_RETRY_MS = 250;
const BIDI_COMMAND_TIMEOUT_MS = 120000;
const PAGE_READY_TIMEOUT_MS = 15000;
const PAGE_READY_POLL_MS = 150;
const DOWNLOAD_WAIT_TIMEOUT_MS = 20000;
const DOWNLOAD_POLL_MS = 200;
const BROWSER_CLOSE_GRACE_MS = 1500;
const EXTENSION_EVAL_TIMEOUT_MS = 120000;
const MS_PER_SECOND = 1000;
// Recent Firefox versions refuse BiDi navigation to and scripting of moz-extension pages
// unless the remote agent is started with system access (environment variable, no CLI flag).
const REMOTE_ALLOW_SYSTEM_ACCESS_ENV = 'MOZ_REMOTE_ALLOW_SYSTEM_ACCESS';
const REMOTE_ALLOW_SYSTEM_ACCESS_VALUE = '1';
// No crash reporter dialog or minidump upload attempt when Firefox crashes in CI.
const CRASH_REPORTER_DISABLE_ENV = 'MOZ_CRASHREPORTER_DISABLE';
const CRASH_REPORTER_DISABLE_VALUE = '1';
// Media decoder failures (for example a missing H.264 decoder) are logged to stderr, which
// lands in the Firefox output ring buffer. A MOZ_LOG set by the caller is kept as is.
const MOZ_LOG_ENV = 'MOZ_LOG';
const MEDIA_DECODER_MOZ_LOG = 'PlatformDecoderModule:4,FFmpegVideo:4';
const FIREFOX_OUTPUT_MAX_LINES = 200;
const FIREFOX_OUTPUT_MAX_LINE_LENGTH = 1000;
const FIREFOX_OUTPUT_LINE_PATTERN = /\r?\n/;
const FIREFOX_OUTPUT_TRAILING_CR_PATTERN = /\r$/;
const FIREFOX_STREAM_STDOUT = 'out';
const FIREFOX_STREAM_STDERR = 'err';
const FIREFOX_OUTPUT_ENCODING = 'utf8';
const WATCHDOG_ENV = 'E2E_FIREFOX_TIMEOUT_MS';
const WATCHDOG_DEFAULT_MS = 300000;
const WATCHDOG_VALUE_PATTERN = /^\d+$/;
// After a watchdog expiry the run gets this long to unwind and clean up before the process
// exits on its own, so that a hang outside BiDi cannot keep a CI job alive.
const WATCHDOG_EXIT_GRACE_MS = 30000;
const EXIT_CODE_FAILURE = 1;
const SKIP_SMOKE_ENV = 'E2E_FIREFOX_SKIP_SMOKE';
const STRICT_ENV = 'CI_E2E_STRICT';
const STRICT_FLAG = '--strict';
const ENV_FLAG_ON = '1';
const STATUS_PASS = 'pass';
const STATUS_FAIL = 'fail';
const STATUS_SKIP = 'skip';
const STATUS_LABELS = Object.freeze({ [STATUS_PASS]: 'PASS', [STATUS_FAIL]: 'FAIL', [STATUS_SKIP]: 'SKIPPED' });
const NOT_RUN_LABEL = 'NOT RUN';
const CLEANUP_RETRIES = 10;
const CLEANUP_RETRY_DELAY_MS = 300;

const WAV_SAMPLE_RATE = 8000;
const WAV_DURATION_SEC = 1;
const WAV_TONE_HZ = 440;
const WAV_AMPLITUDE = 12000;
const WAV_BITS_PER_SAMPLE = 16;
const WAV_HEADER_BYTES = 44;
const WAV_CHANNELS = 1;
const WAV_FMT_CHUNK_SIZE = 16;
const WAV_PCM_FORMAT = 1;
const WAV_RIFF_EXTRA_BYTES = 36;

const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAFAAAABQCAYAAACOEfKtAAAAPElEQVR4nO3BMQEAAADCoPVPbQ0PoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADg3w0AAf8BAAE0AAH4sAAAAABJRU5ErkJggg==';

// The event page idle timeout sits just above the extension keep-alive ping period, so the page
// survives only if the ping really resets the idle timer. The subtitle build must outlast that
// timeout without any single segment hitting the extension fetch timeout, so each segment is
// delayed by half the fetch timeout and there are enough rounds of segments to exceed the idle
// timeout even at the maximum fetch concurrency.
const IDLE_TIMEOUT_MARGIN_MS = 5000;
const BACKGROUND_IDLE_TIMEOUT_MS = LIMITS.EVENT_PAGE_KEEPALIVE_INTERVAL_MS + IDLE_TIMEOUT_MARGIN_MS;
const VTT_SEGMENT_DELAY_DIVISOR = 2;
const VTT_SEGMENT_DELAY_MS = Math.floor(LIMITS.FETCH_TIMEOUT_MS / VTT_SEGMENT_DELAY_DIVISOR);
const VTT_SEGMENT_ROUNDS = Math.ceil((BACKGROUND_IDLE_TIMEOUT_MS + IDLE_TIMEOUT_MARGIN_MS) / VTT_SEGMENT_DELAY_MS);
const VTT_SEGMENT_COUNT = VTT_SEGMENT_ROUNDS * LIMITS.MAX_HLS_CONCURRENCY;
const VTT_SEGMENT_DURATION_SEC = 1;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const VTT_TIME_FIELD_WIDTH = 2;

/**
 * Formats seconds as a WebVTT timestamp (HH:MM:SS.mmm).
 * @param {number} totalSec
 * @returns {string}
 */
function formatVttTime(totalSec) {
  const hours = String(Math.floor(totalSec / SECONDS_PER_HOUR)).padStart(VTT_TIME_FIELD_WIDTH, '0');
  const minutes = String(Math.floor((totalSec % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)).padStart(VTT_TIME_FIELD_WIDTH, '0');
  const seconds = String(totalSec % SECONDS_PER_MINUTE).padStart(VTT_TIME_FIELD_WIDTH, '0');
  return `${hours}:${minutes}:${seconds}.000`;
}

const VTT_SEGMENTS = Array.from({ length: VTT_SEGMENT_COUNT }, (_, index) => {
  const start = index * VTT_SEGMENT_DURATION_SEC;
  return `WEBVTT

${formatVttTime(start)} --> ${formatVttTime(start + VTT_SEGMENT_DURATION_SEC)}
Segment ${index + 1}
`;
});

const STRICT_ERROR_PREFIX = 'STRICT_E2E_FAILED';
const TAB_CAPTURE_ERROR_CODE = 'TAB_CAPTURE_UNAVAILABLE';

const SMOKE_CASE_IMAGE_CONVERSION = 'image conversion PNG to JPG';
const SMOKE_CASE_HLS_SUBTITLE = 'HLS subtitle to SRT';
const SMOKE_CASE_AUDIO_EXPORT = 'audio export to WAV';
const SMOKE_CASE_ANIMATED_GIF = 'animated GIF export';
const SMOKE_CASE_ZIP_BATCH = 'ZIP batch (PNG + WAV)';
const SMOKE_CASE_TAB_CAPTURE = 'tab capture unavailable error code';
const SMOKE_CASE_NAMES = Object.freeze([
  SMOKE_CASE_IMAGE_CONVERSION,
  SMOKE_CASE_HLS_SUBTITLE,
  SMOKE_CASE_AUDIO_EXPORT,
  SMOKE_CASE_ANIMATED_GIF,
  SMOKE_CASE_ZIP_BATCH,
  SMOKE_CASE_TAB_CAPTURE
]);
const EXTENDED_HARNESS_CASE_NAME = 'extended cases';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findFirefoxBinary() {
  for (const candidate of FIREFOX_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildWavBuffer() {
  const sampleCount = WAV_SAMPLE_RATE * WAV_DURATION_SEC;
  const bytesPerSample = WAV_BITS_PER_SAMPLE / 8;
  const dataBytes = sampleCount * bytesPerSample * WAV_CHANNELS;
  const buf = Buffer.alloc(WAV_HEADER_BYTES + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(WAV_RIFF_EXTRA_BYTES + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(WAV_FMT_CHUNK_SIZE, 16);
  buf.writeUInt16LE(WAV_PCM_FORMAT, 20);
  buf.writeUInt16LE(WAV_CHANNELS, 22);
  buf.writeUInt32LE(WAV_SAMPLE_RATE, 24);
  buf.writeUInt32LE(WAV_SAMPLE_RATE * WAV_CHANNELS * bytesPerSample, 28);
  buf.writeUInt16LE(WAV_CHANNELS * bytesPerSample, 32);
  buf.writeUInt16LE(WAV_BITS_PER_SAMPLE, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = Math.round(WAV_AMPLITUDE * Math.sin((2 * Math.PI * WAV_TONE_HZ * i) / WAV_SAMPLE_RATE));
    buf.writeInt16LE(sample, WAV_HEADER_BYTES + i * bytesPerSample);
  }
  return buf;
}

async function createFixtureServer() {
  const routes = createMediaRoutes();
  const recorded = createRecordedMediaRoutes();
  const referer = createRefererRoutes();
  const pngBuffer = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
  const wavBuffer = buildWavBuffer();
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${FIXTURE_TITLE}</title></head>
<body>
  <img id="hero" src="/media/banner.png" width="80" height="80" alt="hero">
</body>
</html>`;
  const playlist = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:${VTT_SEGMENT_DURATION_SEC}
#EXT-X-MEDIA-SEQUENCE:0
${VTT_SEGMENTS.map((_, index) => `#EXTINF:${VTT_SEGMENT_DURATION_SEC}.0,\nseg${index}.vtt`).join('\n')}
#EXT-X-ENDLIST
`;

  const requestHandler = (req, res) => {
    const reqUrl = String(req.url || '/');
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (referer.handle(req, res) || recorded.handle(req, res) || routes.handle(req, res)) {
      return;
    }
    if (reqUrl.startsWith('/media/banner.png')) {
      res.writeHead(200, { ...cors, 'Content-Type': 'image/png', 'Content-Length': pngBuffer.length });
      res.end(pngBuffer);
      return;
    }
    if (reqUrl.startsWith('/media/tone.wav')) {
      res.writeHead(200, { ...cors, 'Content-Type': 'audio/wav', 'Content-Length': wavBuffer.length });
      res.end(wavBuffer);
      return;
    }
    if (reqUrl.startsWith('/subs/index.m3u8')) {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(playlist);
      return;
    }
    const segMatch = reqUrl.match(/^\/subs\/seg(\d+)\.vtt/);
    if (segMatch && VTT_SEGMENTS[Number(segMatch[1])]) {
      setTimeout(() => {
        res.writeHead(200, { ...cors, 'Content-Type': 'text/vtt; charset=utf-8' });
        res.end(VTT_SEGMENTS[Number(segMatch[1])]);
      }, VTT_SEGMENT_DELAY_MS);
      return;
    }
    res.writeHead(200, { ...cors, 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  };
  const server = http.createServer(requestHandler);

  const first = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOCALHOST, () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://${LOCALHOST}:${addr.port}` });
    });
  });
  // Second listener, same handler: the referer-scope flow needs a different host, not another port.
  const second = await listenOnSecondHost(requestHandler);
  const refererScope = second.skipped
    ? { routes: referer, secondBaseUrl: '', skipReason: second.skipped }
    : { routes: referer, secondBaseUrl: second.baseUrl, skipReason: '' };
  return { server: first.server, secondServer: second.server || null, baseUrl: first.baseUrl, routes, recorded, refererScope };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, LOCALHOST, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function writeProfile(profileDir, downloadsDir) {
  const prefs = {
    'extensions.webextensions.uuids': JSON.stringify({ [GECKO_ID]: EXTENSION_UUID }),
    'browser.download.folderList': 2,
    'browser.download.dir': downloadsDir,
    'browser.download.useDownloadDir': true,
    'browser.download.always_ask_before_handling_new_types': false,
    'browser.download.manager.showWhenStarting': false,
    'browser.shell.checkDefaultBrowser': false,
    'browser.startup.homepage_override.mstone': 'ignore',
    'browser.startup.page': 0,
    'browser.aboutwelcome.enabled': false,
    'browser.tabs.warnOnClose': false,
    'startup.homepage_welcome_url': '',
    'startup.homepage_welcome_url.additional': '',
    'datareporting.policy.dataSubmissionEnabled': false,
    'datareporting.healthreport.uploadEnabled': false,
    'toolkit.telemetry.enabled': false,
    'toolkit.telemetry.unified': false,
    'toolkit.telemetry.reportingpolicy.firstRun': false,
    'app.update.enabled': false,
    'app.update.auto': false,
    'extensions.background.idle.timeout': BACKGROUND_IDLE_TIMEOUT_MS,
    'extensions.autoDisableScopes': 0,
    // Test pref: optional permission requests are granted without showing a prompt.
    'extensions.webextOptionalPermissionPrompts': false,
    'media.autoplay.default': 0,
    'media.autoplay.blocking_policy': 0,
    'extensions.originControls.grantByDefault': true,
    'extensions.update.enabled': false,
    'extensions.getAddons.cache.enabled': false,
    'network.captive-portal-service.enabled': false,
    'browser.safebrowsing.malware.enabled': false,
    'browser.safebrowsing.phishing.enabled': false,
    'app.normandy.enabled': false,
    'messaging-system.rsexperimentloader.enabled': false
  };
  const lines = Object.entries(prefs).map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`);
  fs.writeFileSync(path.join(profileDir, 'user.js'), `${lines.join('\n')}\n`, 'utf8');
}

function terminateProcessTree(proc) {
  if (!proc) {
    return;
  }
  try {
    if (proc.stdout) proc.stdout.destroy();
    if (proc.stderr) proc.stderr.destroy();
  } catch {
    // Ignore stream teardown errors
  }
  if (proc.exitCode !== null || !proc.pid) {
    return;
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    proc.kill('SIGKILL');
  } catch {
    // Ignore kill errors if already exited
  }
}

async function removeDirWithRetry(dir) {
  for (let attempt = 0; attempt < CLEANUP_RETRIES; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      await sleep(CLEANUP_RETRY_DELAY_MS);
    }
  }
  return !fs.existsSync(dir);
}

/**
 * Reads the global watchdog duration from E2E_FIREFOX_TIMEOUT_MS, or returns the default.
 * @returns {number}
 * @throws {Error} When the variable is set to anything but a positive integer.
 */
function resolveWatchdogMs() {
  const raw = process.env[WATCHDOG_ENV];
  if (raw === undefined || raw === '') {
    return WATCHDOG_DEFAULT_MS;
  }
  const value = Number(raw);
  if (!WATCHDOG_VALUE_PATTERN.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${WATCHDOG_ENV} must be a positive integer number of milliseconds, got ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Keeps the last lines written by Firefox on stdout and stderr, bounded in line count and line
 * length. Chunks may end in the middle of a line: each stream keeps its own partial line until
 * the line ends or the output is flushed. Empty and whitespace-only lines are skipped, so that
 * they do not push the useful ones out of the ring.
 */
class OutputRing {
  /**
   * @param {number} maxLines
   * @param {number} maxLineLength
   */
  constructor(maxLines, maxLineLength) {
    this.maxLines = maxLines;
    this.maxLineLength = maxLineLength;
    this.lines = [];
    this.dropped = 0;
    this.partials = new Map();
  }

  /**
   * Appends a chunk of text written by one stream.
   * @param {string} stream Short stream label, prefixed to each line.
   * @param {string} chunk
   */
  push(stream, chunk) {
    const pieces = String(chunk).split(FIREFOX_OUTPUT_LINE_PATTERN);
    for (let index = 0; index < pieces.length; index += 1) {
      this.appendPartial(stream, pieces[index]);
      if (index < pieces.length - 1) {
        this.endLine(stream);
      }
    }
  }

  /**
   * Ends every pending partial line, for example once the process has exited.
   */
  flush() {
    for (const [stream, partial] of this.partials.entries()) {
      if (partial.text || partial.overflow) {
        this.endLine(stream);
      }
    }
  }

  /**
   * @returns {boolean} True when at least one line was captured.
   */
  hasOutput() {
    return this.lines.length > 0 || this.dropped > 0;
  }

  /**
   * Prints the captured lines under a labelled header.
   * @param {(line: string) => void} print
   */
  print(print) {
    this.flush();
    const dropped = this.dropped ? `, ${this.dropped} earlier lines dropped` : '';
    print(`--- Firefox output (last ${this.lines.length} lines${dropped}) ---`);
    for (const line of this.lines) {
      print(line);
    }
    print('--- end of Firefox output ---');
  }

  /**
   * Adds text to the partial line of a stream, keeping at most maxLineLength characters and
   * counting the rest.
   * @param {string} stream
   * @param {string} text
   */
  appendPartial(stream, text) {
    const partial = this.partials.get(stream) || { text: '', overflow: 0 };
    const room = Math.max(0, this.maxLineLength - partial.text.length);
    partial.text += text.slice(0, room);
    partial.overflow += Math.max(0, text.length - room);
    this.partials.set(stream, partial);
  }

  /**
   * Moves the partial line of a stream into the ring, dropping the oldest line when full.
   * @param {string} stream
   */
  endLine(stream) {
    const partial = this.partials.get(stream) || { text: '', overflow: 0 };
    this.partials.set(stream, { text: '', overflow: 0 });
    if (!partial.overflow && !partial.text.trim()) {
      return;
    }
    const suffix = partial.overflow ? ` [${partial.overflow} more chars]` : '';
    // A CRLF split across two chunks leaves the CR at the end of the first one.
    this.lines.push(`[${stream}] ${partial.text.replace(FIREFOX_OUTPUT_TRAILING_CR_PATTERN, '')}${suffix}`);
    if (this.lines.length > this.maxLines) {
      this.lines.shift();
      this.dropped += 1;
    }
  }
}

class BidiClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
    this.closed = false;
    this.closeReason = '';
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('BiDi WebSocket error')), { once: true });
    });
    // Node's WebSocket.send silently drops data on a closed socket, so a lost connection must
    // fail every pending and later command at once instead of letting each one time out.
    this.ws.addEventListener('close', () => this.markClosed('BiDi WebSocket closed'));
    this.ws.addEventListener('error', () => this.markClosed('BiDi WebSocket error'));
    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.type === 'error') {
          entry.reject(new Error(`BiDi ${msg.error}: ${msg.message}`));
        } else {
          entry.resolve(msg.result || {});
        }
      }
    });
  }

  /**
   * Sends a command and resolves with its result. Rejects at once, without a timer or a
   * pending entry, when the connection is closed or not open.
   * @param {string} method
   * @param {object} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<object>}
   */
  send(method, params = {}, timeoutMs = BIDI_COMMAND_TIMEOUT_MS) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      const reason = this.closeReason || 'connection is not open';
      return Promise.reject(new Error(`BiDi command ${method} not sent: ${reason}`));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`BiDi command ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`BiDi command ${method} not sent: ${err && err.message ? err.message : err}`));
      }
    });
  }

  /**
   * Marks the client closed and rejects every pending command. Later sends reject at once.
   * @param {string} reason
   */
  markClosed(reason) {
    if (!this.closed) {
      this.closed = true;
      this.closeReason = reason;
    }
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(new Error(`BiDi connection closed (${this.closeReason})`));
    }
  }

  close(reason = 'closed by the runner') {
    this.markClosed(reason);
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Connects to the BiDi endpoint of the spawned Firefox, retrying until it listens.
 * @param {number} port
 * @param {import('node:child_process').ChildProcess} proc
 * @param {{ spawnError: Error|null, aborted: string }} state Set by the process listeners and
 *   the watchdog; either one ends the wait at once.
 * @returns {Promise<BidiClient>}
 */
async function connectBidi(port, proc, state) {
  const deadline = Date.now() + BIDI_CONNECT_TIMEOUT_MS;
  let lastError = null;
  while (Date.now() < deadline) {
    if (state.spawnError) {
      throw state.spawnError;
    }
    if (state.aborted) {
      throw new Error(`BiDi connection abandoned: ${state.aborted}`);
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`Firefox exited prematurely with code ${proc.exitCode} (signal ${proc.signalCode})`);
    }
    const client = new BidiClient(`ws://${LOCALHOST}:${port}/session`);
    try {
      await client.connect();
      return client;
    } catch (err) {
      lastError = err;
      client.close();
      await sleep(BIDI_CONNECT_RETRY_MS);
    }
  }
  throw new Error(`Timed out connecting to Firefox BiDi: ${lastError ? lastError.message : 'unknown'}`);
}

/**
 * Evaluates a function in a browsing context and returns its JSON-serialized result.
 * The function receives one JSON argument and returns a value that is JSON-stringified.
 * @param {BidiClient} bidi
 * @param {string} context
 * @param {string} fnSource
 * @param {*} [arg]
 */
async function callInContext(bidi, context, fnSource, arg) {
  const res = await bidi.send('script.callFunction', {
    functionDeclaration: `async (rawArg) => { const fn = ${fnSource}; return JSON.stringify(await fn(JSON.parse(rawArg))); }`,
    target: { context },
    awaitPromise: true,
    resultOwnership: 'none',
    arguments: [{ type: 'string', value: JSON.stringify(arg === undefined ? null : arg) }]
  });
  if (res.type === 'exception') {
    const details = res.exceptionDetails || {};
    throw new Error(`Script exception: ${details.text || JSON.stringify(details)}`);
  }
  const value = res.result && res.result.value;
  return typeof value === 'string' ? JSON.parse(value) : undefined;
}

/**
 * Polls a predicate in a browsing context until it returns true.
 * @param {BidiClient} bidi
 * @param {string} context
 * @param {string} predicateSource
 * @param {{ aborted: string }} state Run state; once the run is aborted the wait stops at once.
 * @returns {Promise<true>}
 */
async function waitForPage(bidi, context, predicateSource, state) {
  const deadline = Date.now() + PAGE_READY_TIMEOUT_MS;
  let lastError = '';
  while (Date.now() < deadline) {
    if (state.aborted) {
      throw new Error(`Page wait abandoned, the run was aborted: ${state.aborted}`);
    }
    try {
      if (await callInContext(bidi, context, predicateSource)) {
        return true;
      }
    } catch (err) {
      lastError = err.message;
    }
    await sleep(PAGE_READY_POLL_MS);
  }
  throw new Error(`Page did not become ready within ${PAGE_READY_TIMEOUT_MS}ms ${lastError}`);
}

async function openTab(bidi, url) {
  const { context } = await bidi.send('browsingContext.create', { type: 'tab' });
  await bidi.send('browsingContext.navigate', { context, url, wait: 'complete' });
  return context;
}

function listDownloads(downloadsDir) {
  try {
    return fs.readdirSync(downloadsDir).filter((name) => !name.endsWith('.part'));
  } catch {
    return [];
  }
}

async function waitForDownloadFile(downloadsDir, knownNames, expectedExts) {
  const deadline = Date.now() + DOWNLOAD_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const name of listDownloads(downloadsDir)) {
      if (knownNames.has(name)) {
        continue;
      }
      const ext = path.extname(name).slice(1).toLowerCase();
      if (!expectedExts.includes(ext)) {
        continue;
      }
      const size = fs.statSync(path.join(downloadsDir, name)).size;
      if (size > 0) {
        return { name, size };
      }
    }
    await sleep(DOWNLOAD_POLL_MS);
  }
  return null;
}

function describeResponse(response) {
  return JSON.stringify(response);
}

async function runE2E() {
  const strictMode = process.argv.includes(STRICT_FLAG) || process.env[STRICT_ENV] === ENV_FLAG_ON;
  const skipSmoke = process.env[SKIP_SMOKE_ENV] === ENV_FLAG_ON;
  if (strictMode && skipSmoke) {
    throw new Error(`${STRICT_ERROR_PREFIX}: ${SKIP_SMOKE_ENV}=${ENV_FLAG_ON} skips the smoke cases, which strict mode does not allow.`);
  }
  const watchdogMs = resolveWatchdogMs();
  const firefoxPath = findFirefoxBinary();
  if (!firefoxPath) {
    if (strictMode) {
      throw new Error(`${STRICT_ERROR_PREFIX}: Firefox binary not found.`);
    }
    console.log('Firefox E2E SKIPPED (Firefox binary not found; set FIREFOX_PATH).');
    return;
  }
  console.log(`Firefox binary: ${firefoxPath}`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-harvest-ff-e2e-'));
  const profileDir = path.join(workDir, 'profile');
  const downloadsDir = path.join(workDir, 'downloads');
  const packageDir = path.join(workDir, 'package');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });

  let server = null;
  let secondServer = null;
  let proc = null;
  let bidi = null;
  let sessionStarted = false;
  let shuttingDown = false;
  let runError = null;
  let watchdogExitTimer = null;
  const results = [];
  const runFailures = [];
  const firefoxState = { spawnError: null, aborted: '' };
  // Once the run is aborted (watchdog expiry, Firefox exit mid-run), no further case starts.
  const isAborted = () => Boolean(firefoxState.aborted);
  const waitForPageInRun = (client, context, predicateSource) => waitForPage(client, context, predicateSource, firefoxState);
  const output =new OutputRing(FIREFOX_OUTPUT_MAX_LINES, FIREFOX_OUTPUT_MAX_LINE_LENGTH);
  const runStarted = Date.now();

  /**
   * Records a case result and prints it at once.
   * @param {string} name
   * @param {string} status STATUS_PASS, STATUS_FAIL or STATUS_SKIP.
   * @param {string} detail
   */
  const record = (name, status, detail) => {
    results.push({ name, status, detail });
    console.log(`${STATUS_LABELS[status]} ${name} - ${detail}`);
  };

  /**
   * Records a failure of the run itself (not of one case) and aborts the BiDi session, so that
   * pending and later commands fail at once.
   * @param {string} message
   */
  const abortRun = (message) => {
    console.error(message);
    runFailures.push(message);
    firefoxState.aborted = message;
    if (bidi) {
      bidi.close(message);
    }
  };

  const watchdog = setTimeout(() => {
    abortRun(`Firefox E2E exceeded ${watchdogMs} ms`);
    process.exitCode = EXIT_CODE_FAILURE;
    terminateProcessTree(proc);
    watchdogExitTimer = setTimeout(() => {
      console.error(`Firefox E2E did not unwind within ${WATCHDOG_EXIT_GRACE_MS} ms after the watchdog expired; exiting.`);
      output.print((line) => console.log(line));
      process.exit(EXIT_CODE_FAILURE);
    }, WATCHDOG_EXIT_GRACE_MS);
    watchdogExitTimer.unref();
  }, watchdogMs);

  try {
    const packaged = packageExtension({ target: 'firefox', outDir: packageDir });
    const fixture = await createFixtureServer();
    server = fixture.server;
    secondServer = fixture.secondServer;
    const baseUrl = fixture.baseUrl;
    const fixtureUrl = `${baseUrl}${FIXTURE_PAGE_PATH}`;
    const extensionBaseUrl = `moz-extension://${EXTENSION_UUID}`;
    const { routes, recorded, refererScope } = fixture;
    writeProfile(profileDir, downloadsDir);

    const firefoxEnv = {
      ...process.env,
      [REMOTE_ALLOW_SYSTEM_ACCESS_ENV]: REMOTE_ALLOW_SYSTEM_ACCESS_VALUE,
      [CRASH_REPORTER_DISABLE_ENV]: CRASH_REPORTER_DISABLE_VALUE
    };
    if (!process.env[MOZ_LOG_ENV]) {
      firefoxEnv[MOZ_LOG_ENV] = MEDIA_DECODER_MOZ_LOG;
    }

    const port = await getFreePort();
    proc = spawn(firefoxPath, [
      '-headless',
      '-no-remote',
      '-profile', profileDir,
      '--remote-debugging-port', String(port)
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: ROOT_DIR,
      env: firefoxEnv
    });
    proc.on('error', (err) => {
      const reason = err && err.message ? err.message : String(err);
      if (!proc.pid) {
        const message = `Could not start Firefox at ${firefoxPath}: ${reason}`;
        firefoxState.spawnError = new Error(message);
        abortRun(message);
        return;
      }
      if (!shuttingDown) {
        abortRun(`Firefox process error (${firefoxPath}): ${reason}`);
      }
    });
    proc.on('close', (code, signal) => {
      output.flush();
      if (shuttingDown || firefoxState.aborted || firefoxState.spawnError) {
        return;
      }
      abortRun(`Firefox exited mid-run (code ${code}, signal ${signal})`);
    });
    for (const [stream, label] of [[proc.stdout, FIREFOX_STREAM_STDOUT], [proc.stderr, FIREFOX_STREAM_STDERR]]) {
      if (stream) {
        stream.setEncoding(FIREFOX_OUTPUT_ENCODING);
        stream.on('data', (chunk) => output.push(label, chunk));
      }
    }

    bidi = await connectBidi(port, proc, firefoxState);
    const session = await bidi.send('session.new', { capabilities: {} });
    sessionStarted = true;
    const capabilities = session.capabilities || {};
    console.log(`Browser: ${capabilities.browserName || '(unknown name)'} ${capabilities.browserVersion || '(unknown version)'}`);

    const installed = await bidi.send('webExtension.install', {
      extensionData: { type: 'archivePath', path: packaged.zipFilePath }
    });
    console.log(`Installed temporary add-on ${installed.extension || '(unknown id)'}`);

    const fixtureContext = await openTab(bidi, fixtureUrl);
    await waitForPageInRun(bidi, fixtureContext, `() => document.readyState === 'complete' && document.title === ${JSON.stringify(FIXTURE_TITLE)}`);

    const extContext = await openTab(bidi, `${extensionBaseUrl}${OPTIONS_PAGE_PATH}`);
    await waitForPageInRun(bidi, extContext, `() => document.readyState === 'complete' && location.protocol === 'moz-extension:' && typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.sendMessage)`);

    const sendMessage = (message) => callInContext(
      bidi,
      extContext,
      '(msg) => chrome.runtime.sendMessage(msg).catch((err) => ({ ok: false, error: "SEND_FAILED: " + String(err && err.message ? err.message : err) }))',
      message
    );

    const tabInfo = await callInContext(
      bidi,
      extContext,
      `async () => {
        // Host permissions are not granted at install time on Firefox, so tab URLs may be hidden.
        // The fixture tab is the one opened right before this extension tab: take the highest
        // tab id below the current one.
        const tabs = await chrome.tabs.query({});
        const own = await chrome.tabs.getCurrent();
        const candidates = tabs.filter((t) => t.id < own.id).sort((a, b) => b.id - a.id);
        return candidates.length ? { tabId: candidates[0].id, tabUrl: ${JSON.stringify(fixtureUrl)} } : null;
      }`
    );
    if (!tabInfo || typeof tabInfo.tabId !== 'number') {
      throw new Error('Fixture tab was not visible to the extension (chrome.tabs.query returned nothing).');
    }

    const pngUrl = `${baseUrl}/media/banner.png`;
    const wavUrl = `${baseUrl}/media/tone.wav`;
    const subsUrl = `${baseUrl}/subs/index.m3u8`;

    const downloadCases = [
      {
        name: SMOKE_CASE_IMAGE_CONVERSION,
        exts: ['jpg', 'jpeg'],
        message: {
          type: 'DOWNLOAD_MEDIA',
          payload: { url: pngUrl, convertTo: 'jpg', filename: 'e2e-convert', ext: 'png', mediaType: 'image', referer: tabInfo.tabUrl, tabId: tabInfo.tabId }
        }
      },
      {
        name: SMOKE_CASE_HLS_SUBTITLE,
        exts: ['srt', 'vtt'],
        message: {
          type: 'DOWNLOAD_HLS_SUBTITLE',
          payload: { subtitleUrl: subsUrl, subtitleFormat: 'srt', filename: 'e2e-subtitle', referer: tabInfo.tabUrl }
        }
      },
      {
        name: SMOKE_CASE_AUDIO_EXPORT,
        exts: ['wav'],
        message: {
          type: 'DOWNLOAD_MEDIA',
          payload: { url: wavUrl, audioOnly: true, filename: 'e2e-audio', ext: 'wav', mediaType: 'audio', referer: tabInfo.tabUrl, tabId: tabInfo.tabId }
        }
      },
      {
        name: SMOKE_CASE_ANIMATED_GIF,
        exts: ['gif'],
        message: {
          type: 'EXPORT_ANIMATED_MEDIA',
          payload: { url: pngUrl, presetId: 'gif', useCompanion: false, autoCompanion: false, filename: 'e2e-animated', mimeType: 'image/png', referer: tabInfo.tabUrl, tabId: tabInfo.tabId }
        }
      },
      {
        name: SMOKE_CASE_ZIP_BATCH,
        exts: ['zip'],
        message: {
          type: 'EXPORT_BATCH_ZIP',
          payload: {
            filename: 'e2e-batch',
            referer: tabInfo.tabUrl,
            tabId: tabInfo.tabId,
            items: [
              { url: pngUrl, filename: 'banner.png', ext: 'png', type: 'image' },
              { url: wavUrl, filename: 'tone.wav', ext: 'wav', type: 'audio' }
            ]
          }
        }
      }
    ];

    if (!skipSmoke) {
      for (const testCase of downloadCases) {
        if (isAborted()) {
          break;
        }
        const known = new Set(listDownloads(downloadsDir));
        let response;
        try {
          response = await sendMessage(testCase.message);
        } catch (err) {
          record(testCase.name, STATUS_FAIL, `harness error: ${err.message}`);
          continue;
        }
        if (!response || response.ok !== true || typeof response.downloadId !== 'number') {
          record(testCase.name, STATUS_FAIL, `response: ${describeResponse(response)}`);
          continue;
        }
        const file = await waitForDownloadFile(downloadsDir, known, testCase.exts);
        if (!file) {
          record(
            testCase.name,
            STATUS_FAIL,
            `no .${testCase.exts.join('/.')} file with size > 0 within ${DOWNLOAD_WAIT_TIMEOUT_MS}ms (response: ${describeResponse(response)})`
          );
          continue;
        }
        record(testCase.name, STATUS_PASS, `${file.name} (${file.size} bytes, downloadId ${response.downloadId})`);
      }

      if (!isAborted()) {
        try {
          const response = await sendMessage({
            type: 'START_TAB_CAPTURE',
            payload: { tabId: tabInfo.tabId, tabUrl: tabInfo.tabUrl }
          });
          const ok = Boolean(response) && response.ok === false && response.error === TAB_CAPTURE_ERROR_CODE;
          record(SMOKE_CASE_TAB_CAPTURE, ok ? STATUS_PASS : STATUS_FAIL, `response: ${describeResponse(response)}`);
        } catch (err) {
          record(SMOKE_CASE_TAB_CAPTURE, STATUS_FAIL, `harness error: ${err.message}`);
        }
      }
    }

    /**
     * Evaluates an expression in the extension page, like Runtime.evaluate on Chromium.
     * @param {string} expression
     * @param {boolean} awaitPromise
     * @returns {Promise<*>}
     */
    const evaluateInExtension = async (expression, awaitPromise) => {
      const wrapped = awaitPromise
        ? `(async () => { const v = await (
${expression}
); return JSON.stringify(v === undefined ? { u: 1 } : { v }); })()`
        : `(() => { const v = (
${expression}
); return JSON.stringify(v === undefined ? { u: 1 } : { v }); })()`;
      const res = await bidi.send('script.evaluate', {
        expression: wrapped,
        target: { context: extContext },
        awaitPromise: Boolean(awaitPromise),
        resultOwnership: 'none'
      }, EXTENSION_EVAL_TIMEOUT_MS);
      if (res.type === 'exception') {
        const details = res.exceptionDetails || {};
        throw new Error(`Page evaluation failed: ${details.text || JSON.stringify(details)}`);
      }
      const parsed = JSON.parse(res.result.value);
      return parsed.u ? undefined : parsed.v;
    };

    try {
      await runExtendedCases({
        bidi,
        extContext,
        extensionBaseUrl,
        fixtureUrl,
        baseUrl,
        downloadsDir,
        routes,
        recorded,
        refererScope,
        callInContext,
        openTab,
        waitForPage: waitForPageInRun,
        isAborted,
        sendMessage,
        evaluateInExtension,
        report: (name, ok, detail) => record(name, ok ? STATUS_PASS : STATUS_FAIL, detail),
        // The flows never know about strict mode: a skip is a failure here when strict.
        reportSkip: (name, reason) => {
          if (strictMode) {
            record(name, STATUS_FAIL, `${STRICT_ERROR_PREFIX}: skipped in strict mode: ${reason}`);
          } else {
            record(name, STATUS_SKIP, reason);
          }
        },
        log: (line) => console.log(line)
      });
    } catch (err) {
      record(EXTENDED_HARNESS_CASE_NAME, STATUS_FAIL, `harness error: ${err.message}`);
    }
  } catch (err) {
    runError = err;
  } finally {
    clearTimeout(watchdog);
    shuttingDown = true;
    if (bidi) {
      if (sessionStarted) {
        await Promise.race([
          bidi.send('session.end', {}, BROWSER_CLOSE_GRACE_MS).catch(() => {}),
          sleep(BROWSER_CLOSE_GRACE_MS)
        ]);
        await Promise.race([
          bidi.send('browser.close', {}, BROWSER_CLOSE_GRACE_MS).catch(() => {}),
          sleep(BROWSER_CLOSE_GRACE_MS)
        ]);
      }
      bidi.close();
    }
    terminateProcessTree(proc);
    for (const fixtureServer of [server, secondServer]) {
      if (fixtureServer) {
        if (typeof fixtureServer.closeAllConnections === 'function') {
          fixtureServer.closeAllConnections();
        }
        fixtureServer.close();
      }
    }
    const removed = await removeDirWithRetry(workDir);
    if (!removed) {
      console.warn(`Could not remove temp directory: ${workDir}`);
    }
    clearTimeout(watchdogExitTimer);
  }

  const reported = new Set(results.map((result) => result.name));
  const missing = [...SMOKE_CASE_NAMES, ...EXTENDED_CASE_NAMES].filter((name) => !reported.has(name));
  if (strictMode) {
    for (const name of missing) {
      record(name, STATUS_FAIL, `${STRICT_ERROR_PREFIX}: not run`);
    }
  }
  const notRun = strictMode ? [] : missing;
  const countOf = (status) => results.filter((result) => result.status === status).length;
  const failedCount = countOf(STATUS_FAIL);
  const failed = failedCount > 0 || runFailures.length > 0 || runError !== null;
  const elapsedSec = Math.round((Date.now() - runStarted) / MS_PER_SECOND);

  console.log('Summary:');
  for (const result of results) {
    console.log(`  ${STATUS_LABELS[result.status]} ${result.name}`);
  }
  for (const name of notRun) {
    console.log(`  ${NOT_RUN_LABEL} ${name}`);
  }
  for (const message of runFailures) {
    console.log(`  FAIL run - ${message}`);
  }
  const counts = `${countOf(STATUS_PASS)} passed, ${failedCount} failed, ${countOf(STATUS_SKIP)} skipped`
    + (notRun.length ? `, ${notRun.length} not run` : '');

  if (failed && proc && output.hasOutput()) {
    output.print((line) => console.log(line));
  }
  if (runError) {
    console.log(`Firefox E2E failed: ${counts} (${elapsedSec} s).`);
    throw runError;
  }
  if (failed) {
    // Run failures were already printed by abortRun and in the summary above.
    throw new Error(`Firefox E2E failed: ${counts} (${elapsedSec} s).`);
  }
  console.log(`Firefox E2E passed: ${counts} (${elapsedSec} s).`);
}

runE2E().catch((err) => {
  console.error(err);
  process.exitCode = EXIT_CODE_FAILURE;
});
