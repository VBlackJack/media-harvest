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
    MAX_INIT_SEGMENT_BYTES: 256 * 1024,
    MAX_REATTACH_PER_SOURCE: 3,
    MAX_TRACKED_BLOB_URLS: 64,
    MAX_ACTIVE_EXPORTS: 4,
    DEFAULT_CREDIT_SLICES: 2,
    MAX_CREDIT_SLICES: 8,
    // Must stay at least twice the bridge export timeout so a slow export never loses its cursor.
    EXPORT_CURSOR_IDLE_TTL_MS: 60000,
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
      // Boxes that can start a media segment: moof, styp, sidx, ssix, emsg and prft (CMAF and DASH).
      FRAGMENT_START_BOXES: Object.freeze([
        Object.freeze([0x6d, 0x6f, 0x6f, 0x66]),
        Object.freeze([0x73, 0x74, 0x79, 0x70]),
        Object.freeze([0x73, 0x69, 0x64, 0x78]),
        Object.freeze([0x73, 0x73, 0x69, 0x78]),
        Object.freeze([0x65, 0x6d, 0x73, 0x67]),
        Object.freeze([0x70, 0x72, 0x66, 0x74])
      ]),
      // An init segment may continue with a separate moov box or a WebM Segment element.
      MOOV: Object.freeze([0x6d, 0x6f, 0x6f, 0x76]),
      WEBM_SEGMENT: Object.freeze([0x18, 0x53, 0x80, 0x67]),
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
      STREAM_REMOVED: 'MSE_STREAM_REMOVED',
      EXPORT_REQUEST: 'MSE_EXPORT_REQUEST',
      EXPORT_CHUNK: 'MSE_EXPORT_CHUNK',
      EXPORT_DONE: 'MSE_EXPORT_DONE',
      EXPORT_ACK: 'MSE_EXPORT_ACK',
      EXPORT_CANCEL: 'MSE_EXPORT_CANCEL'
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

  // MediaSource -> capture context, SourceBuffer -> { ctx, trackKind }; both survive the eviction of a stream entry.
  const mediaSourceMap = new WeakMap();
  const sourceBufferMeta = new WeakMap();
  const contextsByBlobUrl = new Map();
  const streamsById = new Map();
  const exportCursors = new Map();

  /**
   * Creates the per-track capture state of a MediaSource.
   * @returns {{ mime: string, initChunks: Uint8Array[], initBytes: number, initOpen: boolean, awaitingInit: boolean, skipUntilInit: boolean }}
   */
  function createTrackState() {
    return {
      mime: '',
      initChunks: [],
      initBytes: 0,
      initOpen: false,
      awaitingInit: false,
      skipUntilInit: false
    };
  }

  /**
   * Returns the capture context of a MediaSource, creating it on first use.
   * @param {MediaSource} mediaSource
   * @returns {object}
   */
  function getOrCreateContext(mediaSource) {
    let ctx = mediaSourceMap.get(mediaSource);
    if (!ctx) {
      ctx = {
        mediaSource,
        blobUrl: '',
        revokedAt: 0,
        entry: null,
        hadEntry: false,
        reattachCount: 0,
        tracks: {
          [MSE_HOOK_CONFIG.TRACKS.VIDEO]: createTrackState(),
          [MSE_HOOK_CONFIG.TRACKS.AUDIO]: createTrackState()
        }
      };
      mediaSourceMap.set(mediaSource, ctx);
    }
    return ctx;
  }

  /**
   * Drops the stored initialization segment of a track and blocks re-attach from it until the next init.
   * @param {object} track
   */
  function clearTrackInit(track) {
    track.initChunks = [];
    track.initBytes = 0;
    track.initOpen = false;
    track.awaitingInit = true;
  }

  /**
   * Frees the stored init segments of a context whose MediaSource closed: nothing can re-attach from it.
   * @param {object} ctx
   */
  function dropContextInits(ctx) {
    for (const track of Object.values(ctx.tracks)) {
      clearTrackInit(track);
    }
  }

  /**
   * Forgets everything a context captured so capture resumes at the next init segment.
   * @param {object} ctx
   */
  function resetContextCapture(ctx) {
    for (const track of Object.values(ctx.tracks)) {
      clearTrackInit(track);
      track.skipUntilInit = true;
    }
    ctx.entry = null;
    ctx.hadEntry = false;
    ctx.reattachCount = 0;
  }

  /**
   * Tells whether an entry's MediaSource is closed.
   * @param {object} entry
   * @returns {boolean}
   */
  function isClosedEntry(entry) {
    return Boolean(entry.mediaSource && entry.mediaSource.readyState === MSE_HOOK_CONFIG.READY_STATE.CLOSED);
  }

  /**
   * Tells whether an entry belongs to a revoked blob URL or to a closed MediaSource.
   * @param {object} entry
   * @returns {boolean}
   */
  function isStaleEntry(entry) {
    return Boolean(entry.revokedAt) || isClosedEntry(entry);
  }

  /**
   * Frees a stream entry and its byte accounting.
   * @param {object} entry
   * @param {{ resetContext?: boolean, notify?: boolean }} [options] With resetContext the owning context
   * forgets its inits (capture disabled); with notify an announced stream is reported as removed.
   */
  function releaseStreamEntry(entry, { resetContext = false, notify = false } = {}) {
    if (!entry) {
      return;
    }
    if (notify && entry.lastNotifiedAt > 0) {
      postHookMessage(MSE_HOOK_CONFIG.EVENTS.STREAM_REMOVED, { mseId: entry.mseId });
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
    const ctx = entry.ctx;
    if (ctx && ctx.entry === entry) {
      ctx.entry = null;
    }
    if (ctx && resetContext) {
      resetContextCapture(ctx);
    }
    if (ctx && isClosedEntry(entry)) {
      dropContextInits(ctx);
    }
  }

  /**
   * Evicts one capture: stale ones first, then the least recently active.
   * @param {string} [excludeMseId]
   * @param {{ staleOnly?: boolean }} [options] With staleOnly only captures of a closed MediaSource
   * qualify: a revoked blob URL alone does not mean the page stopped playing the stream.
   * @returns {boolean} Whether an entry was evicted.
   */
  function evictOldestStream(excludeMseId = '', { staleOnly = false } = {}) {
    let candidate = null;
    for (const entry of streamsById.values()) {
      if (entry.mseId === excludeMseId) {
        continue;
      }
      const isStale = isStaleEntry(entry);
      if (staleOnly && !isClosedEntry(entry)) {
        continue;
      }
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
    releaseStreamEntry(candidate.entry, { notify: true });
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

  /**
   * Makes room for a re-attached stream by evicting stale captures only, never a live one.
   * @param {number} incomingBytes Bytes the new entry will hold right away.
   * @returns {boolean} Whether the new entry fits.
   */
  function makeRoomWithoutStealing(incomingBytes) {
    while (streamsById.size >= MSE_HOOK_CONFIG.MAX_ACTIVE_STREAMS) {
      if (!evictOldestStream('', { staleOnly: true })) {
        return false;
      }
    }
    while (globalCapturedBytes + incomingBytes > MSE_HOOK_CONFIG.GLOBAL_BUFFER_CAP_BYTES) {
      if (!evictOldestStream('', { staleOnly: true })) {
        return false;
      }
    }
    return true;
  }

  /**
   * Tells whether a track holds a complete initialization segment a new entry can start from.
   * @param {object} track
   * @returns {boolean}
   */
  function hasUsableInit(track) {
    return track.initBytes > 0 && !track.awaitingInit && !track.initOpen;
  }

  /**
   * Builds a registered stream entry for a context.
   * @param {object} ctx
   * @returns {object}
   */
  function createStreamEntry(ctx) {
    streamCounter += 1;
    const randomPart = Math.random()
      .toString(MSE_HOOK_CONFIG.ID.RADIX)
      .slice(MSE_HOOK_CONFIG.ID.RANDOM_START, MSE_HOOK_CONFIG.ID.RANDOM_END);
    const mseId = `mse_${Date.now()}_${streamCounter}_${randomPart}`;
    const entry = {
      mseId,
      ctx,
      mediaSource: ctx.mediaSource,
      blobUrl: ctx.blobUrl,
      videoMime: ctx.tracks[MSE_HOOK_CONFIG.TRACKS.VIDEO].mime,
      audioMime: ctx.tracks[MSE_HOOK_CONFIG.TRACKS.AUDIO].mime,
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
      revokedAt: ctx.revokedAt,
      notifyTimer: null,
      capped: false
    };
    ctx.entry = entry;
    ctx.hadEntry = true;
    streamsById.set(mseId, entry);
    return entry;
  }

  /**
   * Seeds a re-attached entry with the stored initialization segments, sharing the stored chunk references.
   * @param {object} entry
   * @param {object} ctx
   * @param {string} triggerKind Track whose append triggered the re-attach.
   * @param {boolean} triggerIsInit Whether that append is itself an init header (it replaces the old init).
   */
  function seedEntryWithInits(entry, ctx, triggerKind, triggerIsInit) {
    for (const [trackKind, track] of Object.entries(ctx.tracks)) {
      if (trackKind === triggerKind && triggerIsInit) {
        continue;
      }
      if (!hasUsableInit(track)) {
        // Fragments without their init segment are useless: wait for the next init header.
        if (track.mime) {
          track.skipUntilInit = true;
        }
        continue;
      }
      const isAudio = trackKind === MSE_HOOK_CONFIG.TRACKS.AUDIO;
      for (const chunk of track.initChunks) {
        if (isAudio) {
          entry.audioChunks.push(chunk);
          entry.audioBytes += chunk.byteLength;
        } else {
          entry.videoChunks.push(chunk);
          entry.videoBytes += chunk.byteLength;
        }
        entry.totalBytes += chunk.byteLength;
        globalCapturedBytes += chunk.byteLength;
      }
    }
  }

  /**
   * Returns the live stream entry of a context for an append that will be stored, creating it lazily
   * on the first stored append and re-attaching a new one after the previous entry was evicted.
   * Returns null when the append must be skipped.
   * @param {object} ctx
   * @param {string} trackKind
   * @param {boolean} isInit
   * @param {boolean} isSegmentStart Whether the append is an init header or a detected segment start.
   * @param {number} incomingBytes
   * @returns {object|null}
   */
  function acquireLiveEntry(ctx, trackKind, isInit, isSegmentStart, incomingBytes) {
    if (ctx.entry && streamsById.get(ctx.entry.mseId) === ctx.entry) {
      return ctx.entry;
    }
    ctx.entry = null;
    if (!ctx.hadEntry) {
      if (incomingBytes > bufferCapBytes) {
        return null;
      }
      return createStreamEntry(ctx);
    }
    if (ctx.mediaSource.readyState === MSE_HOOK_CONFIG.READY_STATE.CLOSED) {
      dropContextInits(ctx);
      return null;
    }
    if (
      ctx.reattachCount >= MSE_HOOK_CONFIG.MAX_REATTACH_PER_SOURCE
      || !isSegmentStart
      || (!isInit && !hasUsableInit(ctx.tracks[trackKind]))
    ) {
      return null;
    }
    let seedBytes = 0;
    for (const [kind, track] of Object.entries(ctx.tracks)) {
      if (!(kind === trackKind && isInit) && hasUsableInit(track)) {
        seedBytes += track.initBytes;
      }
    }
    if (!makeRoomWithoutStealing(seedBytes + incomingBytes)) {
      return null;
    }
    ctx.reattachCount += 1;
    const entry = createStreamEntry(ctx);
    seedEntryWithInits(entry, ctx, trackKind, isInit);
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
    if (sb) {
      // Always register the context and the SourceBuffer, even while capture is disabled, so a
      // later re-enable can follow the stream.
      const ctx = getOrCreateContext(this);
      const normalizedMime = typeof mimeType === 'string' ? mimeType.trim() : '';
      const isAudio = normalizedMime.toLowerCase().startsWith(MSE_HOOK_CONFIG.MIME.AUDIO_PREFIX);
      const trackKind = isAudio ? MSE_HOOK_CONFIG.TRACKS.AUDIO : MSE_HOOK_CONFIG.TRACKS.VIDEO;
      const track = ctx.tracks[trackKind];
      if (!track.mime) {
        track.mime = normalizedMime;
        if (ctx.entry) {
          if (isAudio) {
            ctx.entry.audioMime = normalizedMime;
          } else {
            ctx.entry.videoMime = normalizedMime;
          }
        }
      }
      sourceBufferMeta.set(sb, { ctx, trackKind });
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
   * Detects the start of a media segment (an ISO BMFF moof, styp, sidx, ssix, emsg or prft box, or a
   * WebM Cluster element).
   * @param {Uint8Array} bytes
   * @returns {boolean}
   */
  function looksLikeMediaFragment(bytes) {
    if (!bytes || bytes.byteLength < MSE_HOOK_CONFIG.MIN_PROBE_BYTES) {
      return false;
    }
    const { SIGNATURES } = MSE_HOOK_CONFIG;
    return SIGNATURES.FRAGMENT_START_BOXES.some(
      (box) => matchesSignature(bytes, SIGNATURES.BOX_TYPE_OFFSET, box)
    ) || matchesSignature(bytes, 0, SIGNATURES.WEBM_CLUSTER);
  }

  /**
   * Detects an append that continues an init segment (a separate ISO BMFF moov box or a WebM Segment).
   * @param {Uint8Array} bytes
   * @returns {boolean}
   */
  function looksLikeInitContinuation(bytes) {
    if (!bytes || bytes.byteLength < MSE_HOOK_CONFIG.MIN_PROBE_BYTES) {
      return false;
    }
    const { SIGNATURES } = MSE_HOOK_CONFIG;
    return matchesSignature(bytes, SIGNATURES.BOX_TYPE_OFFSET, SIGNATURES.MOOV)
      || matchesSignature(bytes, 0, SIGNATURES.WEBM_SEGMENT);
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
   * Records an accepted append in the initialization-segment bookkeeping of its track. An init
   * header opens a run; only a moov box or a WebM Segment continues it, any other append closes it;
   * a run that outgrows MAX_INIT_SEGMENT_BYTES is dropped (no re-attach from that track).
   * @param {object} track
   * @param {Uint8Array} copy The stored chunk (the same reference the entry holds).
   * @param {boolean} isInit
   * @param {boolean} isContinuation
   */
  function recordInitRun(track, copy, isInit, isContinuation) {
    if (isInit) {
      track.initChunks = [copy];
      track.initBytes = copy.byteLength;
      track.initOpen = true;
      track.awaitingInit = false;
      track.skipUntilInit = false;
    } else if (track.initOpen) {
      if (isContinuation) {
        track.initChunks.push(copy);
        track.initBytes += copy.byteLength;
      } else {
        track.initOpen = false;
      }
    }
    if (track.initOpen && track.initBytes > MSE_HOOK_CONFIG.MAX_INIT_SEGMENT_BYTES) {
      clearTrackInit(track);
    }
  }

  /**
   * Keeps the init bookkeeping honest when an append is not stored.
   * @param {object} track
   * @param {boolean} isInit
   * @param {boolean} isContinuation
   */
  function noteSkippedAppend(track, isInit, isContinuation) {
    if (isInit || (track.initOpen && isContinuation)) {
      // The init header or a part of the open init run is missing: the stored init is unusable.
      clearTrackInit(track);
    } else {
      track.initOpen = false;
    }
  }

  /**
   * Commits a copy of bytes the native append accepted into the stream entry, honouring the
   * per-stream cap first and evicting other captures only for a chunk that will be stored.
   * @param {object} meta SourceBuffer metadata.
   * @param {Uint8Array} copy
   */
  function storeAppendedChunk(meta, copy) {
    const { ctx, trackKind } = meta;
    const track = ctx.tracks[trackKind];
    const isInit = looksLikeInitHeader(copy);
    const isContinuation = !isInit && looksLikeInitContinuation(copy);
    const isSegmentStart = isInit || looksLikeMediaFragment(copy);
    if (!isInit && track.skipUntilInit) {
      return;
    }
    const entry = acquireLiveEntry(ctx, trackKind, isInit, isSegmentStart, copy.byteLength);
    if (!entry) {
      noteSkippedAppend(track, isInit, isContinuation);
      return;
    }
    entry.lastActivityAt = Date.now();
    const isAudio = trackKind === MSE_HOOK_CONFIG.TRACKS.AUDIO;
    const hadFragment = isAudio ? entry.hasAudioFragment : entry.hasVideoFragment;
    if (hadFragment && isInit) {
      resetTrackBuffer(entry, trackKind);
    }
    if (entry.capped) {
      noteSkippedAppend(track, isInit, isContinuation);
      return;
    }
    if (entry.totalBytes + copy.byteLength > bufferCapBytes) {
      noteSkippedAppend(track, isInit, isContinuation);
      entry.capped = true;
      if (entry.totalBytes > 0) {
        emitStreamSummary(entry, true);
      } else {
        releaseStreamEntry(entry, { notify: true });
      }
      return;
    }
    // Other captures are evicted only for a chunk this capture actually stores.
    enforceGlobalStreamCaps(copy.byteLength, entry.mseId);
    if (isAudio) {
      entry.audioChunks.push(copy);
      entry.audioBytes += copy.byteLength;
    } else {
      entry.videoChunks.push(copy);
      entry.videoBytes += copy.byteLength;
    }
    entry.totalBytes += copy.byteLength;
    globalCapturedBytes += copy.byteLength;
    recordInitRun(track, copy, isInit, isContinuation);
    // Any stored append after the init run is media: this also arms the quality-switch reset.
    if (!isInit && !track.initOpen) {
      if (isAudio) {
        entry.hasAudioFragment = true;
      } else {
        entry.hasVideoFragment = true;
      }
    }
    scheduleStreamNotify(entry);
  }

  /**
   * Notes an append that capture cannot observe (capture disabled), so capture resumes at the next init.
   * @param {object} meta
   */
  function markMissedAppend(meta) {
    const track = meta.ctx.tracks[meta.trackKind];
    clearTrackInit(track);
    track.skipUntilInit = true;
  }

  const origAppendBuffer = NativeSourceBuffer.prototype.appendBuffer;
  NativeSourceBuffer.prototype.appendBuffer = function wrappedAppendBuffer(data) {
    const meta = sourceBufferMeta.get(this);
    if (meta && !captureEnabled) {
      markMissedAppend(meta);
    }
    // Copy before the native call (the page may reuse its buffer), commit only if the native append accepted the bytes.
    const copy = meta && captureEnabled ? copyBufferSlice(data) : null;
    const result = origAppendBuffer.apply(this, arguments);
    if (copy && copy.byteLength > 0 && captureEnabled) {
      storeAppendedChunk(meta, copy);
    }
    return result;
  };

  /**
   * Follows SourceBuffer.changeType: a different codec string starts a new capture of the track.
   * @param {object} meta SourceBuffer metadata.
   * @param {unknown} type The type passed to changeType.
   */
  function applyTypeChange(meta, type) {
    const normalizedMime = typeof type === 'string' ? type.trim() : '';
    const { ctx, trackKind } = meta;
    const track = ctx.tracks[trackKind];
    if (!normalizedMime || normalizedMime === track.mime) {
      return;
    }
    track.mime = normalizedMime;
    // Bytes of the previous codec cannot be stitched to the new one: drop them and wait for the new init.
    clearTrackInit(track);
    const entry = ctx.entry;
    if (entry && streamsById.get(entry.mseId) === entry) {
      if (trackKind === MSE_HOOK_CONFIG.TRACKS.AUDIO) {
        entry.audioMime = normalizedMime;
      } else {
        entry.videoMime = normalizedMime;
      }
      resetTrackBuffer(entry, trackKind);
    }
  }

  if (typeof NativeSourceBuffer.prototype.changeType === 'function') {
    const origChangeType = NativeSourceBuffer.prototype.changeType;
    NativeSourceBuffer.prototype.changeType = function wrappedChangeType(type) {
      // A throwing native call leaves the capture untouched.
      const result = origChangeType.apply(this, arguments);
      const meta = sourceBufferMeta.get(this);
      if (meta) {
        applyTypeChange(meta, type);
      }
      return result;
    };
  }

  if (typeof NativeMediaSource.prototype.endOfStream === 'function') {
    const origEndOfStream = NativeMediaSource.prototype.endOfStream;
    NativeMediaSource.prototype.endOfStream = function wrappedEndOfStream() {
      const res = origEndOfStream.apply(this, arguments);
      if (captureEnabled) {
        const ctx = mediaSourceMap.get(this);
        const entry = ctx && ctx.entry;
        if (entry && streamsById.get(entry.mseId) === entry && entry.totalBytes > 0) {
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
      if (obj instanceof NativeMediaSource) {
        const ctx = getOrCreateContext(obj);
        ctx.blobUrl = resultUrl;
        ctx.revokedAt = 0;
        contextsByBlobUrl.set(resultUrl, ctx);
        // Bound the map for pages that never revoke: forget the oldest URL first.
        while (contextsByBlobUrl.size > MSE_HOOK_CONFIG.MAX_TRACKED_BLOB_URLS) {
          contextsByBlobUrl.delete(contextsByBlobUrl.keys().next().value);
        }
        const entry = ctx.entry;
        if (entry && streamsById.get(entry.mseId) === entry) {
          entry.blobUrl = resultUrl;
          entry.revokedAt = 0;
          if (captureEnabled && entry.totalBytes > 0) {
            emitStreamSummary(entry, true);
          }
        }
      }
      return resultUrl;
    };
  }

  if (window.URL && typeof window.URL.revokeObjectURL === 'function') {
    const origRevokeObjectUrl = window.URL.revokeObjectURL.bind(window.URL);
    window.URL.revokeObjectURL = function wrappedRevokeObjectUrl(url) {
      if (typeof url === 'string' && url) {
        const ctx = contextsByBlobUrl.get(url);
        contextsByBlobUrl.delete(url);
        if (ctx && ctx.blobUrl === url) {
          ctx.revokedAt = Date.now();
          if (ctx.entry) {
            ctx.entry.revokedAt = ctx.revokedAt;
          }
        }
      }
      return origRevokeObjectUrl(url);
    };
  }

  /**
   * Drops an export cursor and its idle timer.
   * @param {string} cursorKey
   */
  function dropExportCursor(cursorKey) {
    const cursor = exportCursors.get(cursorKey);
    if (!cursor) {
      return;
    }
    if (cursor.idleTimer) {
      clearTimeout(cursor.idleTimer);
      cursor.idleTimer = null;
    }
    exportCursors.delete(cursorKey);
  }

  /**
   * Re-arms the idle timer of a cursor: a bridge that stops acking loses its cursor.
   * @param {object} cursor
   */
  function touchExportCursor(cursor) {
    if (cursor.idleTimer) {
      clearTimeout(cursor.idleTimer);
    }
    cursor.idleTimer = setTimeout(() => {
      cursor.idleTimer = null;
      dropExportCursor(cursor.cursorKey);
    }, MSE_HOOK_CONFIG.EXPORT_CURSOR_IDLE_TTL_MS);
  }

  /**
   * Skips exhausted chunks and tracks so the cursor points at the next byte to send.
   * @param {object} cursor
   * @returns {boolean} Whether every slice was already taken.
   */
  function isExportExhausted(cursor) {
    while (cursor.trackIndex < cursor.tracks.length) {
      const chunks = cursor.tracks[cursor.trackIndex].chunks;
      if (cursor.chunkIndex < chunks.length && cursor.offset < chunks[cursor.chunkIndex].byteLength) {
        return false;
      }
      if (cursor.chunkIndex < chunks.length) {
        cursor.chunkIndex += 1;
        cursor.offset = 0;
      } else {
        cursor.trackIndex += 1;
        cursor.chunkIndex = 0;
        cursor.offset = 0;
      }
    }
    return true;
  }

  /**
   * Copies the next slice out of the snapshot chunks.
   * @param {object} cursor
   * @returns {{ track: string, buffer: ArrayBuffer }|null}
   */
  function takeExportSlice(cursor) {
    if (isExportExhausted(cursor)) {
      return null;
    }
    const { track, chunks } = cursor.tracks[cursor.trackIndex];
    const chunk = chunks[cursor.chunkIndex];
    const end = Math.min(cursor.offset + cursor.sliceBytes, chunk.byteLength);
    const view = chunk.subarray(cursor.offset, end);
    const buffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    cursor.offset = end;
    return { track, buffer };
  }

  /**
   * Posts slices while the bridge has granted credits, then closes the export once every slice is out.
   * @param {object} cursor
   */
  function pumpExport(cursor) {
    while (cursor.credits > 0) {
      const slice = takeExportSlice(cursor);
      if (!slice) {
        break;
      }
      cursor.credits -= 1;
      postHookMessage(MSE_HOOK_CONFIG.EVENTS.EXPORT_CHUNK, {
        requestId: cursor.requestId,
        track: slice.track,
        buffer: slice.buffer
      }, [slice.buffer]);
    }
    if (isExportExhausted(cursor)) {
      dropExportCursor(cursor.cursorKey);
      postHookMessage(MSE_HOOK_CONFIG.EVENTS.EXPORT_DONE, { requestId: cursor.requestId, ok: true, ...cursor.totals });
    }
  }

  /**
   * Starts a pull-based export: the cursor walks array copies of the stored chunks (no byte copy), so
   * appends, resets and evictions while the export runs cannot change what it sends.
   * @param {object} payload EXPORT_REQUEST payload.
   */
  function startExport(payload) {
    const { requestId, mseId, sliceBytes } = payload;
    const failExport = (error) => postHookMessage(MSE_HOOK_CONFIG.EVENTS.EXPORT_DONE, { requestId, ok: false, error });
    // Animated exports only decode the picture: skip the audio track entirely.
    const videoOnly = payload.videoOnly === true;
    const entry = streamsById.get(mseId);
    if (!entry || entry.totalBytes === 0) {
      failExport(MSE_HOOK_CONFIG.ERRORS.MSE_NOT_FOUND);
      return;
    }
    const cursorKey = String(requestId);
    if (exportCursors.has(cursorKey) || exportCursors.size >= MSE_HOOK_CONFIG.MAX_ACTIVE_EXPORTS) {
      failExport(MSE_HOOK_CONFIG.ERRORS.MSE_EXPORT_FAILED);
      return;
    }
    const tracks = [{ track: MSE_HOOK_CONFIG.TRACKS.VIDEO, chunks: Array.from(entry.videoChunks) }];
    if (!videoOnly) {
      tracks.push({ track: MSE_HOOK_CONFIG.TRACKS.AUDIO, chunks: Array.from(entry.audioChunks) });
    }
    const credits = Number.isFinite(payload.creditSlices) && payload.creditSlices >= 1
      ? Math.min(MSE_HOOK_CONFIG.MAX_CREDIT_SLICES, Math.floor(payload.creditSlices))
      : MSE_HOOK_CONFIG.DEFAULT_CREDIT_SLICES;
    const cursor = {
      cursorKey,
      requestId,
      tracks,
      trackIndex: 0,
      chunkIndex: 0,
      offset: 0,
      credits,
      sliceBytes: Number.isFinite(sliceBytes) && sliceBytes > 0
        ? Math.min(MSE_HOOK_CONFIG.MAX_BUFFER_CAP_BYTES, Math.floor(sliceBytes))
        : MSE_HOOK_CONFIG.DEFAULT_SLICE_BYTES,
      idleTimer: null,
      // The totals the bridge verifies, frozen with the snapshot.
      totals: {
        videoMime: entry.videoMime,
        audioMime: entry.audioMime,
        videoBytes: entry.videoBytes,
        audioBytes: entry.audioBytes,
        totalBytes: entry.totalBytes,
        capped: entry.capped
      }
    };
    exportCursors.set(cursorKey, cursor);
    touchExportCursor(cursor);
    pumpExport(cursor);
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
            releaseStreamEntry(entry, { resetContext: true });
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
      startExport(payload);
      return;
    }

    if (kind === MSE_HOOK_CONFIG.EVENTS.EXPORT_ACK) {
      const cursor = exportCursors.get(String(payload.requestId));
      if (cursor) {
        cursor.credits += 1;
        touchExportCursor(cursor);
        pumpExport(cursor);
      }
      return;
    }

    if (kind === MSE_HOOK_CONFIG.EVENTS.EXPORT_CANCEL) {
      dropExportCursor(String(payload.requestId));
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
