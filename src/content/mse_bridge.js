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

(() => {
  const BRIDGE_CONFIG = Object.freeze({
    WINDOW_SOURCE: 'media-harvest-mse',
    STORAGE_SETTINGS_KEY: 'user_settings',
    DEFAULT_BUFFER_CAP_BYTES: 150 * 1024 * 1024,
    DEFAULT_SLICE_BYTES: 2 * 1024 * 1024,
    BASE64_SLICE_BYTES: 0x8000,
    ARRAY_BUFFER_TAG: '[object ArrayBuffer]',
    MAX_KNOWN_STREAMS: 32,
    MAX_MSE_ID_LENGTH: 128,
    // Mirrors LIMITS.MAX_CAPTURED_URL_CHARS and LIMITS.MAX_CAPTURED_TITLE_CHARS (content scripts
    // cannot import modules). Keep in sync with src/config/constants.js.
    MAX_CAPTURED_URL_CHARS: 16384,
    MAX_CAPTURED_TITLE_CHARS: 512,
    MAX_PENDING_TO_HOOK: 32,
    MAX_CANDIDATE_PORTS: 4,
    REMOVAL_FLUSH_MS: 200,
    EXPORT_TIMEOUT_MS: 30000,
    // Slices the hook may post before the bridge acknowledged one (pull-based export).
    EXPORT_CREDIT_SLICES: 2,
    // A reported stream total may exceed the capture cap by at most this factor (two tracks).
    TOTAL_BYTES_CAP_FACTOR: 2,
    TRACKS: Object.freeze({ VIDEO: 'video', AUDIO: 'audio' }),
    OFFSCREEN_TARGET: 'offscreen',
    OFFSCREEN_ACTIONS: Object.freeze({ APPEND: 'append', ABORT: 'abort', FINALIZE: 'finalize' }),
    DEFAULT_AUDIO_FORMAT: 'm4a',
    ERRORS: Object.freeze({
      MSE_NOT_FOUND: 'MSE_NOT_FOUND',
      MSE_EXPORT_FAILED: 'MSE_EXPORT_FAILED',
      MSE_INVALID_TRACK: 'MSE_INVALID_TRACK',
      MSE_BUFFER_LIMIT: 'MSE_BUFFER_LIMIT',
      MSE_TIMEOUT: 'MSE_TIMEOUT',
      ANIMATED_SOURCE_UNAVAILABLE: 'ANIMATED_SOURCE_UNAVAILABLE'
    }),
    EVENTS: Object.freeze({
      HANDSHAKE_INIT: 'MSE_HANDSHAKE_INIT',
      HANDSHAKE_READY: 'MSE_HANDSHAKE_READY',
      HANDSHAKE_ACK: 'MSE_HANDSHAKE_ACK',
      CONFIG: 'MSE_CONFIG',
      STREAM_UPDATED: 'MSE_STREAM_UPDATED',
      STREAM_REMOVED: 'MSE_STREAM_REMOVED',
      EXPORT_REQUEST: 'MSE_EXPORT_REQUEST',
      EXPORT_CHUNK: 'MSE_EXPORT_CHUNK',
      EXPORT_DONE: 'MSE_EXPORT_DONE',
      EXPORT_ACK: 'MSE_EXPORT_ACK',
      EXPORT_CANCEL: 'MSE_EXPORT_CANCEL'
    }),
    RUNTIME_MESSAGES: Object.freeze({
      MSE_STREAM_UPDATED: 'MSE_STREAM_UPDATED',
      MSE_STREAMS_REMOVED: 'MSE_STREAMS_REMOVED',
      EXPORT_MSE_STREAM: 'EXPORT_MSE_STREAM',
      MSE_LIST_STREAMS: 'MSE_LIST_STREAMS',
      OFFSCREEN_BUILD_MSE_BLOB: 'OFFSCREEN_BUILD_MSE_BLOB'
    })
  });

  // Stream summary fields the background reads (recordMseMedia), grouped by expected type.
  const STREAM_STRING_FIELDS = Object.freeze([
    'mseId', 'url', 'mimeType', 'videoMime', 'audioMime', 'blobUrl', 'title', 'pageUrl'
  ]);
  const STREAM_NUMBER_FIELDS = Object.freeze(['totalBytes', 'duration']);
  const STREAM_BOOLEAN_FIELDS = Object.freeze(['capped']);

  if (typeof window === 'undefined' || window.__mediaHarvestMseBridgeInstalled) {
    return;
  }
  window.__mediaHarvestMseBridgeInstalled = true;

  let captureEnabled = true;
  let hookPort = null;
  let handshakeAcked = false;
  const candidatePorts = new Set();
  const pendingToHook = [];
  const knownStreams = new Map();
  const pendingExports = new Map();
  const pendingRemovals = new Set();
  let removalFlushTimer = null;

  function postToHook(kind, payload) {
    const message = {
      source: BRIDGE_CONFIG.WINDOW_SOURCE,
      kind,
      payload
    };
    if (hookPort && handshakeAcked) {
      try {
        hookPort.postMessage(message);
      } catch {
        // Ignore failures on closed ports
      }
      return;
    }
    if (pendingToHook.length >= BRIDGE_CONFIG.MAX_PENDING_TO_HOOK) {
      pendingToHook.shift();
    }
    pendingToHook.push(message);
  }

  function flushPendingToHook() {
    if (!hookPort || !handshakeAcked) {
      return;
    }
    while (pendingToHook.length > 0) {
      const msg = pendingToHook.shift();
      try {
        hookPort.postMessage(msg);
      } catch {
        break;
      }
    }
  }

  /**
   * Sends the accumulated stream removals to the background, in messages of bounded size.
   */
  function flushRemovals() {
    if (removalFlushTimer) {
      clearTimeout(removalFlushTimer);
      removalFlushTimer = null;
    }
    const mseIds = Array.from(pendingRemovals);
    pendingRemovals.clear();
    for (let i = 0; i < mseIds.length; i += BRIDGE_CONFIG.MAX_KNOWN_STREAMS) {
      sendRuntimeMessageSafe({
        type: BRIDGE_CONFIG.RUNTIME_MESSAGES.MSE_STREAMS_REMOVED,
        mseIds: mseIds.slice(i, i + BRIDGE_CONFIG.MAX_KNOWN_STREAMS)
      });
    }
  }

  /**
   * Queues the removal of a stream the hook evicted. Only an id this frame announced is accepted,
   * so a page cannot make the bridge report more removals than streams it forwarded.
   * @param {object} payload
   */
  function handleStreamRemoved(payload) {
    const mseId = payload.mseId;
    if (
      typeof mseId !== 'string' ||
      !mseId ||
      mseId.length > BRIDGE_CONFIG.MAX_MSE_ID_LENGTH ||
      !knownStreams.has(mseId)
    ) {
      return;
    }
    knownStreams.delete(mseId);
    pendingRemovals.add(mseId);
    if (!removalFlushTimer) {
      removalFlushTimer = setTimeout(flushRemovals, BRIDGE_CONFIG.REMOVAL_FLUSH_MS);
    }
  }

  function applySettings(rawSettings) {
    const nextEnabled = !(rawSettings && rawSettings.enableMseCapture === false);
    captureEnabled = nextEnabled;
    if (!captureEnabled) {
      // The hook drops its captures silently when disabled: report every known stream as removed.
      for (const mseId of knownStreams.keys()) {
        pendingRemovals.add(mseId);
      }
      knownStreams.clear();
      flushRemovals();
    }
    postToHook(BRIDGE_CONFIG.EVENTS.CONFIG, {
      enabled: captureEnabled,
      bufferCapBytes: BRIDGE_CONFIG.DEFAULT_BUFFER_CAP_BYTES
    });
  }

  /**
   * Wraps chrome.runtime.sendMessage so invalidated contexts never emit uncaught sync or promise errors.
   * @param {object} msg
   * @param {{ propagateError?: boolean }} [options]
   * @returns {Promise<any>}
   */
  function sendRuntimeMessageSafe(msg, { propagateError = false } = {}) {
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
      return propagateError ? Promise.reject(new Error(BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED)) : Promise.resolve(undefined);
    }
    try {
      const pending = chrome.runtime.sendMessage(msg);
      if (pending && typeof pending.then === 'function') {
        return propagateError ? pending : pending.catch(() => undefined);
      }
      return Promise.resolve(pending);
    } catch (err) {
      return propagateError ? Promise.reject(err) : Promise.resolve(undefined);
    }
  }

  /**
   * Realm-safe ArrayBuffer check. A buffer transferred from the MAIN world belongs to another
   * compartment in Firefox content scripts, where `instanceof ArrayBuffer` is false.
   * @param {unknown} value
   * @returns {boolean}
   */
  function isArrayBufferLike(value) {
    return Object.prototype.toString.call(value) === BRIDGE_CONFIG.ARRAY_BUFFER_TAG;
  }

  /**
   * Copies page-provided bytes into a freshly allocated content-script Uint8Array. Firefox wraps
   * page-compartment objects in Xray wrappers that deny reads such as `constructor` (used by
   * subarray species lookup), so only local values may be processed further.
   * @param {ArrayBuffer} source
   * @returns {Uint8Array}
   */
  function copyBytesToLocal(source) {
    const length = source.byteLength;
    const local = new Uint8Array(length);
    local.set(new Uint8Array(source, 0, length));
    return local;
  }

  /**
   * Builds a content-script-owned stream summary from a page-provided payload. Only the known
   * fields are read, each one type-checked; invalid values are dropped and unknown fields
   * (including BigInt or cyclic values that a JSON round trip would choke on) are never touched.
   * @param {object} payload
   * @returns {object}
   */
  function pickStreamFields(payload) {
    const local = {};
    for (const field of STREAM_STRING_FIELDS) {
      const value = payload[field];
      if (typeof value !== 'string') {
        continue;
      }
      if (field === 'title') {
        local[field] = value.slice(0, BRIDGE_CONFIG.MAX_CAPTURED_TITLE_CHARS);
      } else if (field === 'pageUrl') {
        // A truncated URL is useless: an over-long page URL becomes empty.
        local[field] = value.length > BRIDGE_CONFIG.MAX_CAPTURED_URL_CHARS ? '' : value;
      } else if (field === 'url' && value.length > BRIDGE_CONFIG.MAX_CAPTURED_URL_CHARS) {
        // Dropped: the background falls back to the synthetic stream URL.
        continue;
      } else {
        local[field] = value;
      }
    }
    for (const field of STREAM_NUMBER_FIELDS) {
      const value = payload[field];
      if (typeof value === 'number' && Number.isFinite(value)) {
        local[field] = value;
      }
    }
    for (const field of STREAM_BOOLEAN_FIELDS) {
      const value = payload[field];
      if (typeof value === 'boolean') {
        local[field] = value;
      }
    }
    return local;
  }

  function bytesToBase64(bytes) {
    const chunkSize = BRIDGE_CONFIG.BASE64_SLICE_BYTES;
    const parts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, i + chunkSize);
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(''));
  }

  function cleanupPendingExport(requestId) {
    const pending = pendingExports.get(requestId);
    if (pending) {
      pending.settled = true;
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
    }
    pendingExports.delete(requestId);
  }

  /**
   * Fails a running export at once: tells the hook to stop sending, releases the offscreen buffer
   * once the already queued appends settled, and answers the caller with the error.
   * @param {string} requestId
   * @param {object} pending
   * @param {Error} error
   */
  function failExport(requestId, pending, error) {
    if (pending.settled || pending.queueError) {
      return;
    }
    pending.queueError = error;
    postToHook(BRIDGE_CONFIG.EVENTS.EXPORT_CANCEL, { requestId });
    pending.queue
      .then(() => reportExportFailure(requestId, pending))
      .finally(() => {
        cleanupPendingExport(requestId);
      });
  }

  /**
   * Answers a failed export exactly once: releases the offscreen buffer and resolves the caller with
   * the recorded error. Both the failure path and the DONE path call it, whichever comes first wins.
   * @param {string} requestId
   * @param {object} pending
   * @returns {Promise<void>}
   */
  async function reportExportFailure(requestId, pending) {
    if (pending.settled || pending.failureReported) {
      return;
    }
    pending.failureReported = true;
    await sendRuntimeMessageSafe({
      target: BRIDGE_CONFIG.OFFSCREEN_TARGET,
      type: BRIDGE_CONFIG.RUNTIME_MESSAGES.OFFSCREEN_BUILD_MSE_BLOB,
      action: BRIDGE_CONFIG.OFFSCREEN_ACTIONS.ABORT,
      requestId
    });
    const message = pending.queueError && pending.queueError.message;
    pending.resolve({ ok: false, error: message || BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED });
  }

  /**
   * Grants the hook one more slice. Sent for every slice, including the ones this bridge drops,
   * so the pull-based export never stalls.
   * @param {string} requestId
   * @param {object} pending
   */
  function acknowledgeSlice(requestId, pending) {
    if (!pending.settled && !pending.queueError) {
      postToHook(BRIDGE_CONFIG.EVENTS.EXPORT_ACK, { requestId });
    }
  }

  function isValidStreamUpdatePayload(payload) {
    if (!payload || typeof payload !== 'object') {
      return false;
    }
    if (
      typeof payload.mseId !== 'string' ||
      !payload.mseId ||
      payload.mseId.length > BRIDGE_CONFIG.MAX_MSE_ID_LENGTH
    ) {
      return false;
    }
    if (!Number.isFinite(payload.totalBytes) || payload.totalBytes <= 0 || payload.totalBytes > BRIDGE_CONFIG.DEFAULT_BUFFER_CAP_BYTES * BRIDGE_CONFIG.TOTAL_BYTES_CAP_FACTOR) {
      return false;
    }
    return true;
  }

  function rememberStreamLru(mseId, streamPayload) {
    if (knownStreams.has(mseId)) {
      knownStreams.delete(mseId);
    }
    knownStreams.set(mseId, streamPayload);
    while (knownStreams.size > BRIDGE_CONFIG.MAX_KNOWN_STREAMS) {
      const oldestKey = knownStreams.keys().next().value;
      knownStreams.delete(oldestKey);
    }
  }

  function handleHookMessage(data, sourcePort) {
    if (!data || data.source !== BRIDGE_CONFIG.WINDOW_SOURCE || !data.payload) {
      return;
    }
    const { kind, payload } = data;

    if (kind === BRIDGE_CONFIG.EVENTS.HANDSHAKE_ACK) {
      if (!handshakeAcked) {
        handshakeAcked = true;
        hookPort = sourcePort || hookPort;
        for (const port of candidatePorts) {
          if (port !== hookPort && typeof port.close === 'function') {
            try {
              port.close();
            } catch {
              // Ignore port close error
            }
          }
        }
        candidatePorts.clear();
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('message', onWindowHandshakeReady, true);
        }
        flushPendingToHook();
      }
      return;
    }

    if (kind === BRIDGE_CONFIG.EVENTS.STREAM_UPDATED) {
      if (!captureEnabled || !isValidStreamUpdatePayload(payload)) {
        return;
      }
      const localStream = pickStreamFields(payload);
      if (!isValidStreamUpdatePayload(localStream)) {
        return;
      }
      rememberStreamLru(localStream.mseId, localStream);
      sendRuntimeMessageSafe({
        type: BRIDGE_CONFIG.RUNTIME_MESSAGES.MSE_STREAM_UPDATED,
        stream: localStream
      });
      return;
    }

    if (kind === BRIDGE_CONFIG.EVENTS.STREAM_REMOVED) {
      handleStreamRemoved(payload);
      return;
    }

    if (kind === BRIDGE_CONFIG.EVENTS.EXPORT_CHUNK) {
      const chunkRequestId = String(payload.requestId);
      const chunkTrack = String(payload.track);
      const pending = pendingExports.get(chunkRequestId);
      if (!pending || pending.settled || pending.queueError) {
        return;
      }
      if (!isArrayBufferLike(payload.buffer)) {
        // Ignored, but still acknowledged: the totals check fails the export if bytes went missing.
        acknowledgeSlice(chunkRequestId, pending);
        return;
      }
      if (chunkTrack !== BRIDGE_CONFIG.TRACKS.VIDEO && chunkTrack !== BRIDGE_CONFIG.TRACKS.AUDIO) {
        failExport(chunkRequestId, pending, new Error(BRIDGE_CONFIG.ERRORS.MSE_INVALID_TRACK));
        return;
      }
      if (pending.videoOnly && chunkTrack === BRIDGE_CONFIG.TRACKS.AUDIO) {
        // Video-only exports never forward audio: not counted against the cap, not sent.
        acknowledgeSlice(chunkRequestId, pending);
        return;
      }
      // byteLength is readable through Xray wrappers: reject before allocating a local copy.
      const declaredBytes = payload.buffer.byteLength;
      if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0) {
        failExport(chunkRequestId, pending, new Error(BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED));
        return;
      }
      if (pending.receivedBytes + declaredBytes > BRIDGE_CONFIG.DEFAULT_BUFFER_CAP_BYTES) {
        failExport(chunkRequestId, pending, new Error(BRIDGE_CONFIG.ERRORS.MSE_BUFFER_LIMIT));
        return;
      }
      let chunkBytes;
      try {
        chunkBytes = copyBytesToLocal(payload.buffer);
      } catch {
        // A page object faking the ArrayBuffer tag makes the typed-array copy throw
        failExport(chunkRequestId, pending, new Error(BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED));
        return;
      }
      if (pending.receivedBytes + chunkBytes.length > BRIDGE_CONFIG.DEFAULT_BUFFER_CAP_BYTES) {
        failExport(chunkRequestId, pending, new Error(BRIDGE_CONFIG.ERRORS.MSE_BUFFER_LIMIT));
        return;
      }
      pending.receivedBytes += chunkBytes.length;
      pending.receivedByTrack[chunkTrack] += chunkBytes.length;
      pending.queue = pending.queue
        .then(() => {
          if (pending.settled || pending.queueError) {
            return undefined;
          }
          return sendRuntimeMessageSafe({
            target: BRIDGE_CONFIG.OFFSCREEN_TARGET,
            type: BRIDGE_CONFIG.RUNTIME_MESSAGES.OFFSCREEN_BUILD_MSE_BLOB,
            action: BRIDGE_CONFIG.OFFSCREEN_ACTIONS.APPEND,
            requestId: chunkRequestId,
            track: chunkTrack,
            chunkBase64: bytesToBase64(chunkBytes)
          }, { propagateError: true });
        })
        .then(
          () => acknowledgeSlice(chunkRequestId, pending),
          (err) => failExport(chunkRequestId, pending, err || new Error(BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED))
        );
      return;
    }

    if (kind === BRIDGE_CONFIG.EVENTS.EXPORT_DONE) {
      const doneRequestId = String(payload.requestId);
      const doneOk = Boolean(payload.ok);
      const doneError = typeof payload.error === 'string' ? payload.error : '';
      const doneVideoMime = typeof payload.videoMime === 'string' ? payload.videoMime : '';
      const doneAudioMime = typeof payload.audioMime === 'string' ? payload.audioMime : '';
      const doneVideoBytes = typeof payload.videoBytes === 'number' && Number.isFinite(payload.videoBytes)
        ? payload.videoBytes
        : 0;
      const doneAudioBytes = typeof payload.audioBytes === 'number' && Number.isFinite(payload.audioBytes)
        ? payload.audioBytes
        : 0;
      const pending = pendingExports.get(doneRequestId);
      if (!pending || pending.settled) {
        return;
      }
      pending.queue
        .then(async () => {
          if (pending.settled) {
            return;
          }
          // A failed export is answered here directly; failExport already cancelled the hook cursor.
          if (pending.queueError) {
            await reportExportFailure(doneRequestId, pending);
            return;
          }
          if (!doneOk) {
            await sendRuntimeMessageSafe({
              target: BRIDGE_CONFIG.OFFSCREEN_TARGET,
              type: BRIDGE_CONFIG.RUNTIME_MESSAGES.OFFSCREEN_BUILD_MSE_BLOB,
              action: BRIDGE_CONFIG.OFFSCREEN_ACTIONS.ABORT,
              requestId: doneRequestId
            });
            pending.resolve({ ok: false, error: doneError || BRIDGE_CONFIG.ERRORS.MSE_NOT_FOUND });
            return;
          }
          // The hook swallows port failures: a slice that never arrived must fail the export, not truncate it.
          const received = pending.receivedByTrack;
          const videoMatches = received[BRIDGE_CONFIG.TRACKS.VIDEO] === doneVideoBytes;
          const audioMatches = pending.videoOnly || received[BRIDGE_CONFIG.TRACKS.AUDIO] === doneAudioBytes;
          if (!videoMatches || !audioMatches) {
            await sendRuntimeMessageSafe({
              target: BRIDGE_CONFIG.OFFSCREEN_TARGET,
              type: BRIDGE_CONFIG.RUNTIME_MESSAGES.OFFSCREEN_BUILD_MSE_BLOB,
              action: BRIDGE_CONFIG.OFFSCREEN_ACTIONS.ABORT,
              requestId: doneRequestId
            });
            pending.resolve({ ok: false, error: BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED });
            return;
          }
          if (pending.videoOnly && !(doneVideoBytes > 0)) {
            // A video-only export of a stream without a picture track has nothing to animate.
            await sendRuntimeMessageSafe({
              target: BRIDGE_CONFIG.OFFSCREEN_TARGET,
              type: BRIDGE_CONFIG.RUNTIME_MESSAGES.OFFSCREEN_BUILD_MSE_BLOB,
              action: BRIDGE_CONFIG.OFFSCREEN_ACTIONS.ABORT,
              requestId: doneRequestId
            });
            pending.resolve({ ok: false, error: BRIDGE_CONFIG.ERRORS.ANIMATED_SOURCE_UNAVAILABLE });
            return;
          }
          const result = await sendRuntimeMessageSafe({
            target: BRIDGE_CONFIG.OFFSCREEN_TARGET,
            type: BRIDGE_CONFIG.RUNTIME_MESSAGES.OFFSCREEN_BUILD_MSE_BLOB,
            action: BRIDGE_CONFIG.OFFSCREEN_ACTIONS.FINALIZE,
            requestId: doneRequestId,
            audioOnly: Boolean(pending.audioOnly),
            videoOnly: Boolean(pending.videoOnly),
            audioFormat: pending.audioFormat || BRIDGE_CONFIG.DEFAULT_AUDIO_FORMAT,
            videoMime: doneVideoMime,
            audioMime: doneAudioMime
          }, { propagateError: true });
          pending.resolve(result || { ok: false, error: BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED });
        })
        .catch((err) => {
          pending.resolve({ ok: false, error: (err && err.message) || BRIDGE_CONFIG.ERRORS.MSE_EXPORT_FAILED });
        })
        .finally(() => {
          cleanupPendingExport(doneRequestId);
        });
    }
  }

  function getSafePageOrigin() {
    const origin = typeof window !== 'undefined' && window.location && typeof window.location.origin === 'string'
      ? window.location.origin
      : '';
    return origin && origin !== 'null' ? origin : null;
  }

  function isSameWindowOrigin(event) {
    const pageOrigin = getSafePageOrigin();
    if (pageOrigin) {
      return event.origin === pageOrigin;
    }
    return event.origin === 'null' || event.origin === '';
  }

  function initiateHandshake() {
    if (handshakeAcked || typeof MessageChannel !== 'function') {
      return;
    }
    while (candidatePorts.size >= BRIDGE_CONFIG.MAX_CANDIDATE_PORTS) {
      const oldest = candidatePorts.values().next().value;
      candidatePorts.delete(oldest);
      try {
        oldest.onmessage = null;
        if (typeof oldest.close === 'function') {
          oldest.close();
        }
      } catch {
        // Ignore close errors
      }
    }
    const channel = new MessageChannel();
    const port1 = channel.port1;
    candidatePorts.add(port1);
    port1.onmessage = (portEvent) => {
      handleHookMessage(portEvent && portEvent.data, port1);
    };
    if (typeof port1.start === 'function') {
      port1.start();
    }
    try {
      window.postMessage({
        source: BRIDGE_CONFIG.WINDOW_SOURCE,
        kind: BRIDGE_CONFIG.EVENTS.HANDSHAKE_INIT,
        payload: {}
      }, getSafePageOrigin() || '*', [channel.port2]);
    } catch {
      candidatePorts.delete(port1);
      try {
        port1.onmessage = null;
        if (typeof port1.close === 'function') {
          port1.close();
        }
      } catch {
        // Ignore postMessage/close failures on restricted contexts
      }
    }
  }

  function onWindowHandshakeReady(event) {
    if (handshakeAcked || !event || event.source !== window || !isSameWindowOrigin(event) || !event.data) {
      return;
    }
    if (
      event.data.source === BRIDGE_CONFIG.WINDOW_SOURCE &&
      event.data.kind === BRIDGE_CONFIG.EVENTS.HANDSHAKE_READY
    ) {
      initiateHandshake();
    }
  }

  window.addEventListener('message', onWindowHandshakeReady, true);
  initiateHandshake();

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
    try {
      chrome.storage.sync.get(BRIDGE_CONFIG.STORAGE_SETTINGS_KEY, (data) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          return;
        }
        applySettings(data && data[BRIDGE_CONFIG.STORAGE_SETTINGS_KEY]);
      });
    } catch {
      // Ignore storage failures when extension context is invalidated
    }
    if (chrome.storage.onChanged) {
      try {
        chrome.storage.onChanged.addListener((changes, areaName) => {
          if (areaName === 'sync' && changes[BRIDGE_CONFIG.STORAGE_SETTINGS_KEY]) {
            applySettings(changes[BRIDGE_CONFIG.STORAGE_SETTINGS_KEY].newValue);
          }
        });
      } catch {
        // Ignore listener errors after context invalidation
      }
    }
  }

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message && message.type === BRIDGE_CONFIG.RUNTIME_MESSAGES.MSE_LIST_STREAMS) {
        // Answers even when capture is off (the list is then empty): what an export can still serve.
        sendResponse({ ok: true, mseIds: Array.from(knownStreams.keys()) });
        return false;
      }
      if (!message || message.type !== BRIDGE_CONFIG.RUNTIME_MESSAGES.EXPORT_MSE_STREAM) {
        return false;
      }
      if (!knownStreams.has(message.mseId)) {
        return false;
      }
      const requestId = message.requestId || `mse_exp_${Date.now()}`;
      const videoOnly = Boolean(message.videoOnly);
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          cleanupPendingExport(requestId);
          postToHook(BRIDGE_CONFIG.EVENTS.EXPORT_CANCEL, { requestId });
          // Release whatever the offscreen document already buffered for this export.
          sendRuntimeMessageSafe({
            target: BRIDGE_CONFIG.OFFSCREEN_TARGET,
            type: BRIDGE_CONFIG.RUNTIME_MESSAGES.OFFSCREEN_BUILD_MSE_BLOB,
            action: BRIDGE_CONFIG.OFFSCREEN_ACTIONS.ABORT,
            requestId
          });
          resolve({ ok: false, error: BRIDGE_CONFIG.ERRORS.MSE_TIMEOUT });
        }, BRIDGE_CONFIG.EXPORT_TIMEOUT_MS);
        pendingExports.set(requestId, {
          resolve,
          timer,
          settled: false,
          queueError: null,
          receivedBytes: 0,
          receivedByTrack: { [BRIDGE_CONFIG.TRACKS.VIDEO]: 0, [BRIDGE_CONFIG.TRACKS.AUDIO]: 0 },
          audioOnly: Boolean(message.audioOnly),
          videoOnly,
          audioFormat: typeof message.audioFormat === 'string' ? message.audioFormat : BRIDGE_CONFIG.DEFAULT_AUDIO_FORMAT,
          queue: Promise.resolve()
        });
        postToHook(BRIDGE_CONFIG.EVENTS.EXPORT_REQUEST, {
          requestId,
          mseId: message.mseId,
          sliceBytes: BRIDGE_CONFIG.DEFAULT_SLICE_BYTES,
          creditSlices: BRIDGE_CONFIG.EXPORT_CREDIT_SLICES,
          videoOnly
        });
      }).then((result) => {
        try {
          sendResponse(result);
        } catch {
          // Ignore sendResponse errors if channel closed or context invalidated
        }
      });
      return true;
    });
  }
})();
