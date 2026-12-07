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
 * Browser-neutral fixtures for media recorded inside the browser under test, shared by the
 * Chromium and Firefox end-to-end runs:
 *
 *   - a recorder page whose script records a canvas animation (WebM, and fragmented MP4 when
 *     the build can encode it) and an oscillator tone with MediaRecorder, then uploads each
 *     recording to the fixture server;
 *   - an MSE page whose script feeds recorded bytes to a SourceBuffer so that the extension
 *     MSE hook captures them;
 *   - the routes serving both pages, the upload endpoint and the recorded files;
 *   - pure helpers (MSE MIME candidates, MSE item lookup, animated export payload).
 */

import path from 'node:path';

export const RECORDER_PAGE_PATH = '/recorder.html';
export const MSE_PAGE_PATH = '/mse.html';
export const MSE_FRAME_HOST_PAGE_PATH = '/mse_frame_host.html';
export const MSE_FRAME_HOST_PAGE_TITLE = 'Media Harvest MSE Frame Host Fixture';
export const MSE_FRAME_HOST_IFRAME_ID = 'f';
export const MSE_FRAME_QUERY = '?case=frame';
export const RECORDER_PAGE_TITLE = 'Media Harvest Recorder Fixture';
export const MSE_PAGE_TITLE = 'Media Harvest MSE Fixture';
export const RECORDED_PATH_PREFIX = '/recorded/';
export const RECORDED_VIDEO_NAME = 'clip.webm';
export const RECORDED_VIDEO_MP4_NAME = 'clip.mp4';
export const RECORDED_AUDIO_NAME = 'tone.webm';
// The MSE hook only announces a stream once it holds 32 KiB (MIN_NOTIFY_BYTES in
// src/content/mse_hook.js), so a recorded clip must exceed that to be listed. The canvas is
// filled with random color blocks and the recorder gets an explicit bitrate to get there.
export const MIN_MSE_NOTIFY_BYTES = 32 * 1024;

/**
 * MediaRecorder type candidates, in preference order.
 * @type {Readonly<{ webm: ReadonlyArray<string>, mp4: ReadonlyArray<string>, audio: ReadonlyArray<string> }>}
 */
export const RECORDER_TYPES = Object.freeze({
  webm: Object.freeze(['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm']),
  mp4: Object.freeze([
    'video/mp4;codecs=avc1.42E01E',
    'video/mp4;codecs=avc1.4D401E',
    'video/mp4;codecs=avc1.64001E',
    'video/mp4;codecs=avc1',
    'video/mp4;codecs=avc3',
    'video/mp4'
  ]),
  audio: Object.freeze(['audio/webm;codecs=opus', 'audio/webm'])
});

/**
 * MediaSource type fallbacks: the WebM candidates used when no type is given, and the H.264
 * candidates tried after a recorded MP4 type.
 * @type {Readonly<{ webm: ReadonlyArray<string>, mp4Avc: ReadonlyArray<string> }>}
 */
export const MSE_MIME_LISTS = Object.freeze({
  webm: Object.freeze(['video/webm; codecs="vp8"', 'video/webm; codecs="vp9"', 'video/webm']),
  mp4Avc: Object.freeze([
    'video/mp4; codecs="avc1.42E01E"',
    'video/mp4; codecs="avc1.4D401E"',
    'video/mp4; codecs="avc1.64001E"'
  ])
});

const UPLOAD_PATH_PREFIX = '/upload/';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_METHOD_GET = 'GET';
const HTTP_METHOD_POST = 'POST';
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MIME_FALLBACK = 'application/octet-stream';
const MIME_HTML = 'text/html; charset=utf-8';
const MIME_TEXT = 'text/plain';
const ROUTE_BASE_URL = 'http://fixture.invalid';

const CANVAS_WIDTH = 160;
const CANVAS_HEIGHT = 120;
const CANVAS_FPS = 15;
const RECORD_DURATION_MS = 2000;
const RECORD_TIMESLICE_MS = 100;
const RECORDER_TIMEOUT_MS = 30000;
// Without a sound device or sound server an AudioContext may never reach "running", and its
// close() may never settle either: both are bounded so that the page call fails with the
// context state instead of hanging.
const AUDIO_RESUME_TIMEOUT_MS = 10000;
const AUDIO_CLOSE_TIMEOUT_MS = 10000;
// Each recorder page function runs inside one BiDi script.callFunction, bounded at 120 s by the
// Firefox runner. Its worst case (the upload to the local fixture server aside) must stay well
// under that, so that the page reports its own error first.
const RECORDER_CALL_BUDGET_MS = 60000;
const RECORD_VIDEO_WORST_CASE_MS = RECORD_DURATION_MS + RECORDER_TIMEOUT_MS;
const RECORD_AUDIO_WORST_CASE_MS = AUDIO_RESUME_TIMEOUT_MS + RECORD_DURATION_MS + RECORDER_TIMEOUT_MS + AUDIO_CLOSE_TIMEOUT_MS;
const VIDEO_BITS_PER_SECOND = 600000;
const NOISE_BLOCK_PX = 8;
const TONE_FREQUENCY_HZ = 440;
const MARKER_STEP_PX = 9;
const MARKER_TOP_PX = 40;
const MARKER_WIDTH_PX = 30;
const MARKER_HEIGHT_PX = 30;
const MARKER_COLOR = '#fff';

for (const [name, worstCaseMs] of [['recordVideo', RECORD_VIDEO_WORST_CASE_MS], ['recordAudio', RECORD_AUDIO_WORST_CASE_MS]]) {
  if (worstCaseMs >= RECORDER_CALL_BUDGET_MS) {
    throw new Error(`recorder page ${name} worst case ${worstCaseMs} ms exceeds the ${RECORDER_CALL_BUDGET_MS} ms budget`);
  }
}

/**
 * Builds the ordered list of MediaSource types to try for a recorded MediaRecorder type.
 * Without a type it returns the WebM candidates. With one, it first returns the type in the
 * MediaSource form (container plus quoted codecs), then the fallbacks of its container: the
 * WebM candidates for WebM, the H.264 candidates for an MP4 without codecs or with an avc
 * codec, or the bare container when nothing else is known.
 *
 * The function is also serialized into the MSE page, so it must not reference anything but
 * its own parameters and built-ins.
 * @param {string} [recordedType] MediaRecorder type, for example "video/mp4;codecs=avc1.42E01E".
 * @param {{ webm: ReadonlyArray<string>, mp4Avc: ReadonlyArray<string> }} [lists=MSE_MIME_LISTS]
 * @returns {Array<string>} Distinct candidates in preference order.
 */
export function buildMseMimeCandidates(recordedType, lists = MSE_MIME_LISTS) {
  const raw = typeof recordedType === 'string' ? recordedType.trim() : '';
  if (!raw) {
    return [...lists.webm];
  }
  const container = raw.split(';')[0].trim().toLowerCase();
  const match = /codecs\s*=\s*"?([^";]+)"?/i.exec(raw);
  const codecs = match ? match[1].trim() : '';
  const candidates = [];
  if (codecs) {
    candidates.push(`${container}; codecs="${codecs}"`);
  }
  if (container === 'video/webm') {
    candidates.push(...lists.webm);
  } else if (container === 'video/mp4' && (!codecs || /^avc[13]/i.test(codecs))) {
    candidates.push(...lists.mp4Avc);
  } else if (!codecs) {
    candidates.push(container);
  }
  return candidates.filter((value, index) => candidates.indexOf(value) === index);
}

/**
 * Returns the first MSE item of a GET_MEDIA_FOR_TAB response.
 * @param {*} listing
 * @returns {object|undefined}
 */
export function findMseItem(listing) {
  return listing && Array.isArray(listing.items)
    ? listing.items.find((entry) => entry && entry.isMse === true)
    : undefined;
}

/** Item fields kept by summarizeMseItem (the listing also carries a poster data URL). */
const MSE_ITEM_SUMMARY_KEYS = Object.freeze(['url', 'mseId', 'frameId', 'type', 'ext', 'mimeType', 'videoMime', 'audioMime', 'sizeBytes', 'capped']);

/**
 * Returns the fields of a listed MSE item that matter in a failure message, without the
 * poster data URL and other bulky fields.
 * @param {*} item
 * @returns {object|null}
 */
export function summarizeMseItem(item) {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const summary = {};
  for (const key of MSE_ITEM_SUMMARY_KEYS) {
    if (item[key] !== undefined) {
      summary[key] = item[key];
    }
  }
  return summary;
}

/**
 * Builds the EXPORT_ANIMATED_MEDIA payload of a listed MSE item, as the extension page sends it.
 * @param {{ url: string, mseId: string, frameId?: number, type?: string, videoMime?: string, mimeType?: string }} item
 * @param {{ tabId: number, presetId: string, filename: string }} options
 * @returns {object}
 */
export function buildMseAnimatedPayload(item, { tabId, presetId, filename }) {
  return {
    url: item.url,
    isMse: true,
    mseId: item.mseId,
    frameId: item.frameId,
    mediaType: item.type,
    videoMime: item.videoMime,
    mimeType: item.mimeType,
    tabId,
    presetId,
    filename
  };
}

/**
 * Builds the HTML of the recorder page. Its script records a canvas animation and an
 * oscillator tone with MediaRecorder and uploads each recording to the fixture server.
 * window.recordVideo() records WebM, window.recordVideoMp4() records MP4 and resolves to
 * { unsupported: true } when MediaRecorder cannot produce MP4, window.recordAudio() records
 * the tone.
 * @returns {string}
 */
function buildRecorderPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${RECORDER_PAGE_TITLE}</title></head>
<body>
<canvas id="c" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}"></canvas>
<script>
const FPS = ${CANVAS_FPS};
const BLOCK = ${NOISE_BLOCK_PX};
const TONE_HZ = ${TONE_FREQUENCY_HZ};
const MARKER_STEP = ${MARKER_STEP_PX};
const MARKER_COLOR = '${MARKER_COLOR}';
const VIDEO_BPS = ${VIDEO_BITS_PER_SECOND};
const DURATION_MS = ${RECORD_DURATION_MS};
const TIMESLICE_MS = ${RECORD_TIMESLICE_MS};
const TIMEOUT_MS = ${RECORDER_TIMEOUT_MS};
const AUDIO_RESUME_TIMEOUT_MS = ${AUDIO_RESUME_TIMEOUT_MS};
const AUDIO_CLOSE_TIMEOUT_MS = ${AUDIO_CLOSE_TIMEOUT_MS};
const RECORDER_TYPES = ${JSON.stringify(RECORDER_TYPES)};
const withTimeout = (promise, ms, describe) => {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(describe())), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};
const pickType = (candidates) => candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
const upload = async (name, blob) => {
  const response = await fetch('${UPLOAD_PATH_PREFIX}' + name, { method: 'POST', headers: { 'Content-Type': blob.type.split(';')[0] }, body: blob });
  if (!response.ok) throw new Error('upload failed: ' + response.status);
};
const record = async (stream, mimeType, name, drive, bitsPerSecond) => {
  const options = {};
  if (mimeType) options.mimeType = mimeType;
  if (bitsPerSecond) options.videoBitsPerSecond = bitsPerSecond;
  const recorder = new MediaRecorder(stream, options);
  const chunks = [];
  recorder.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
  const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.start(TIMESLICE_MS);
  await drive();
  recorder.stop();
  await withTimeout(stopped, TIMEOUT_MS, () => 'recorder did not stop');
  const blob = new Blob(chunks, { type: recorder.mimeType });
  await upload(name, blob);
  return { size: blob.size, type: recorder.mimeType, visibility: document.visibilityState };
};
const recordCanvas = (type, name) => {
  const canvas = document.getElementById('c');
  const g = canvas.getContext('2d');
  const stream = canvas.captureStream(FPS);
  let frame = 0;
  const draw = () => {
    for (let y = 0; y < canvas.height; y += BLOCK) {
      for (let x = 0; x < canvas.width; x += BLOCK) {
        g.fillStyle = 'rgb(' + Math.floor(Math.random() * 256) + ',' + Math.floor(Math.random() * 256) + ',' + Math.floor(Math.random() * 256) + ')';
        g.fillRect(x, y, BLOCK, BLOCK);
      }
    }
    g.fillStyle = MARKER_COLOR;
    g.fillRect((frame * MARKER_STEP) % canvas.width, ${MARKER_TOP_PX}, ${MARKER_WIDTH_PX}, ${MARKER_HEIGHT_PX});
    frame += 1;
  };
  return record(stream, type, name, () => new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      draw();
      if (Date.now() - started >= DURATION_MS) { clearInterval(timer); resolve(); }
    }, 1000 / FPS);
  }), VIDEO_BPS);
};
window.recordVideo = async () => recordCanvas(pickType(RECORDER_TYPES.webm), '${RECORDED_VIDEO_NAME}');
window.recordVideoMp4 = async () => {
  const type = pickType(RECORDER_TYPES.mp4);
  if (!type) return { unsupported: true, candidates: RECORDER_TYPES.mp4 };
  return recordCanvas(type, '${RECORDED_VIDEO_MP4_NAME}');
};
window.recordAudio = async () => {
  const audio = new AudioContext();
  const audioState = () => '(state ' + audio.state + ', sampleRate ' + audio.sampleRate + ')';
  const closeAudio = () => withTimeout(audio.close(), AUDIO_CLOSE_TIMEOUT_MS, () => 'AudioContext did not close within ' + AUDIO_CLOSE_TIMEOUT_MS + ' ms ' + audioState());
  let result;
  try {
    await withTimeout(audio.resume(), AUDIO_RESUME_TIMEOUT_MS, () => 'AudioContext did not start within ' + AUDIO_RESUME_TIMEOUT_MS + ' ms ' + audioState());
    const osc = audio.createOscillator();
    osc.frequency.value = TONE_HZ;
    const dest = audio.createMediaStreamDestination();
    osc.connect(dest);
    osc.start();
    const type = pickType(RECORDER_TYPES.audio);
    try {
      result = await record(dest.stream, type, '${RECORDED_AUDIO_NAME}', () => new Promise((resolve) => setTimeout(resolve, DURATION_MS)));
    } finally {
      osc.stop();
    }
  } catch (error) {
    // The first failure is the one worth reporting: a close failure must not replace it.
    await closeAudio().catch(() => {});
    throw error;
  }
  await closeAudio();
  return result;
};
</script>
</body>
</html>`;
}

/**
 * Builds the HTML of the MSE page. window.startMse(url, mime) feeds fetched bytes to a
 * SourceBuffer so that the extension MSE hook captures them. Without a mime it uses the WebM
 * candidates and throws when none is supported; with one (a MediaRecorder type) it resolves
 * to { unsupported: true } when MediaSource accepts none of the derived candidates.
 * @returns {string}
 */
function buildMsePage() {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${MSE_PAGE_TITLE}</title></head>
<body>
<video id="v" muted width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}"></video>
<script>
const MSE_MIME_LISTS = ${JSON.stringify(MSE_MIME_LISTS)};
const buildMseMimeCandidates = ${buildMseMimeCandidates.toString()};
window.startMse = async (url, requestedMime) => {
  const candidates = buildMseMimeCandidates(requestedMime || '', MSE_MIME_LISTS);
  const mime = candidates.find((type) => MediaSource.isTypeSupported(type));
  if (!mime) {
    if (requestedMime) return { unsupported: true, requestedMime, candidates };
    throw new Error('no supported WebM MSE mime type');
  }
  const video = document.getElementById('v');
  const source = new MediaSource();
  video.src = URL.createObjectURL(source);
  await new Promise((resolve) => source.addEventListener('sourceopen', resolve, { once: true }));
  const buffer = source.addSourceBuffer(mime);
  const bytes = await (await fetch(url)).arrayBuffer();
  await new Promise((resolve, reject) => {
    buffer.addEventListener('updateend', resolve, { once: true });
    buffer.addEventListener('error', () => reject(new Error('SourceBuffer error')), { once: true });
    buffer.appendBuffer(bytes);
  });
  return { mime, bytes: bytes.byteLength };
};
</script>
</body>
</html>`;
}

/**
 * Builds the HTML of the frame host page: a same-origin iframe that loads the MSE page, so a
 * test can feed MSE streams from a child frame, reload it and remove it.
 * @returns {string}
 */
function buildMseFrameHostPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>${MSE_FRAME_HOST_PAGE_TITLE}</title></head>
<body>
<iframe id="${MSE_FRAME_HOST_IFRAME_ID}" src="${MSE_PAGE_PATH}${MSE_FRAME_QUERY}" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}"></iframe>
</body>
</html>`;
}

/**
 * Creates the route handler of the recorder page, the MSE page, the frame host page, the upload endpoint and the
 * endpoint serving recorded media at a stable URL with its uploaded Content-Type.
 * get(name) returns a stored file; put(name, type, bytes) stores a file generated by the test
 * runner itself (for example a synthetic clip) in the same map, so that it is served by the
 * same RECORDED_PATH_PREFIX route as an uploaded recording.
 * @returns {{
 *   handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean,
 *   get: (name: string) => ({ type: string, bytes: Buffer }|undefined),
 *   put: (name: string, type: string, bytes: Uint8Array) => void
 * }}
 */
export function createRecordedMediaRoutes() {
  const store = new Map();
  const recorderPage = buildRecorderPage();
  const msePage = buildMsePage();
  const mseFrameHostPage = buildMseFrameHostPage();

  function handle(req, res) {
    const pathname = new URL(String(req.url || '/'), ROUTE_BASE_URL).pathname;
    if (req.method === HTTP_METHOD_GET && pathname === RECORDER_PAGE_PATH) {
      res.writeHead(HTTP_OK, { 'Content-Type': MIME_HTML });
      res.end(recorderPage);
      return true;
    }
    if (req.method === HTTP_METHOD_GET && pathname === MSE_PAGE_PATH) {
      res.writeHead(HTTP_OK, { 'Content-Type': MIME_HTML });
      res.end(msePage);
      return true;
    }
    if (req.method === HTTP_METHOD_GET && pathname === MSE_FRAME_HOST_PAGE_PATH) {
      res.writeHead(HTTP_OK, { 'Content-Type': MIME_HTML });
      res.end(mseFrameHostPage);
      return true;
    }
    if (req.method === HTTP_METHOD_POST && pathname.startsWith(UPLOAD_PATH_PREFIX)) {
      const name = path.basename(pathname);
      const type = String(req.headers['content-type'] || MIME_FALLBACK);
      const parts = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total <= MAX_UPLOAD_BYTES) {
          parts.push(chunk);
        }
      });
      req.on('end', () => {
        if (total > MAX_UPLOAD_BYTES) {
          res.writeHead(HTTP_PAYLOAD_TOO_LARGE, { 'Content-Type': MIME_TEXT });
          res.end('too large');
          return;
        }
        store.set(name, { type, bytes: Buffer.concat(parts) });
        res.writeHead(HTTP_OK, { 'Content-Type': MIME_TEXT });
        res.end('ok');
      });
      return true;
    }
    if (req.method === HTTP_METHOD_GET && pathname.startsWith(RECORDED_PATH_PREFIX)) {
      const entry = store.get(path.basename(pathname));
      if (!entry) {
        res.writeHead(HTTP_NOT_FOUND, { 'Content-Type': MIME_TEXT });
        res.end('not found');
        return true;
      }
      res.writeHead(HTTP_OK, {
        'Content-Type': entry.type,
        'Content-Length': entry.bytes.length,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(entry.bytes);
      return true;
    }
    return false;
  }

  /**
   * Stores a file under a bare name (no directory part), replacing any previous one.
   * @param {string} name File name served at RECORDED_PATH_PREFIX + name.
   * @param {string} type Content-Type sent with the file.
   * @param {Uint8Array} bytes File content.
   */
  function put(name, type, bytes) {
    if (typeof name !== 'string' || !name || path.basename(name) !== name) {
      throw new Error(`recorded media name must be a bare file name, got ${JSON.stringify(name)}`);
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new Error(`recorded media bytes for ${name} must be a Uint8Array`);
    }
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    store.set(name, { type: String(type || MIME_FALLBACK), bytes: buffer });
  }

  return { handle, get: (name) => store.get(name), put };
}
