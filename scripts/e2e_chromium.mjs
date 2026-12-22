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
 * Chromium end-to-end check for the unpacked extension.
 *
 * Usage:
 *   node scripts/e2e_chromium.mjs [--strict]
 *
 * Strict mode (--strict flag or CI_E2E_STRICT=1): the run fails (non-zero exit)
 * when no browser binary is found or when the extension could not be loaded.
 * Outside strict mode these cases are reported as SKIPPED and exit 0.
 *
 * Browser binary lookup: the CHROME_PATH environment variable takes precedence
 * over every built-in candidate path. When it is set but the file does not exist the
 * run fails in strict mode (SKIPPED otherwise) instead of silently using another
 * browser. Branded Google Chrome 137+ ignores --load-extension, so CI should point
 * CHROME_PATH at a Chrome for Testing (or Chromium) binary.
 *
 * After the extension checks it runs the real download flows (scripts/e2e/flows.mjs) and the
 * MSE animated export flows (scripts/e2e/mse_flows.mjs): a clip recorded in Chromium itself
 * is fed to an MSE page, captured by the extension and exported as a GIF, once as WebM and
 * once as fragmented MP4. The fMP4 flow is reported as SKIPPED (not a failure, also in
 * strict mode) when this build cannot record or play MP4 through MediaRecorder or MSE. A last
 * flow (scripts/e2e/popup_ui_flows.mjs) opens the real action popup and drives it with trusted
 * mouse clicks for an MSE capture: the card GIF button, "+ Pack", then the pack drawer export.
 * Another flow (mse-iframe-prune) checks that captures of a reloaded or removed iframe leave
 * the tab listing. A live TS + packed AAC flow (scripts/e2e/live_transmux_flows.mjs) records a
 * master playlist with an H.264 TS video playlist and a separate ADTS audio rendition and checks
 * the two-track fragmented MP4 it saves. Two more flows (scripts/e2e/live_discontinuity_flows.mjs)
 * record a live TS playlist whose PTS timeline restarts, with the discontinuity tagged and with the
 * restart segment never listed, and check that the decode times stay continuous.
 *
 * The shared download flows end with referer-scope: the master and media playlists are served on
 * 127.0.0.1 while init and segments are absolute URLs on a second listener bound to 127.0.0.2,
 * and every request under /referer/ is refused with 403 unless it carries the page URL as Referer.
 * When 127.0.0.2 cannot be bound the flow is reported as SKIPPED (a visible note, not a pass) in
 * the closing summary line; in strict mode that skip fails the run.
 *
 * The whole run is capped by E2E_TOTAL_TIMEOUT_MS; on expiry Chrome is killed and the
 * temporary directories are removed before the process exits with a failure.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDownloadFlows } from './e2e/flows.mjs';
import { createMediaRoutes } from './e2e/fixtures.mjs';
import { createRefererRoutes, listenOnSecondHost } from './e2e/referer_scope.mjs';
import { createLiveTransmuxRoutes } from './e2e/live_transmux_fixtures.mjs';
import { runLiveTransmuxFlows } from './e2e/live_transmux_flows.mjs';
import {
  createLiveDiscontinuityRoutes,
  LIVE_DISCONTINUITY_MODE_SKIPPED,
  LIVE_DISCONTINUITY_MODE_TAGGED
} from './e2e/live_discontinuity_fixtures.mjs';
import { runLiveDiscontinuityFlows } from './e2e/live_discontinuity_flows.mjs';
import { runMseFlows } from './e2e/mse_flows.mjs';
import { createRecordedMediaRoutes } from './e2e/recorded_media.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome'
].filter(Boolean);

const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAFAAAABQCAYAAACOEfKtAAAAPElEQVR4nO3BMQEAAADCoPVPbQ0PoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADg3w0AAf8BAAE0AAH4sAAAAABJRU5ErkJggg==';
const DEVTOOLS_STARTUP_TIMEOUT_MS = 45000;
const EXTENSION_TARGET_TIMEOUT_MS = 8000;
const EXTENSION_STARTUP_TIMEOUT_MS = 30000;
const EXTENSION_PROBE_TIMEOUT_MS = 8000;
// Below the 6 minute CI step timeout, so the watchdog reports the failure before the step is killed.
const E2E_TOTAL_TIMEOUT_MS = 300000;
const WEBSOCKET_OPEN = 1;
const EXIT_FLUSH_MS = 200;
const EXIT_CODE_OK = 0;
const EXIT_CODE_FAILED = 1;
const DEFAULT_PREDICATE_TIMEOUT_MS = 20000;
const CDP_CONNECT_TIMEOUT_MS = 15000;
const CDP_REQUEST_TIMEOUT_MS = 15000;
const PORT_FILE_POLL_INTERVAL_MS = 100;
const PREDICATE_POLL_INTERVAL_MS = 100;
const EXTENSION_POLL_INTERVAL_MS = 150;
const BROWSER_CLOSE_RACE_MS = 1500;
const CHROME_EXIT_WAIT_MS = 5000;
const HOST_ACCESS_SETTLE_MS = 1000;
const HOST_ACCESS_ORIGIN = '<all_urls>';
const HOST_ACCESS_BANNER_ID = 'hostAccessBanner';
const HIDDEN_CLASS = 'hidden';
const REMOVE_DIR_OPTIONS = Object.freeze({ recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
const DOWNLOAD_DIR_PREFIX = 'media-harvest-e2e-dl-';
const USER_DATA_DIR_PREFIX = 'media-harvest-e2e-';
const PROFILE_DIR_NAME = 'Default';
const PREFERENCES_FILE_NAME = 'Preferences';

/**
 * Locates the browser binary. CHROME_PATH wins over every candidate and is never silently
 * replaced: when it is set but missing, the lookup reports it as missing.
 * @returns {{ path: string, missingConfigured: string }} The binary path ('' when none was
 *   found) and the CHROME_PATH value that points to a missing file ('' otherwise).
 */
function findChromeBinary() {
  const configured = process.env.CHROME_PATH || '';
  if (configured) {
    return fs.existsSync(configured)
      ? { path: configured, missingConfigured: '' }
      : { path: '', missingConfigured: configured };
  }
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return { path: candidate, missingConfigured: '' };
    }
  }
  return { path: '', missingConfigured: '' };
}

/**
 * Seeds the Chrome profile so downloads land in a known directory without a prompt.
 * @param {string} userDataDir Chrome user data directory.
 * @param {string} downloadDir Absolute download directory.
 */
function seedProfilePreferences(userDataDir, downloadDir) {
  const profileDir = path.join(userDataDir, PROFILE_DIR_NAME);
  fs.mkdirSync(profileDir, { recursive: true });
  const preferences = {
    download: {
      default_directory: downloadDir,
      prompt_for_download: false,
      directory_upgrade: true
    },
    safebrowsing: { enabled: false }
  };
  fs.writeFileSync(path.join(profileDir, PREFERENCES_FILE_NAME), JSON.stringify(preferences));
}

async function createFixtureServer() {
  const routes = createMediaRoutes();
  const liveTs = createLiveTransmuxRoutes();
  const liveDiscontinuity = {
    [LIVE_DISCONTINUITY_MODE_TAGGED]: createLiveDiscontinuityRoutes(LIVE_DISCONTINUITY_MODE_TAGGED),
    [LIVE_DISCONTINUITY_MODE_SKIPPED]: createLiveDiscontinuityRoutes(LIVE_DISCONTINUITY_MODE_SKIPPED)
  };
  const recorded = createRecordedMediaRoutes();
  const referer = createRefererRoutes();
  const pngBuffer = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Media Harvest E2E Fixture</title></head>
<body>
  <img id="hero" src="/media/banner.png" width="120" height="80" alt="hero">
  <svg id="brandLogo" width="48" height="48" viewBox="0 0 48 48">
    <circle cx="24" cy="24" r="20" fill="#0369a1"/>
  </svg>
  <svg style="display:none">
    <symbol id="e2e-star" viewBox="0 0 24 24">
      <polygon points="12,2 15,9 22,9 16,14 18,21 12,17 6,21 8,14 2,9 9,9"/>
    </symbol>
  </svg>
  <svg id="useIcon" width="32" height="32"><use href="#e2e-star"/></svg>
  <canvas id="paintCanvas" width="160" height="160"></canvas>
  <script>
    const c = document.getElementById('paintCanvas');
    const ctx = c.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 160, 160);
    grad.addColorStop(0, '#0284c7');
    grad.addColorStop(0.5, '#10b981');
    grad.addColorStop(1, '#f59e0b');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 160, 160);
    ctx.fillStyle = '#0f172a';
    for (let i = 0; i < 8; i += 1) {
      ctx.beginPath();
      ctx.arc(20 + i * 18, 80, 12, 0, Math.PI * 2);
      ctx.fill();
    }
  </script>
</body>
</html>`;

  const requestHandler = (req, res) => {
    if (referer.handle(req, res) || recorded.handle(req, res) || routes.handle(req, res) || liveTs.handle(req, res)
      || liveDiscontinuity[LIVE_DISCONTINUITY_MODE_TAGGED].handle(req, res)
      || liveDiscontinuity[LIVE_DISCONTINUITY_MODE_SKIPPED].handle(req, res)) {
      return;
    }
    const reqUrl = String(req.url || '/');
    if (reqUrl.startsWith('/media/banner.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': pngBuffer.length });
      res.end(pngBuffer);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  };
  const server = http.createServer(requestHandler);

  const first = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
  // Second listener, same handler: the referer-scope flow needs a different host, not another port.
  const second = await listenOnSecondHost(requestHandler);
  const refererScope = second.skipped
    ? { routes: referer, secondBaseUrl: '', skipReason: second.skipped }
    : { routes: referer, secondBaseUrl: second.baseUrl, skipReason: '' };
  return {
    server: first.server,
    secondServer: second.server || null,
    baseUrl: first.baseUrl,
    routes,
    liveTs,
    liveDiscontinuity,
    recorded,
    refererScope
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
    this.closed = false;
  }

  async connect(timeoutMs = CDP_CONNECT_TIMEOUT_MS) {
    this.ws = new WebSocket(this.wsUrl);
    let timer = null;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`CDP WebSocket did not open within ${timeoutMs}ms`)), timeoutMs);
        this.ws.addEventListener('open', resolve, { once: true });
        this.ws.addEventListener('error', (ev) => reject(new Error(`CDP WebSocket error: ${ev.message || 'failed'}`)), { once: true });
      });
    } finally {
      clearTimeout(timer);
    }
    this.ws.addEventListener('close', () => this.rejectPending('CDP socket closed'));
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
        if (msg.error) {
          entry.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result || {});
        }
      }
    });
  }

  /**
   * Rejects every request still waiting for an answer.
   * @param {string} reason
   */
  rejectPending(reason) {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.reject(new Error(reason));
    }
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = CDP_REQUEST_TIMEOUT_MS) {
    if (this.closed || !this.ws || this.ws.readyState !== WEBSOCKET_OPEN) {
      return Promise.reject(new Error(`CDP request ${method} refused: the connection is closed`));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP request ${method} timed out after ${timeoutMs}ms`));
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
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.closed = true;
    this.rejectPending('CDP connection closed');
    if (this.ws) {
      this.ws.close();
    }
  }
}

function terminateChromeProcess(proc) {
  if (!proc) {
    return;
  }
  try {
    if (proc.stdout) proc.stdout.destroy();
    if (proc.stderr) proc.stderr.destroy();
  } catch {
    // Ignore stream teardown errors
  }
  if (proc.exitCode === null && !proc.killed) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Ignore kill errors if already exited
    }
  }
}

async function launchChromeWithExtension(chromePath, userDataDir) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-crash-reporter',
    '--disable-dev-shm-usage',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-gpu',
    // Without this, tabs hang on about:blank on Windows hosts whose proxy auto-detection stalls
    // (measured with Chrome for Testing 143); the fixture is served from 127.0.0.1 anyway.
    '--no-proxy-server',
    `--disable-extensions-except=${ROOT_DIR}`,
    `--load-extension=${ROOT_DIR}`
  ];
  const env = { ...process.env };
  if (process.platform === 'linux') {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
    env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/nonexistent';
  }

  const proc = spawn(chromePath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
  const activePortFile = path.join(userDataDir, 'DevToolsActivePort');
  let stderrText = '';
  const wsUrl = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      clearInterval(portPoller);
      proc.stderr.off('data', onData);
      if (err) {
        terminateChromeProcess(proc);
        reject(err);
      } else {
        resolve(value);
      }
    };

    const timeout = setTimeout(() => {
      finish(new Error(`Timed out waiting for Chrome DevTools WS URL. Stderr: ${stderrText}`));
    }, DEVTOOLS_STARTUP_TIMEOUT_MS);

    const portPoller = setInterval(() => {
      try {
        if (!fs.existsSync(activePortFile)) {
          return;
        }
        const lines = fs.readFileSync(activePortFile, 'utf8').trim().split(/\r?\n/);
        const port = Number(lines[0]);
        const wsPath = (lines[1] || '').trim();
        if (Number.isInteger(port) && port > 0 && wsPath.startsWith('/')) {
          finish(null, `ws://127.0.0.1:${port}${wsPath}`);
        }
      } catch {
        // File may still be flushing
      }
    }, PORT_FILE_POLL_INTERVAL_MS);

    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      stderrText += text;
      const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        finish(null, match[1]);
      }
    };
    proc.stderr.on('data', onData);
    proc.once('exit', (code) => {
      finish(new Error(`Chrome exited prematurely with code ${code}. Stderr: ${stderrText}`));
    });
  });

  return { proc, wsUrl };
}

async function waitForExtensionId(cdp, timeoutMs = EXTENSION_TARGET_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const extTarget = (targetInfos || []).find((t) =>
      typeof t.url === 'string'
      && t.url.startsWith('chrome-extension://')
      && t.url.includes('/src/background/service_worker.js')
    );
    if (extTarget) {
      const hostMatch = extTarget.url.match(/^chrome-extension:\/\/([^/]+)/);
      if (hostMatch) {
        return { extensionId: hostMatch[1], targetInfos };
      }
    }
    await new Promise((r) => setTimeout(r, EXTENSION_POLL_INTERVAL_MS));
  }
  return { extensionId: '', targetInfos: [] };
}

async function waitForPredicate(cdp, sessionId, expression, timeoutMs = DEFAULT_PREDICATE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await cdp.send('Runtime.evaluate', {
        expression,
        returnByValue: true
      }, sessionId);
      if (res && res.result && res.result.value) {
        return true;
      }
    } catch {
      // Page context may still be navigating
    }
    await new Promise((r) => setTimeout(r, PREDICATE_POLL_INTERVAL_MS));
  }
  return false;
}

async function createTargetSession(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId,
    flatten: true
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  return { targetId, sessionId };
}

/**
 * Waits for a child process to exit, giving up after a cap.
 * @param {import('node:child_process').ChildProcess|null} proc
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function waitForProcessExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Removes a temporary directory, warning (instead of failing silently) when it stays behind.
 * @param {string|null} dir
 */
function removeTempDir(dir) {
  if (!dir) {
    return;
  }
  try {
    fs.rmSync(dir, REMOVE_DIR_OPTIONS);
  } catch (err) {
    console.warn(`Could not remove temporary directory ${dir}: ${err && err.message ? err.message : err}`);
  }
}

/**
 * Stops Chrome and the fixture server and removes the temporary directories. Every resource
 * is optional because the run may have failed before it was created.
 * @param {{ userDataDir: string|null, downloadDir: string|null, server: import('node:http').Server|null, secondServer: import('node:http').Server|null, proc: import('node:child_process').ChildProcess|null, cdp: CdpClient|null }} state
 */
async function releaseResources(state) {
  if (state.cdp) {
    await Promise.race([
      state.cdp.send('Browser.close').catch(() => {}),
      new Promise((r) => setTimeout(r, BROWSER_CLOSE_RACE_MS))
    ]);
    state.cdp.close();
  }
  const exited = waitForProcessExit(state.proc, CHROME_EXIT_WAIT_MS);
  terminateChromeProcess(state.proc);
  await exited;
  for (const fixtureServer of [state.server, state.secondServer]) {
    if (fixtureServer) {
      if (typeof fixtureServer.closeAllConnections === 'function') {
        fixtureServer.closeAllConnections();
      }
      fixtureServer.close();
    }
  }
  removeTempDir(state.userDataDir);
  removeTempDir(state.downloadDir);
}

/**
 * Runs the checks against a freshly launched Chrome, registering every resource it creates
 * on `state` so that the caller can release them whatever happens.
 * @param {object} state Resource registry filled in as resources are created.
 * @param {string} chromePath
 * @param {boolean} strictMode
 */
async function executeE2E(state, chromePath, strictMode) {
  state.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), USER_DATA_DIR_PREFIX));
  state.downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), DOWNLOAD_DIR_PREFIX));
  const { downloadDir } = state;
  seedProfilePreferences(state.userDataDir, downloadDir);
  const { server, secondServer, baseUrl, routes, liveTs, liveDiscontinuity, recorded, refererScope } = await createFixtureServer();
  state.server = server;
  state.secondServer = secondServer;

  const launched = await launchChromeWithExtension(chromePath, state.userDataDir);
  state.proc = launched.proc;
  const cdp = new CdpClient(launched.wsUrl);
  state.cdp = cdp;
  await cdp.connect();

  // 0. Wait for the extension service worker BEFORE opening the fixture tab, so the browser
  // has finished starting the extension before any page is created.
  const { extensionId } = await waitForExtensionId(
    cdp,
    strictMode ? EXTENSION_STARTUP_TIMEOUT_MS : EXTENSION_PROBE_TIMEOUT_MS
  );
  if (!extensionId && strictMode) {
    throw new Error('STRICT_E2E_FAILED: extension was not loaded (service worker target not found). The browser may ignore --load-extension; set CHROME_PATH to Chrome for Testing or Chromium.');
  }

  // 1. Navigate real page tab to local test fixture
  const { sessionId: pageSessionId } = await createTargetSession(cdp, `${baseUrl}/page.html`);

  const pageReady = await waitForPredicate(
    cdp,
    pageSessionId,
    'document.readyState === "complete" && document.images.length >= 1 && document.querySelectorAll("svg").length >= 3'
  );
  if (!pageReady) {
    const diag = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify({ href: location.href, ready: document.readyState, imgs: document.images.length, svgs: document.querySelectorAll("svg").length, body: document.body ? document.body.innerText.slice(0, 120) : "" })',
      returnByValue: true
    }, pageSessionId).catch((e) => ({ result: { value: String(e) } }));
    assert.fail(`Fixture page did not finish loading within timeout: ${diag && diag.result ? diag.result.value : ''}`);
  }
  const domCheck = await cdp.send('Runtime.evaluate', {
    expression: 'JSON.stringify({ title: document.title, svgs: document.querySelectorAll("svg").length, imgs: document.images.length })',
    returnByValue: true
  }, pageSessionId);
  const parsedDom = JSON.parse(domCheck.result.value);
  assert.equal(parsedDom.title, 'Media Harvest E2E Fixture');
  assert.equal(parsedDom.svgs, 3);
  assert.equal(parsedDom.imgs, 1);

  // 2. Verify Canvas SVG -> PNG rasterization and DEFLATE CompressionStream in real Chrome engine
  const canvasCheck = await cdp.send('Runtime.evaluate', {
    expression: `(async () => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="20" fill="#0369a1"/></svg>';
      const srcUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = srcUrl; });
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 512;
      canvas.getContext('2d').drawImage(img, 0, 0, 512, 512);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));

      const rawPayload = new TextEncoder().encode(svg.repeat(8));
      const compressedStream = new Blob([rawPayload]).stream().pipeThrough(new CompressionStream('deflate-raw'));
      const compressedBuf = new Uint8Array(await new Response(compressedStream).arrayBuffer());
      const restoredStream = new Blob([compressedBuf]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const restoredText = await new Response(restoredStream).text();

      return {
        width: canvas.width,
        height: canvas.height,
        size: blob ? blob.size : 0,
        type: blob ? blob.type : '',
        deflateSmaller: compressedBuf.byteLength < rawPayload.byteLength,
        roundTripOk: restoredText === svg.repeat(8)
      };
    })()`,
    awaitPromise: true,
    returnByValue: true
  }, pageSessionId);
  assert.equal(canvasCheck.result.value.width, 512);
  assert.equal(canvasCheck.result.value.type, 'image/png');
  assert.ok(canvasCheck.result.value.size > 200);
  assert.equal(canvasCheck.result.value.deflateSmaller, true);
  assert.equal(canvasCheck.result.value.roundTripOk, true);

  // 3. Verify unpacked MV3 extension target / popup UI if allowed by browser build
  if (extensionId) {
    const { sessionId: popupSessionId } = await createTargetSession(
      cdp,
      `chrome-extension://${extensionId}/src/popup/popup.html`
    );

    const popupReady = await waitForPredicate(
      cdp,
      popupSessionId,
      'document.readyState === "complete" && Boolean(document.getElementById("minImagePxSelect"))'
    );
    assert.equal(popupReady, true, 'Extension popup UI did not initialize within timeout');

    const popupCheck = await cdp.send('Runtime.evaluate', {
      expression: `JSON.stringify({
        url: location.href,
        readyState: document.readyState,
        hasMinPxSelect: Boolean(document.getElementById('minImagePxSelect')),
        hasExtSelect: Boolean(document.getElementById('imageExtFilterSelect')),
        hasOrientationSelect: Boolean(document.getElementById('imageOrientationFilterSelect')),
        hasScaleSelect: Boolean(document.getElementById('imageScaleSelect')),
        hasZipBtn: Boolean(document.getElementById('downloadZipBtn')),
        hasTabCaptureBtn: Boolean(document.getElementById('tabCaptureBtn')),
        hasLightbox: Boolean(document.getElementById('imageLightbox')),
        hasLightboxToolbar: Boolean(document.getElementById('lightboxBgLightBtn') && document.getElementById('lightboxCopyBtn') && document.getElementById('lightboxDownloadBtn')),
        hasLightboxPalette: Boolean(document.getElementById('lightboxPaletteBar') && document.getElementById('lightboxCurrentColorBtn')),
        orientationOptions: document.getElementById('imageOrientationFilterSelect') ? document.getElementById('imageOrientationFilterSelect').options.length : 0,
        scaleOptions: document.getElementById('imageScaleSelect') ? document.getElementById('imageScaleSelect').options.length : 0
      })`,
      returnByValue: true
    }, popupSessionId);
    const popupState = JSON.parse(popupCheck.result.value);
    assert.equal(popupState.hasMinPxSelect, true, popupCheck.result.value);
    assert.equal(popupState.hasExtSelect, true, popupCheck.result.value);
    assert.equal(popupState.hasOrientationSelect, true, popupCheck.result.value);
    assert.equal(popupState.hasScaleSelect, true, popupCheck.result.value);
    assert.equal(popupState.hasZipBtn, true, popupCheck.result.value);
    assert.equal(popupState.hasTabCaptureBtn, true, popupCheck.result.value);
    assert.equal(popupState.hasLightbox, true, popupCheck.result.value);
    assert.equal(popupState.hasLightboxToolbar, true, popupCheck.result.value);
    assert.equal(popupState.hasLightboxPalette, true, popupCheck.result.value);
    assert.equal(popupState.orientationOptions, 4, popupCheck.result.value);
    assert.equal(popupState.scaleOptions, 4, popupCheck.result.value);

    // The banner ships hidden, so give the popup's async permissions check time to resolve
    // before asserting it stayed hidden.
    await new Promise((r) => setTimeout(r, HOST_ACCESS_SETTLE_MS));
    const hostAccessCheck = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        const banner = document.getElementById(${JSON.stringify(HOST_ACCESS_BANNER_ID)});
        const granted = await chrome.permissions.contains({ origins: [${JSON.stringify(HOST_ACCESS_ORIGIN)}] });
        return JSON.stringify({
          hasBanner: Boolean(banner),
          bannerHidden: Boolean(banner) && banner.classList.contains(${JSON.stringify(HIDDEN_CLASS)}),
          granted
        });
      })()`,
      awaitPromise: true,
      returnByValue: true
    }, popupSessionId);
    const hostAccessState = JSON.parse(hostAccessCheck.result.value);
    assert.equal(hostAccessState.hasBanner, true, `Host access banner is missing from the popup: ${hostAccessCheck.result.value}`);
    assert.equal(
      hostAccessState.granted,
      true,
      `${HOST_ACCESS_ORIGIN} should be granted at install on Chromium: ${hostAccessCheck.result.value}`
    );
    assert.equal(
      hostAccessState.bannerHidden,
      true,
      `Host access banner was shown on Chromium although ${HOST_ACCESS_ORIGIN} is granted at install: ${hostAccessCheck.result.value}`
    );

    const lightboxToggleCheck = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const lightBtn = document.getElementById('lightboxBgLightBtn');
        const stage = document.getElementById('lightboxStage');
        lightBtn.click();
        return {
          hasLightClass: stage ? stage.classList.contains('is-bg-light') : false,
          btnActive: lightBtn.classList.contains('is-active')
        };
      })()`,
      returnByValue: true
    }, popupSessionId);
    assert.equal(lightboxToggleCheck.result.value.hasLightClass, true);
    assert.equal(lightboxToggleCheck.result.value.btnActive, true);

    const mediaCheck = await cdp.send('Runtime.evaluate', {
      expression: `(async () => {
        const tabs = await chrome.tabs.query({ url: '${baseUrl}/*' });
        if (!tabs.length) return { ok: false, count: 0, error: 'NO_TABS_FOUND' };
        const res = await chrome.runtime.sendMessage({
          type: 'GET_MEDIA_FOR_TAB',
          tabId: tabs[0].id,
          tabUrl: tabs[0].url
        });
        return {
          ok: Boolean(res && res.ok),
          error: res && res.error ? res.error : '',
          count: res && Array.isArray(res.items) ? res.items.length : 0,
          hasSvg: res && Array.isArray(res.items) ? res.items.some((i) => i.ext === 'svg') : false,
          hasCanvasPng: res && Array.isArray(res.items) ? res.items.some((i) => i.ext === 'png' && typeof i.url === 'string' && i.url.startsWith('data:image/png;base64,')) : false,
          exts: res && Array.isArray(res.items) ? res.items.map((i) => i.ext) : []
        };
      })()`,
      awaitPromise: true,
      returnByValue: true
    }, popupSessionId);
    assert.equal(mediaCheck.result.value.ok, true, JSON.stringify(mediaCheck.result.value));
    assert.equal(mediaCheck.result.value.hasSvg, true, JSON.stringify(mediaCheck.result.value));
    assert.equal(mediaCheck.result.value.hasCanvasPng, true, JSON.stringify(mediaCheck.result.value));
    assert.ok(mediaCheck.result.value.count >= 3, JSON.stringify(mediaCheck.result.value));

    // 4. Verify stream_saver.html + vendored muxjs.Transmuxer availability in extension runtime
    const { sessionId: saverSessionId } = await createTargetSession(
      cdp,
      `chrome-extension://${extensionId}/src/saver/stream_saver.html`
    );
    const saverReady = await waitForPredicate(
      cdp,
      saverSessionId,
      'document.readyState === "complete" && Boolean(document.getElementById("startBtn"))'
    );
    assert.equal(saverReady, true, 'stream_saver.html did not initialize within timeout');
    const saverCheck = await cdp.send('Runtime.evaluate', {
      expression: '({ hasStart: Boolean(document.getElementById("startBtn")), hasMuxjs: typeof globalThis.muxjs === "object" && typeof globalThis.muxjs.Transmuxer === "function" })',
      returnByValue: true
    }, saverSessionId);
    assert.equal(saverCheck.result.value.hasStart, true);
    assert.equal(saverCheck.result.value.hasMuxjs, true);

    // 5. Real download flows driven through the extension message API
    const downloadFlows = await runDownloadFlows({
      cdp,
      sessionId: popupSessionId,
      baseUrl,
      downloadDir,
      routes,
      refererScope,
      log: (line) => console.log(line)
    });
    await runLiveTransmuxFlows({
      cdp,
      sessionId: popupSessionId,
      baseUrl,
      downloadDir,
      routes,
      liveTs,
      log: (line) => console.log(line)
    });
    await runLiveDiscontinuityFlows({
      cdp,
      sessionId: popupSessionId,
      baseUrl,
      downloadDir,
      routes,
      liveDiscontinuity,
      log: (line) => console.log(line)
    });

    // 6. MSE capture to GIF, on clips recorded in this browser (WebM, then fMP4)
    const mse = await runMseFlows({
      cdp,
      sessionId: popupSessionId,
      baseUrl,
      downloadDir,
      recorded,
      isAborted: () => Boolean(state.aborted),
      openPage: (url) => createTargetSession(cdp, url),
      closePage: (targetId) => cdp.send('Target.closeTarget', { targetId }).then(() => {}, () => {}),
      log: (line) => console.log(line)
    });

    if (strictMode) {
      const refererSkip = downloadFlows.skipped.find((entry) => entry.name === 'referer-scope');
      if (refererSkip) {
        throw new Error(`STRICT_E2E_FAILED: download flow ${refererSkip.name} was skipped: ${refererSkip.reason}`);
      }
    }

    const skippedFlowNotes = downloadFlows.skipped.map((entry) => ` SKIPPED download flow ${entry.name}: ${entry.reason}.`).join('');
    console.log(`Chromium MV3 E2E passed (extension loaded: ${extensionId}, detected ${mediaCheck.result.value.count} media items, download flows verified, live TS + AAC transmux, MSE to GIF, popup UI, iframe prune and popup batch flows: ${mse.passed} passed, ${mse.skipped} skipped).${skippedFlowNotes}`);
  } else {
    console.log('Chromium E2E SKIPPED (extension not loaded: --load-extension is likely disabled on this browser build; DOM & Canvas checks only, extension checks not run).');
  }
}

async function runE2E() {
  const strictMode = process.argv.includes('--strict') || process.env.CI_E2E_STRICT === '1';
  const { path: chromePath, missingConfigured } = findChromeBinary();
  if (missingConfigured) {
    if (strictMode) {
      throw new Error(`STRICT_E2E_FAILED: CHROME_PATH does not exist: ${missingConfigured}`);
    }
    console.log(`Chromium E2E SKIPPED (CHROME_PATH does not exist: ${missingConfigured}).`);
    return;
  }
  if (!chromePath) {
    if (strictMode) {
      throw new Error('STRICT_E2E_FAILED: Chrome/Edge binary not found.');
    }
    console.log('Chromium E2E SKIPPED (Chrome/Edge binary not found).');
    return;
  }

  const state = { userDataDir: null, downloadDir: null, server: null, secondServer: null, proc: null, cdp: null, aborted: false };
  let deadlineTimer = null;
  const deadline = new Promise((_, reject) => {
    deadlineTimer = setTimeout(() => {
      state.aborted = true;
      reject(new Error(`E2E_TIMEOUT: the run exceeded ${E2E_TOTAL_TIMEOUT_MS}ms and was aborted.`));
    }, E2E_TOTAL_TIMEOUT_MS);
  });

  try {
    await Promise.race([executeE2E(state, chromePath, strictMode), deadline]);
  } finally {
    clearTimeout(deadlineTimer);
    await releaseResources(state);
  }
}

/**
 * Exits explicitly once the resources are released, so that a run that is still executing in
 * the background after an abort cannot keep the process alive.
 * @param {number} code
 */
function exitSoon(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), EXIT_FLUSH_MS);
}

runE2E().then(() => exitSoon(EXIT_CODE_OK), (err) => {
  console.error(err);
  exitSoon(EXIT_CODE_FAILED);
});
