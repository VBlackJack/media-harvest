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
 * It then grants the <all_urls> host permission (content scripts and cross-origin fetches
 * need it on Firefox) and runs the extended cases of scripts/e2e/firefox_flows.mjs: the
 * shared real download flows (direct, HLS VOD, ZIP, live record and stop, live end), MSE
 * capture, progressive video + audio merge, GIF and WhatsApp sticker export and Sticker &
 * GIF Pack export, all on media recorded inside Firefox itself.
 *
 * Strict mode (--strict flag or CI_E2E_STRICT=1): the run fails (non-zero exit)
 * when no Firefox binary is found. Outside strict mode that case is reported as
 * SKIPPED and exits 0. Any failed case always fails the run.
 *
 * Set E2E_FIREFOX_SKIP_SMOKE=1 to skip the six smoke cases (the slow subtitle case lasts
 * about a minute) while iterating on the extended cases.
 *
 * Binary lookup: the FIREFOX_PATH environment variable takes precedence over
 * every built-in candidate path.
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
import { createRecordedMediaRoutes, runExtendedCases } from './e2e/firefox_flows.mjs';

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
const POPUP_PAGE_PATH = '/src/popup/popup.html';
const HOST_ACCESS_CASE_NAME = 'host access grant from popup banner';
const HOST_ACCESS_BANNER_ID = 'hostAccessBanner';
const HOST_ACCESS_BUTTON_ID = 'hostAccessGrantBtn';
const HOST_ACCESS_ORIGIN = '<all_urls>';
const FIXTURE_PAGE_PATH = '/page.html';
const FIXTURE_TITLE = 'Media Harvest Firefox E2E Fixture';
const LOCALHOST = '127.0.0.1';

const BIDI_CONNECT_TIMEOUT_MS = 45000;
const BIDI_CONNECT_RETRY_MS = 250;
const BIDI_COMMAND_TIMEOUT_MS = 120000;
const PAGE_READY_TIMEOUT_MS = 15000;
const PAGE_READY_POLL_MS = 150;
const HOST_ACCESS_POLL_TIMEOUT_MS = 10000;
const HOST_ACCESS_POLL_MS = 200;
const DOWNLOAD_WAIT_TIMEOUT_MS = 20000;
const DOWNLOAD_POLL_MS = 200;
const BROWSER_CLOSE_GRACE_MS = 1500;
const EXTENSION_EVAL_TIMEOUT_MS = 120000;
const MS_PER_SECOND = 1000;
// Recent Firefox versions refuse BiDi navigation to and scripting of moz-extension pages
// unless the remote agent is started with system access (environment variable, no CLI flag).
const REMOTE_ALLOW_SYSTEM_ACCESS_ENV = 'MOZ_REMOTE_ALLOW_SYSTEM_ACCESS';
const REMOTE_ALLOW_SYSTEM_ACCESS_VALUE = '1';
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

function createFixtureServer() {
  const routes = createMediaRoutes();
  const recorded = createRecordedMediaRoutes();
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

  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || '/');
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (recorded.handle(req, res) || routes.handle(req, res)) {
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
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOCALHOST, () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://${LOCALHOST}:${addr.port}`, routes, recorded });
    });
  });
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
    'extensions.webextOptionalPermissionPrompts': false,
    'media.autoplay.default': 0,
    'media.autoplay.blocking_policy': 0,
    'extensions.originControls.grantByDefault': true,
    // Test pref: optional permission requests are granted without showing a prompt.
    'extensions.webextOptionalPermissionPrompts': false,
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

class BidiClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('BiDi WebSocket error')), { once: true });
    });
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

  send(method, params = {}, timeoutMs = BIDI_COMMAND_TIMEOUT_MS) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`BiDi command ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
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
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(new Error('BiDi connection closed'));
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

async function connectBidi(port, proc) {
  const deadline = Date.now() + BIDI_CONNECT_TIMEOUT_MS;
  let lastError = null;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Firefox exited prematurely with code ${proc.exitCode}`);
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

async function waitForPage(bidi, context, predicateSource) {
  const deadline = Date.now() + PAGE_READY_TIMEOUT_MS;
  let lastError = '';
  while (Date.now() < deadline) {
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

/**
 * Polls a page predicate until it is truthy or the host access timeout elapses.
 * Returns the last predicate value (falsy on timeout); never throws on page errors.
 */
async function pollInContext(bidi, context, fnSource, arg) {
  const deadline = Date.now() + HOST_ACCESS_POLL_TIMEOUT_MS;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await callInContext(bidi, context, fnSource, arg);
      if (last && last.done) {
        return last;
      }
    } catch (err) {
      last = { done: false, error: err.message };
    }
    await sleep(HOST_ACCESS_POLL_MS);
  }
  return last;
}

/**
 * Opens the real popup page, clicks the real host access button with a genuine pointer
 * input over BiDi, and checks that <all_urls> gets granted and the banner hides.
 */
async function runHostAccessCase(bidi, baseUrl) {
  const name = HOST_ACCESS_CASE_NAME;
  const fixtureUrl = `${baseUrl}${FIXTURE_PAGE_PATH}`;
  const popupContext = await openTab(bidi, `moz-extension://${EXTENSION_UUID}${POPUP_PAGE_PATH}`);
  await waitForPage(
    bidi,
    popupContext,
    `() => document.readyState === 'complete' && Boolean(document.getElementById(${JSON.stringify(HOST_ACCESS_BANNER_ID)}))`
  );

  const stateSource = `async (cfg) => {
    const banner = document.getElementById(cfg.bannerId);
    const granted = await chrome.permissions.contains({ origins: [cfg.origin] });
    const hidden = Boolean(banner) && banner.classList.contains('hidden');
    return { granted, hidden };
  }`;
  const cfg = { bannerId: HOST_ACCESS_BANNER_ID, buttonId: HOST_ACCESS_BUTTON_ID, origin: HOST_ACCESS_ORIGIN };

  const before = await callInContext(bidi, popupContext, stateSource, cfg);
  let detail = `before=${before.granted}`;

  if (before.granted) {
    // Wait for the popup's own async check to resolve before judging the banner.
    const settled = await pollInContext(
      bidi,
      popupContext,
      `async (cfg) => { const s = await (${stateSource})(cfg); return { done: s.hidden, ...s }; }`,
      cfg
    );
    const ok = Boolean(settled && settled.done);
    return { name, ok, detail: `${detail}, access already granted, banner hidden=${Boolean(settled && settled.hidden)}` };
  }

  const shown = await pollInContext(
    bidi,
    popupContext,
    `async (cfg) => { const b = document.getElementById(cfg.bannerId); return { done: Boolean(b) && !b.classList.contains('hidden') }; }`,
    cfg
  );
  if (!shown || !shown.done) {
    return { name, ok: false, detail: `${detail}, banner never became visible` };
  }

  const center = await callInContext(
    bidi,
    popupContext,
    `async (cfg) => {
      const btn = document.getElementById(cfg.buttonId);
      if (!btn) { return null; }
      btn.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = btn.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }`,
    cfg
  );
  if (!center) {
    return { name, ok: false, detail: `${detail}, #${HOST_ACCESS_BUTTON_ID} not found` };
  }

  await bidi.send('input.performActions', {
    context: popupContext,
    actions: [{
      type: 'pointer',
      id: 'mouse',
      parameters: { pointerType: 'mouse' },
      actions: [
        { type: 'pointerMove', x: Math.round(center.x), y: Math.round(center.y), origin: 'viewport' },
        { type: 'pointerDown', button: 0 },
        { type: 'pointerUp', button: 0 }
      ]
    }]
  });
  await bidi.send('input.releaseActions', { context: popupContext });

  const after = await pollInContext(
    bidi,
    popupContext,
    `async (cfg) => { const s = await (${stateSource})(cfg); return { done: s.granted && s.hidden, ...s }; }`,
    cfg
  );
  detail += `, after granted=${Boolean(after && after.granted)} bannerHidden=${Boolean(after && after.hidden)}`;

  if (!after || !after.granted) {
    // Diagnostic only: the case still fails because the real button must work.
    let diagnostic;
    try {
      const res = await bidi.send('script.callFunction', {
        functionDeclaration: `async (origin) => { try { return JSON.stringify(await chrome.permissions.request({ origins: [origin] })); } catch (err) { return 'ERROR: ' + String(err && err.message ? err.message : err); } }`,
        target: { context: popupContext },
        awaitPromise: true,
        userActivation: true,
        resultOwnership: 'none',
        arguments: [{ type: 'string', value: HOST_ACCESS_ORIGIN }]
      });
      diagnostic = res.type === 'exception' ? `exception ${JSON.stringify(res.exceptionDetails || {})}` : String(res.result && res.result.value);
    } catch (err) {
      diagnostic = `bidi error ${err.message}`;
    }
    return { name, ok: false, detail: `${detail}, real click did not grant; scripted request with userActivation: ${diagnostic}` };
  }
  if (!after.hidden) {
    return { name, ok: false, detail };
  }

  const tabs = await callInContext(
    bidi,
    popupContext,
    `async (url) => { const tabs = await chrome.tabs.query({ url }); return tabs.filter((t) => t.url === url).length; }`,
    fixtureUrl
  );
  detail += `, fixture tabs with exposed url=${tabs}`;
  return { name, ok: typeof tabs === 'number' && tabs >= 1, detail };
}

async function runE2E() {
  const strictMode = process.argv.includes('--strict') || process.env.CI_E2E_STRICT === '1';
  const skipSmoke = process.env.E2E_FIREFOX_SKIP_SMOKE === '1';
  const firefoxPath = findFirefoxBinary();
  if (!firefoxPath) {
    if (strictMode) {
      throw new Error(`${STRICT_ERROR_PREFIX}: Firefox binary not found.`);
    }
    console.log('Firefox E2E SKIPPED (Firefox binary not found; set FIREFOX_PATH).');
    return;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-harvest-ff-e2e-'));
  const profileDir = path.join(workDir, 'profile');
  const downloadsDir = path.join(workDir, 'downloads');
  const packageDir = path.join(workDir, 'package');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });

  let server = null;
  let proc = null;
  let bidi = null;
  let sessionStarted = false;
  const results = [];
  const runStarted = Date.now();

  try {
    const packaged = packageExtension({ target: 'firefox', outDir: packageDir });
    const fixture = await createFixtureServer();
    server = fixture.server;
    const baseUrl = fixture.baseUrl;
    const { routes, recorded } = fixture;
    writeProfile(profileDir, downloadsDir);

    const port = await getFreePort();
    proc = spawn(firefoxPath, [
      '-headless',
      '-no-remote',
      '-profile', profileDir,
      '--remote-debugging-port', String(port)
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: ROOT_DIR,
      env: { ...process.env, [REMOTE_ALLOW_SYSTEM_ACCESS_ENV]: REMOTE_ALLOW_SYSTEM_ACCESS_VALUE }
    });
    proc.stdout.on('data', () => {});
    proc.stderr.on('data', () => {});

    bidi = await connectBidi(port, proc);
    await bidi.send('session.new', { capabilities: {} });
    sessionStarted = true;

    const installed = await bidi.send('webExtension.install', {
      extensionData: { type: 'archivePath', path: packaged.zipFilePath }
    });
    console.log(`Installed temporary add-on ${installed.extension || '(unknown id)'}`);

    const fixtureContext = await openTab(bidi, `${baseUrl}${FIXTURE_PAGE_PATH}`);
    await waitForPage(bidi, fixtureContext, `() => document.readyState === 'complete' && document.title === ${JSON.stringify(FIXTURE_TITLE)}`);

    const extContext = await openTab(bidi, `moz-extension://${EXTENSION_UUID}${OPTIONS_PAGE_PATH}`);
    await waitForPage(bidi, extContext, `() => document.readyState === 'complete' && location.protocol === 'moz-extension:' && typeof chrome !== 'undefined' && Boolean(chrome.runtime && chrome.runtime.sendMessage)`);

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
        return candidates.length ? { tabId: candidates[0].id, tabUrl: ${JSON.stringify(`${baseUrl}${FIXTURE_PAGE_PATH}`)} } : null;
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
        name: 'image conversion PNG to JPG',
        exts: ['jpg', 'jpeg'],
        message: {
          type: 'DOWNLOAD_MEDIA',
          payload: { url: pngUrl, convertTo: 'jpg', filename: 'e2e-convert', ext: 'png', mediaType: 'image', referer: tabInfo.tabUrl, tabId: tabInfo.tabId }
        }
      },
      {
        name: 'HLS subtitle to SRT',
        exts: ['srt', 'vtt'],
        message: {
          type: 'DOWNLOAD_HLS_SUBTITLE',
          payload: { subtitleUrl: subsUrl, subtitleFormat: 'srt', filename: 'e2e-subtitle', referer: tabInfo.tabUrl }
        }
      },
      {
        name: 'audio export to WAV',
        exts: ['wav'],
        message: {
          type: 'DOWNLOAD_MEDIA',
          payload: { url: wavUrl, audioOnly: true, filename: 'e2e-audio', ext: 'wav', mediaType: 'audio', referer: tabInfo.tabUrl, tabId: tabInfo.tabId }
        }
      },
      {
        name: 'animated GIF export',
        exts: ['gif'],
        message: {
          type: 'EXPORT_ANIMATED_MEDIA',
          payload: { url: pngUrl, presetId: 'gif', useCompanion: false, autoCompanion: false, filename: 'e2e-animated', mimeType: 'image/png', referer: tabInfo.tabUrl, tabId: tabInfo.tabId }
        }
      },
      {
        name: 'ZIP batch (PNG + WAV)',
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

    for (const testCase of skipSmoke ? [] : downloadCases) {
      const known = new Set(listDownloads(downloadsDir));
      let response;
      try {
        response = await sendMessage(testCase.message);
      } catch (err) {
        results.push({ name: testCase.name, ok: false, detail: `harness error: ${err.message}` });
        continue;
      }
      if (!response || response.ok !== true || typeof response.downloadId !== 'number') {
        results.push({ name: testCase.name, ok: false, detail: `response: ${describeResponse(response)}` });
        continue;
      }
      const file = await waitForDownloadFile(downloadsDir, known, testCase.exts);
      if (!file) {
        results.push({
          name: testCase.name,
          ok: false,
          detail: `no .${testCase.exts.join('/.')} file with size > 0 within ${DOWNLOAD_WAIT_TIMEOUT_MS}ms (response: ${describeResponse(response)})`
        });
        continue;
      }
      results.push({ name: testCase.name, ok: true, detail: `${file.name} (${file.size} bytes, downloadId ${response.downloadId})` });
    }

    const captureName = 'tab capture unavailable error code';
    try {
      if (skipSmoke) {
        throw new Error('skipped');
      }
      const response = await sendMessage({
        type: 'START_TAB_CAPTURE',
        payload: { tabId: tabInfo.tabId, tabUrl: tabInfo.tabUrl }
      });
      const ok = Boolean(response) && response.ok === false && response.error === TAB_CAPTURE_ERROR_CODE;
      results.push({ name: captureName, ok, detail: `response: ${describeResponse(response)}` });
    } catch (err) {
      if (!skipSmoke) {
        results.push({ name: captureName, ok: false, detail: `harness error: ${err.message}` });
      }
    }

    for (const result of results) {
      console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.name} - ${result.detail}`);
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
        baseUrl,
        downloadsDir,
        routes,
        recorded,
        callInContext,
        openTab,
        waitForPage,
        sendMessage,
        evaluateInExtension,
        report: (name, ok, detail) => {
          results.push({ name, ok, detail });
          console.log(`${ok ? 'PASS' : 'FAIL'} ${name} - ${detail}`);
        },
        log: (line) => console.log(line)
      });
    } catch (err) {
      results.push({ name: 'extended cases', ok: false, detail: `harness error: ${err.message}` });
      console.log(`FAIL extended cases - harness error: ${err.message}`);
    }

    // Runs last so it does not change the conditions of the cases above.
    try {
      results.push(await runHostAccessCase(bidi, baseUrl));
    } catch (err) {
      results.push({ name: HOST_ACCESS_CASE_NAME, ok: false, detail: `harness error: ${err.message}` });
    }
  } finally {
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
    if (server) {
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      server.close();
    }
    const removed = await removeDirWithRetry(workDir);
    if (!removed) {
      console.warn(`Could not remove temp directory: ${workDir}`);
    }
  }

  let failed = 0;
  for (const result of results) {
    if (!result.ok) {
      failed += 1;
    }
  }
  const elapsedSec = Math.round((Date.now() - runStarted) / MS_PER_SECOND);
  console.log('Summary:');
  for (const result of results) {
    console.log(`  ${result.ok ? 'PASS' : 'FAIL'} ${result.name}`);
  }
  if (failed > 0) {
    throw new Error(`Firefox E2E: ${failed} of ${results.length} cases failed (${elapsedSec} s).`);
  }
  console.log(`Firefox E2E passed (${results.length} cases, ${elapsedSec} s).`);
}

runE2E().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
