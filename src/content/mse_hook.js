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
  const MSE_HOOK_CONFIG = Object.freeze({
    WINDOW_SOURCE: 'media-harvest-mse',
    URL_PREFIX: 'mse://',
    MIN_BUFFER_CAP_BYTES: 1 * 1024 * 1024,
    DEFAULT_BUFFER_CAP_BYTES: 150 * 1024 * 1024,
    MAX_BUFFER_CAP_BYTES: 256 * 1024 * 1024,
    GLOBAL_BUFFER_CAP_BYTES: 300 * 1024 * 1024,
    MAX_ACTIVE_STREAMS: 16,
    MAX_PENDING_OUTBOUND: 16,
    DEFAULT_SLICE_BYTES: 2 * 1024 * 1024,
    NOTIFY_THROTTLE_MS: 600,
    MIN_NOTIFY_BYTES: 32 * 1024,
    MIN_NOTIFY_DELAY_MS: 50,
    MIN_PROBE_BYTES: 8,
    // Container signatures: ISO BMFF boxes carry their type at BOX_TYPE_OFFSET, EBML elements start at byte 0.
    SIGNATURES: Object.freeze({
      BOX_TYPE_OFFSET: 4,
      FTYP: Object.freeze([0x66, 0x74, 0x79, 0x70]),
      MOOF: Object.freeze([0x6d, 0x6f, 0x6f, 0x66]),
      EBML_HEADER: Object.freeze([0x1a, 0x45, 0xdf, 0xa3]),
      WEBM_CLUSTER: Object.freeze([0x1f, 0x43, 0xb6, 0x75])
    }),
    TRACKS: Object.freeze({ VIDEO: 'video', AUDIO: 'audio' }),
    MIME: Object.freeze({ DEFAULT: 'video/mp4', AUDIO_PREFIX: 'audio/' }),
    READY_STATE: Object.freeze({ CLOSED: 'closed' }),
    ERRORS: Object.freeze({
      MSE_NOT_FOUND: 'MSE_NOT_FOUND',
      MSE_EXPORT_FAILED: 'MSE_EXPORT_FAILED'
    }),
    ID: Object.freeze({ RADIX: 36, RANDOM_START: 2, RANDOM_END: 8 }),
    EVENTS: Object.freeze({
      HANDSHAKE_INIT: 'MSE_HANDSHAKE_INIT',
      HANDSHAKE_READY: 'MSE_HANDSHAKE_READY',
      HANDSHAKE_ACK: 'MSE_HANDSHAKE_ACK',
      CONFIG: 'MSE_CONFIG',
      STREAM_UPDATED: 'MSE_STREAM_UPDATED',
      EXPORT_REQUEST: 'MSE_EXPORT_REQUEST',
      EXPORT_CHUNK: 'MSE_EXPORT_CHUNK',
      EXPORT_DONE: 'MSE_EXPORT_DONE'
    })
  });

  if (typeof window === 'undefined' || window.__mediaHarvestMseHookInstalled) {
    return;
  }

  const NativeMediaSource = typeof window.MediaSource === 'function' ? window.MediaSource : null;
  const NativeSourceBuffer = typeof window.SourceBuffer === 'function' ? window.SourceBuffer : null;
  if (!NativeMediaSource || !NativeSourceBuffer) {
    return;
  }

  window.__mediaHarvestMseHookInstalled = true;

  // Capture native messaging primitives at document_start before page scripts can wrap them
  const nativeAddEventListener = typeof window.addEventListener === 'function'
    ? window.addEventListener.bind(window)
    : null;
  const nativeRemoveEventListener = typeof window.removeEventListener === 'function'
    ? window.removeEventListener.bind(window)
    : null;
  const nativeWindowPostMessage = typeof window.postMessage === 'function'
    ? window.postMessage.bind(window)
    : null;
  const nativeStopImmediatePropagation = typeof Event !== 'undefined' && Event.prototype
    && typeof Event.prototype.stopImmediatePropagation === 'function'
    ? Event.prototype.stopImmediatePropagation
    : null;
  const nativePortPostMessage = typeof MessagePort !== 'undefined' && MessagePort.prototype
    && typeof MessagePort.prototype.postMessage === 'function'
    ? MessagePort.prototype.postMessage
    : null;

  let captureEnabled = true;
  let bufferCapBytes = MSE_HOOK_CONFIG.DEFAULT_BUFFER_CAP_BYTES;
  let streamCounter = 0;
  let globalCapturedBytes = 0;
  let bridgePort = null;
  const pendingOutbound = [];

  const mediaSourceMap = new WeakMap();
  const sourceBufferMeta = new WeakMap();
  const streamsById = new Map();

  function releaseStreamEntry(entry) {
    if (!entry) {
      return;
    }
    if (entry.notifyTimer) {
      clearTimeout(entry.notifyTimer);
      entry.notifyTimer = null;
    }
    globalCapturedBytes = Math.max(0, globalCapturedBytes - entry.totalBytes);
    entry.videoChunks.length = 0;
    entry.audioChunks.length = 0;
    entry.videoBytes = 0;
    entry.audioBytes = 0;
    entry.totalBytes = 0;
    streamsById.delete(entry.mseId);
  }

  function evictOldestStream(excludeMseId = '') {
    let candidate = null;
    for (const entry of streamsById.values()) {
      if (entry.mseId === excludeMseId) {
        continue;
      }
      const isStale = Boolean(entry.revokedAt) || (entry.mediaSource && entry.mediaSource.readyState === MSE_HOOK_CONFIG.READY_STATE.CLOSED);
      if (!candidate) {
        candidate = { entry, isStale };
        continue;
      }
      if (isStale && !candidate.isStale) {
        candidate = { entry, isStale };
      } else if (isStale === candidate.isStale && entry.lastActivityAt < candidate.entry.lastActivityAt) {
        candidate = { entry, isStale };
      }
    }
    if (!candidate) {
      return false;
    }
    releaseStreamEntry(candidate.entry);
    return true;
  }

  function enforceGlobalStreamCaps(incomingBytes, currentMseId) {
    while (streamsById.size > MSE_HOOK_CONFIG.MAX_ACTIVE_STREAMS) {
      if (!evictOldestStream(currentMseId)) {
        break;
      }
    }
    while (globalCapturedBytes + incomingBytes > MSE_HOOK_CONFIG.GLOBAL_BUFFER_CAP_BYTES && streamsById.size > 1) {
      if (!evictOldestStream(currentMseId)) {
        break;
      }
    }
  }

  function getOrCreateStreamEntry(mediaSource) {
    let entry = mediaSourceMap.get(mediaSource);
    if (entry && streamsById.has(entry.mseId)) {
      entry.lastActivityAt = Date.now();
      return entry;
    }
    streamCounter += 1;
    const randomPart = Math.random().toString(MSE_HOOK_CONFIG.ID.RADIX).slice(MSE_HOOK_CONFIG.ID.RANDOM_START, MSE_HOOK_CONFIG.ID.RANDOM_END);
    const mseId = `mse_${Date.now()}_${streamCounter}_${randomPart}`;
    entry = {
      mseId,
      mediaSource,
      blobUrl: '',
      videoMime: '',
      audioMime: '',
      videoChunks: [],
      audioChunks: [],
      videoBytes: 0,
      audioBytes: 0,
      totalBytes: 0,
      hasVideoFragment: false,
      hasAudioFragment: false,
      lastNotifiedBytes: 0,
      lastNotifiedAt: 0,
      lastActivityAt: Date.now(),
      revokedAt: 0,
      notifyTimer: null,
      capped: false
    };
    mediaSourceMap.set(mediaSource, entry);
    streamsById.set(mseId, entry);
    enforceGlobalStreamCaps(0, mseId);
    return entry;
  }

  function sendViaPort(port, message, transferList) {
    try {
      if (nativePortPostMessage && typeof port.postMessage === 'function') {
        if (transferList && transferList.length > 0) {
          nativePortPostMessage.call(port, message, transferList);
        } else {
          nativePortPostMessage.call(port, message);
        }
      } else if (typeof port.postMessage === 'function') {
        if (transferList && transferList.length > 0) {
          port.postMessage(message, transferList);
        } else {
          port.postMessage(message);
        }
      }
    } catch {
      // Ignore postMessage failures on detached ports
    }
  }

  function postHookMessage(kind, payload, transferList = null) {
    const message = {
      source: MSE_HOOK_CONFIG.WINDOW_SOURCE,
      kind,
      payload
    };
    if (bridgePort) {
      sendViaPort(bridgePort, message, transferList);
      return;
    }
    if (pendingOutbound.length >= MSE_HOOK_CONFIG.MAX_PENDING_OUTBOUND) {
      pendingOutbound.shift();
    }
    pendingOutbound.push({ message, transferList });
  }

  function emitStreamSummary(entry, force = false) {
    if (!captureEnabled) {
      return;
    }
    if (!force && entry.totalBytes < MSE_HOOK_CONFIG.MIN_NOTIFY_BYTES) {
      return;
    }
    if (entry.totalBytes <= 0) {
      return;
    }
    entry.lastNotifiedBytes = entry.totalBytes;
    entry.lastNotifiedAt = Date.now();
    const rawDuration = entry.mediaSource && Number.isFinite(entry.mediaSource.duration)
      ? Math.round(entry.mediaSource.duration)
      : 0;
    const primaryMime = entry.videoMime || entry.audioMime || MSE_HOOK_CONFIG.MIME.DEFAULT;
    postHookMessage(MSE_HOOK_CONFIG.EVENTS.STREAM_UPDATED, {
      mseId: entry.mseId,
      url: `${MSE_HOOK_CONFIG.URL_PREFIX}${entry.mseId}`,
      mimeType: primaryMime,
      videoMime: entry.videoMime,
      audioMime: entry.audioMime,
      totalBytes: entry.totalBytes,
      duration: rawDuration > 0 ? rawDuration : 0,
      capped: entry.capped,
      blobUrl: entry.blobUrl,
      title: typeof document !== 'undefined' ? (document.title || '') : '',
      pageUrl: window.location ? (window.location.href || '') : ''
    });
  }

  function scheduleStreamNotify(entry) {
    const now = Date.now();
    if (now - entry.lastNotifiedAt >= MSE_HOOK_CONFIG.NOTIFY_THROTTLE_MS) {
      if (entry.notifyTimer) {
        clearTimeout(entry.notifyTimer);
        entry.notifyTimer = null;
      }
      emitStreamSummary(entry);
      return;
    }
    if (!entry.notifyTimer) {
      const delay = Math.max(MSE_HOOK_CONFIG.MIN_NOTIFY_DELAY_MS, MSE_HOOK_CONFIG.NOTIFY_THROTTLE_MS - (now - entry.lastNotifiedAt));
      entry.notifyTimer = setTimeout(() => {
        entry.notifyTimer = null;
        emitStreamSummary(entry);
      }, delay);
    }
  }

  function copyBufferSlice(data) {
    if (!data) {
      return null;
    }
    if (data instanceof ArrayBuffer) {
      return new Uint8Array(data.slice(0));
    }
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    }
    return null;
  }

  const origAddSourceBuffer = NativeMediaSource.prototype.addSourceBuffer;
  NativeMediaSource.prototype.addSourceBuffer = function wrappedAddSourceBuffer(mimeType) {
    const sb = origAddSourceBuffer.apply(this, arguments);
    if (captureEnabled && sb) {
      const entry = getOrCreateStreamEntry(this);
      const normalizedMime = typeof mimeType === 'string' ? mimeType.trim() : '';
      const isAudio = normalizedMime.toLowerCase().startsWith(MSE_HOOK_CONFIG.MIME.AUDIO_PREFIX);
      if (isAudio) {
        if (!entry.audioMime) {
          entry.audioMime = normalizedMime;
        }
      } else if (!entry.videoMime) {
        entry.videoMime = normalizedMime;
      }
      sourceBufferMeta.set(sb, {
        entry,
        trackKind: isAudio ? MSE_HOOK_CONFIG.TRACKS.AUDIO : MSE_HOOK_CONFIG.TRACKS.VIDEO,
        mimeType: normalizedMime
      });
    }
    return sb;
  };

  /**
   * Checks whether the bytes at the given offset equal a signature.
   * @param {Uint8Array} bytes
   * @param {number} offset
   * @param {ReadonlyArray<number>} signature
   * @returns {boolean}
   */
  function matchesSignature(bytes, offset, signature) {
    for (let i = 0; i < signature.length; i += 1) {
      if (bytes[offset + i] !== signature[i]) {
        return false;
      }
    }
    return true;
  }

  /**
   * Detects an initialization segment (ISO BMFF ftyp box or WebM / Matroska EBML header).
   * @param {Uint8Array} bytes
   * @returns {boolean}
   */
  function looksLikeInitHeader(bytes) {
    if (!bytes || bytes.byteLength < MSE_HOOK_CONFIG.MIN_PROBE_BYTES) {
      return false;
    }
    const { SIGNATURES } = MSE_HOOK_CONFIG;
    return matchesSignature(bytes, SIGNATURES.BOX_TYPE_OFFSET, SIGNATURES.FTYP)
      || matchesSignature(bytes, 0, SIGNATURES.EBML_HEADER);
  }

  /**
   * Detects a media fragment (ISO BMFF moof box or WebM Cluster element).
   * @param {Uint8Array} bytes
   * @returns {boolean}
   */
  function looksLikeMediaFragment(bytes) {
    if (!bytes || bytes.byteLength < MSE_HOOK_CONFIG.MIN_PROBE_BYTES) {
      return false;
    }
    const { SIGNATURES } = MSE_HOOK_CONFIG;
    return matchesSignature(bytes, SIGNATURES.BOX_TYPE_OFFSET, SIGNATURES.MOOF)
      || matchesSignature(bytes, 0, SIGNATURES.WEBM_CLUSTER);
  }

  function resetTrackBuffer(entry, trackKind) {
    if (trackKind === MSE_HOOK_CONFIG.TRACKS.AUDIO) {
      globalCapturedBytes = Math.max(0, globalCapturedBytes - entry.audioBytes);
      entry.totalBytes = Math.max(0, entry.totalBytes - entry.audioBytes);
      entry.audioChunks.length = 0;
      entry.audioBytes = 0;
      entry.hasAudioFragment = false;
    } else {
      globalCapturedBytes = Math.max(0, globalCapturedBytes - entry.videoBytes);
      entry.totalBytes = Math.max(0, entry.totalBytes - entry.videoBytes);
      entry.videoChunks.length = 0;
      entry.videoBytes = 0;
      entry.hasVideoFragment = false;
    }
    entry.capped = false;
    entry.lastNotifiedBytes = 0;
  }

  /**
   * Commits a copy of bytes the native append accepted into the stream entry.
   * @param {object} meta SourceBuffer metadata.
   * @param {Uint8Array} copy
   */
  function storeAppendedChunk(meta, copy) {
    const entry = meta.entry;
    if (!streamsById.has(entry.mseId)) {
      return;
    }
    entry.lastActivityAt = Date.now();
    const isAudio = meta.trackKind === MSE_HOOK_CONFIG.TRACKS.AUDIO;
    const hadFragment = isAudio ? entry.hasAudioFragment : entry.hasVideoFragment;
    if (hadFragment && looksLikeInitHeader(copy)) {
      resetTrackBuffer(entry, meta.trackKind);
    }
    if (entry.capped) {
      return;
    }
    if (entry.totalBytes + copy.byteLength > bufferCapBytes) {
      entry.capped = true;
      emitStreamSummary(entry, true);
      return;
    }
    // Other captures are evicted only for a chunk this capture actually stores.
    enforceGlobalStreamCaps(copy.byteLength, entry.mseId);
    if (isAudio) {
      entry.audioChunks.push(copy);
      entry.audioBytes += copy.byteLength;
      if (looksLikeMediaFragment(copy)) {
        entry.hasAudioFragment = true;
      }
    } else {
      entry.videoChunks.push(copy);
      entry.videoBytes += copy.byteLength;
      if (looksLikeMediaFragment(copy)) {
        entry.hasVideoFragment = true;
      }
    }
    entry.totalBytes += copy.byteLength;
    globalCapturedBytes += copy.byteLength;
    scheduleStreamNotify(entry);
  }

  const origAppendBuffer = NativeSourceBuffer.prototype.appendBuffer;
  NativeSourceBuffer.prototype.appendBuffer = function wrappedAppendBuffer(data) {
    // Copy before the native call (the page may reuse its buffer), commit only if the native append accepted the bytes.
    const meta = captureEnabled ? sourceBufferMeta.get(this) : null;
    const copy = meta && streamsById.has(meta.entry.mseId) ? copyBufferSlice(data) : null;
    const result = origAppendBuffer.apply(this, arguments);
    if (copy && copy.byteLength > 0 && captureEnabled) {
      storeAppendedChunk(meta, copy);
    }
    return result;
  };

  if (typeof NativeMediaSource.prototype.endOfStream === 'function') {
    const origEndOfStream = NativeMediaSource.prototype.endOfStream;
    NativeMediaSource.prototype.endOfStream = function wrappedEndOfStream() {
      const res = origEndOfStream.apply(this, arguments);
      if (captureEnabled) {
        const entry = mediaSourceMap.get(this);
        if (entry && streamsById.has(entry.mseId) && entry.totalBytes > 0) {
          if (entry.notifyTimer) {
            clearTimeout(entry.notifyTimer);
            entry.notifyTimer = null;
          }
          emitStreamSummary(entry, true);
        }
      }
      return res;
    };
  }

  if (window.URL && typeof window.URL.createObjectURL === 'function') {
    const origCreateObjectUrl = window.URL.createObjectURL.bind(window.URL);
    window.URL.createObjectURL = function wrappedCreateObjectUrl(obj) {
      const resultUrl = origCreateObjectUrl(obj);
      if (captureEnabled && obj instanceof NativeMediaSource) {
        const entry = getOrCreateStreamEntry(obj);
        entry.blobUrl = resultUrl;
        entry.revokedAt = 0;
        if (entry.totalBytes > 0) {
          emitStreamSummary(entry, true);
        }
      }
      return resultUrl;
    };
  }

  if (window.URL && typeof window.URL.revokeObjectURL === 'function') {
    const origRevokeObjectUrl = window.URL.revokeObjectURL.bind(window.URL);
    window.URL.revokeObjectURL = function wrappedRevokeObjectUrl(url) {
      if (typeof url === 'string' && url) {
        for (const entry of streamsById.values()) {
          if (entry.blobUrl === url) {
            entry.revokedAt = Date.now();
          }
        }
      }
      return origRevokeObjectUrl(url);
    };
  }

  function exportTrackChunks(requestId, track, chunks, sliceBytes) {
    for (const chunk of chunks) {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const end = Math.min(offset + sliceBytes, chunk.byteLength);
        const sliceView = chunk.subarray(offset, end);
        const sliceCopy = sliceView.buffer.slice(sliceView.byteOffset, sliceView.byteOffset + sliceView.byteLength);
        postHookMessage(MSE_HOOK_CONFIG.EVENTS.EXPORT_CHUNK, {
          requestId,
          track,
          buffer: sliceCopy
        }, [sliceCopy]);
        offset = end;
      }
    }
  }

  function handleBridgeCommand(data) {
    if (!data || data.source !== MSE_HOOK_CONFIG.WINDOW_SOURCE || !data.payload) {
      return;
    }
    const { kind, payload } = data;

    if (kind === MSE_HOOK_CONFIG.EVENTS.CONFIG) {
      if (typeof payload.enabled === 'boolean') {
        captureEnabled = payload.enabled;
        if (!captureEnabled) {
          for (const entry of Array.from(streamsById.values())) {
            releaseStreamEntry(entry);
          }
        }
      }
      if (Number.isFinite(payload.bufferCapBytes) && payload.bufferCapBytes > 0) {
        bufferCapBytes = Math.min(
          MSE_HOOK_CONFIG.MAX_BUFFER_CAP_BYTES,
          Math.max(MSE_HOOK_CONFIG.MIN_BUFFER_CAP_BYTES, Math.floor(payload.bufferCapBytes))
        );
      }
      return;
    }

    if (kind === MSE_HOOK_CONFIG.EVENTS.EXPORT_REQUEST) {
      const { requestId, mseId, sliceBytes } = payload;
      // Animated exports only decode the picture: skip the audio track entirely.
      const videoOnly = payload.videoOnly === true;
      const entry = streamsById.get(mseId);
      if (!entry || entry.totalBytes === 0) {
        postHookMessage(MSE_HOOK_CONFIG.EVENTS.EXPORT_DONE, {
          requestId,
          ok: false,
          error: MSE_HOOK_CONFIG.ERRORS.MSE_NOT_FOUND
        });
        return;
      }
      const chunkLimit = Number.isFinite(sliceBytes) && sliceBytes > 0
        ? Math.min(MSE_HOOK_CONFIG.MAX_BUFFER_CAP_BYTES, Math.floor(sliceBytes))
        : MSE_HOOK_CONFIG.DEFAULT_SLICE_BYTES;
      exportTrackChunks(requestId, MSE_HOOK_CONFIG.TRACKS.VIDEO, entry.videoChunks, chunkLimit);
      if (!videoOnly) {
        exportTrackChunks(requestId, MSE_HOOK_CONFIG.TRACKS.AUDIO, entry.audioChunks, chunkLimit);
      }
      postHookMessage(MSE_HOOK_CONFIG.EVENTS.EXPORT_DONE, {
        requestId,
        ok: true,
        videoMime: entry.videoMime,
        audioMime: entry.audioMime,
        videoBytes: entry.videoBytes,
        audioBytes: entry.audioBytes,
        totalBytes: entry.totalBytes,
        capped: entry.capped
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

  function onHandshakeMessage(event) {
    if (bridgePort || !event || event.source !== window || !isSameWindowOrigin(event) || !event.data) {
      return;
    }
    if (
      event.data.source !== MSE_HOOK_CONFIG.WINDOW_SOURCE ||
      event.data.kind !== MSE_HOOK_CONFIG.EVENTS.HANDSHAKE_INIT ||
      !event.ports ||
      !event.ports[0]
    ) {
      return;
    }
    if (nativeStopImmediatePropagation) {
      try {
        nativeStopImmediatePropagation.call(event);
      } catch {
        // Ignore if event cannot be stopped
      }
    }
    bridgePort = event.ports[0];
    if (nativeRemoveEventListener) {
      nativeRemoveEventListener('message', onHandshakeMessage, true);
    }
    bridgePort.onmessage = (portEvent) => {
      handleBridgeCommand(portEvent && portEvent.data);
    };
    if (typeof bridgePort.start === 'function') {
      bridgePort.start();
    }
    sendViaPort(bridgePort, {
      source: MSE_HOOK_CONFIG.WINDOW_SOURCE,
      kind: MSE_HOOK_CONFIG.EVENTS.HANDSHAKE_ACK,
      payload: {}
    });
    while (pendingOutbound.length > 0) {
      const queued = pendingOutbound.shift();
      sendViaPort(bridgePort, queued.message, queued.transferList);
    }
  }

  if (nativeAddEventListener) {
    nativeAddEventListener('message', onHandshakeMessage, true);
  }
  if (nativeWindowPostMessage) {
    try {
      nativeWindowPostMessage({
        source: MSE_HOOK_CONFIG.WINDOW_SOURCE,
        kind: MSE_HOOK_CONFIG.EVENTS.HANDSHAKE_READY,
        payload: {}
      }, getSafePageOrigin() || '*');
    } catch {
      // Ignore postMessage failures on restricted contexts
    }
  }
})();
