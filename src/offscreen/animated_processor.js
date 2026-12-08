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
  ANIMATED_EXPORT_PRESETS,
  ANIMATED_FIT_MODES,
  ANIMATED_PRESET_SPECS,
  LIMITS,
  MIME_EXTENSION_MAP,
  UNIT_CONVERSIONS
} from '../config/constants.js';
import {
  assembleAnimatedWebp,
  assembleApng,
  assembleIndexedApng,
  encodeGif
} from '../shared/animated_encoders.js';
import { CANCEL_REASON, fetchWithManagedTimeout } from '../shared/fetch_utils.js';
import { extractUrlExtension } from '../shared/media_classifier.js';

const EXT_TO_MIME_MAP = Object.freeze(
  Object.entries(MIME_EXTENSION_MAP).reduce((acc, [mime, ext]) => {
    if (!acc[ext]) {
      acc[ext] = mime;
    }
    return acc;
  }, {})
);

function inferMimeTypeFromUrl(url, fallbackMime = '') {
  if (typeof fallbackMime === 'string' && fallbackMime.trim()) {
    return fallbackMime.split(';')[0].trim().toLowerCase();
  }
  const ext = extractUrlExtension(url);
  if (ext && Object.hasOwn(EXT_TO_MIME_MAP, ext)) {
    return EXT_TO_MIME_MAP[ext];
  }
  return 'video/mp4';
}

/** HTML MediaError code for a source the browser cannot decode (fallback when MediaError is unavailable). */
const MEDIA_ERR_SRC_NOT_SUPPORTED_CODE = 4;
/** Progress steps reported for a decode that is not frame-by-frame (animated image or static image). */
const SINGLE_DECODE_STEP = 1;

/**
 * Resolves a preset specification object from a preset identifier, defaulting to GIF.
 * @param {string} presetId
 * @returns {object}
 */
export function resolvePresetSpec(presetId) {
  if (typeof presetId === 'string' && Object.hasOwn(ANIMATED_PRESET_SPECS, presetId)) {
    return ANIMATED_PRESET_SPECS[presetId];
  }
  return ANIMATED_PRESET_SPECS[ANIMATED_EXPORT_PRESETS.GIF];
}

/**
 * Computes target canvas dimensions and source/destination draw rectangles for contain or cover fit.
 * @param {number} srcWidth
 * @param {number} srcHeight
 * @param {object} spec
 * @param {number} [scaleFactor=1]
 * @param {string} [fitMode='contain']
 * @returns {{ canvasWidth: number, canvasHeight: number, srcX: number, srcY: number, srcW: number, srcH: number, drawX: number, drawY: number, drawW: number, drawH: number }}
 */
export function computeCanvasLayout(srcWidth, srcHeight, spec, scaleFactor = 1, fitMode = ANIMATED_FIT_MODES.CONTAIN) {
  const safeSrcW = Math.max(1, Math.round(Number(srcWidth) || spec.maxWidthPx));
  const safeSrcH = Math.max(1, Math.round(Number(srcHeight) || spec.maxHeightPx));
  const clampedScale = Math.max(LIMITS.ANIMATED_MIN_SCALE_FACTOR, Math.min(1, Number(scaleFactor) || 1));
  const isCover = fitMode === ANIMATED_FIT_MODES.COVER;

  if (spec.exactSquare) {
    const canvasSize = Math.max(LIMITS.ANIMATED_MIN_CANVAS_PX, Math.round(spec.maxWidthPx * clampedScale));
    const pad = Math.round((spec.paddingPx || 0) * clampedScale);
    const innerSize = Math.max(LIMITS.ANIMATED_MIN_CANVAS_PX, canvasSize - pad * 2);

    if (isCover) {
      const cropSide = Math.min(safeSrcW, safeSrcH);
      const srcX = Math.floor((safeSrcW - cropSide) / 2);
      const srcY = Math.floor((safeSrcH - cropSide) / 2);
      return {
        canvasWidth: canvasSize,
        canvasHeight: canvasSize,
        srcX,
        srcY,
        srcW: cropSide,
        srcH: cropSide,
        drawX: pad,
        drawY: pad,
        drawW: innerSize,
        drawH: innerSize
      };
    }

    const ratio = Math.min(innerSize / safeSrcW, innerSize / safeSrcH);
    const drawW = Math.max(1, Math.round(safeSrcW * ratio));
    const drawH = Math.max(1, Math.round(safeSrcH * ratio));
    const drawX = Math.floor((canvasSize - drawW) / 2);
    const drawY = Math.floor((canvasSize - drawH) / 2);
    return {
      canvasWidth: canvasSize,
      canvasHeight: canvasSize,
      srcX: 0,
      srcY: 0,
      srcW: safeSrcW,
      srcH: safeSrcH,
      drawX,
      drawY,
      drawW,
      drawH
    };
  }

  const maxW = Math.max(LIMITS.ANIMATED_MIN_CANVAS_PX, Math.round(spec.maxWidthPx * clampedScale));
  const maxH = Math.max(LIMITS.ANIMATED_MIN_CANVAS_PX, Math.round(spec.maxHeightPx * clampedScale));
  if (isCover) {
    const side = Math.max(2, Math.round(Math.min(maxW, maxH) / 2) * 2);
    const cropSide = Math.min(safeSrcW, safeSrcH);
    return {
      canvasWidth: side,
      canvasHeight: side,
      srcX: Math.floor((safeSrcW - cropSide) / 2),
      srcY: Math.floor((safeSrcH - cropSide) / 2),
      srcW: cropSide,
      srcH: cropSide,
      drawX: 0,
      drawY: 0,
      drawW: side,
      drawH: side
    };
  }

  const ratio = Math.min(1, maxW / safeSrcW, maxH / safeSrcH);
  const canvasWidth = Math.max(2, Math.round((safeSrcW * ratio) / 2) * 2);
  const canvasHeight = Math.max(2, Math.round((safeSrcH * ratio) / 2) * 2);
  return {
    canvasWidth,
    canvasHeight,
    srcX: 0,
    srcY: 0,
    srcW: safeSrcW,
    srcH: safeSrcH,
    drawX: 0,
    drawY: 0,
    drawW: canvasWidth,
    drawH: canvasHeight
  };
}

function throwIfAborted(cancelSignal) {
  if (cancelSignal && cancelSignal.aborted) {
    throw new Error(CANCEL_REASON);
  }
}

function createCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasToBytes(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error('ANIMATED_CONVERT_FAILED'));
          return;
        }
        blob.arrayBuffer()
          .then((buf) => resolve(new Uint8Array(buf)))
          .catch(() => reject(new Error('ANIMATED_CONVERT_FAILED')));
      },
      mimeType,
      quality
    );
  });
}

function seekVideoElement(video, targetTime) {
  if (typeof video.currentTime === 'number' && Math.abs(video.currentTime - targetTime) < 0.001) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve();
      }
    }, LIMITS.ANIMATED_VIDEO_SEEK_TIMEOUT_MS);

    const onSeeked = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    const onError = () => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error('ANIMATED_CONVERT_FAILED'));
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    try {
      video.currentTime = targetTime;
    } catch {
      cleanup();
      resolve();
    }
  });
}

/**
 * Tells whether a media element failed because its source format or codec is not supported.
 * @param {{ error?: { code?: number, MEDIA_ERR_SRC_NOT_SUPPORTED?: number } | null }} video
 * @returns {boolean}
 */
function isSourceNotSupported(video) {
  const mediaError = video && video.error;
  if (!mediaError || typeof mediaError.code !== 'number') {
    return false;
  }
  const notSupportedCode = typeof mediaError.MEDIA_ERR_SRC_NOT_SUPPORTED === 'number'
    ? mediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
    : MEDIA_ERR_SRC_NOT_SUPPORTED_CODE;
  return mediaError.code === notSupportedCode;
}

/**
 * Loads a video Blob into a detached <video> element and waits for its first decoded frame.
 * Rejects with ANIMATED_SOURCE_UNAVAILABLE when the browser cannot decode the source, with
 * ANIMATED_CONVERT_FAILED on any other media error or on timeout.
 * @param {Blob} blob
 * @param {AbortSignal | null} [cancelSignal=null]
 * @returns {Promise<{ video: HTMLVideoElement, dispose: () => void }>}
 */
function loadVideoFromBlob(blob, cancelSignal = null) {
  const objectUrl = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanupEvents = () => {
      clearTimeout(timer);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('error', onError);
      if (cancelSignal) {
        cancelSignal.removeEventListener('abort', onAbort);
      }
    };
    const disposeNow = () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(objectUrl);
    };
    const onReady = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupEvents();
      resolve({
        video,
        dispose: disposeNow
      });
    };
    const fail = (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupEvents();
      disposeNow();
      reject(new Error(code));
    };
    const onError = () => {
      fail(isSourceNotSupported(video) ? 'ANIMATED_SOURCE_UNAVAILABLE' : 'ANIMATED_CONVERT_FAILED');
    };
    const onTimeout = () => {
      fail('ANIMATED_CONVERT_FAILED');
    };
    const onAbort = () => {
      fail(cancelSignal && cancelSignal.reason === CANCEL_REASON ? CANCEL_REASON : 'BUILD_ABORTED');
    };
    const timer = setTimeout(onTimeout, LIMITS.FETCH_TIMEOUT_MS);
    if (cancelSignal) {
      if (cancelSignal.aborted) {
        onAbort();
        return;
      }
      cancelSignal.addEventListener('abort', onAbort, { once: true });
    }
    video.addEventListener('loadeddata', onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.src = objectUrl;
  });
}

function loadImageFromBlob(blob, cancelSignal = null) {
  const objectUrl = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    let settled = false;
    const img = new Image();
    const cleanup = () => {
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      if (cancelSignal) {
        cancelSignal.removeEventListener('abort', onAbort);
      }
    };
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      URL.revokeObjectURL(objectUrl);
      reject(new Error(cancelSignal && cancelSignal.reason === CANCEL_REASON ? CANCEL_REASON : 'BUILD_ABORTED'));
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      URL.revokeObjectURL(objectUrl);
      reject(new Error('ANIMATED_CONVERT_FAILED'));
    }, LIMITS.FETCH_TIMEOUT_MS);
    if (cancelSignal) {
      if (cancelSignal.aborted) {
        onAbort();
        return;
      }
      cancelSignal.addEventListener('abort', onAbort, { once: true });
    }
    img.onload = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      URL.revokeObjectURL(objectUrl);
      reject(new Error('ANIMATED_CONVERT_FAILED'));
    };
    img.src = objectUrl;
  });
}

/**
 * Decodes frames from an animated image (GIF/WebP/APNG) via WebCodecs ImageDecoder when available.
 * @param {Blob} blob
 * @param {string} mimeType
 * @param {object} spec
 * @param {number} fps
 * @param {number} scaleFactor
 * @param {AbortSignal | null} cancelSignal
 * @returns {Promise<{ frames: Array<{ canvas: HTMLCanvasElement, delayMs: number }>, width: number, height: number, durationSec: number } | null>}
 */
async function decodeAnimatedImageFrames(blob, mimeType, spec, fps, scaleFactor, fitMode, cancelSignal) {
  if (typeof ImageDecoder !== 'function') {
    return null;
  }
  const type = mimeType || blob.type || 'image/gif';
  try {
    const supported = await ImageDecoder.isTypeSupported(type);
    if (!supported) {
      return null;
    }
  } catch {
    return null;
  }

  const buffer = await blob.arrayBuffer();
  const decoder = new ImageDecoder({ data: buffer, type });
  try {
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    const totalFrames = track ? Math.max(1, track.frameCount) : 1;
    const maxDurationMs = spec.maxDurationSec * 1000;
    const minStepMs = Math.max(LIMITS.ANIMATED_MIN_DECODE_STEP_MS, Math.round(1000 / Math.max(1, fps)));
    const captured = [];
    let elapsedMs = 0;
    let accumDelayMs = 0;
    let layout = null;

    for (let i = 0; i < totalFrames && captured.length < LIMITS.ANIMATED_MAX_EXTRACTED_FRAMES; i += 1) {
      throwIfAborted(cancelSignal);
      const result = await decoder.decode({ frameIndex: i });
      const videoFrame = result.image;
      try {
        const frameDurationMs = Math.max(
          LIMITS.ANIMATED_MIN_FRAME_DELAY_MS,
          Math.round((videoFrame.duration || LIMITS.ANIMATED_DEFAULT_FRAME_DURATION_US) / 1000)
        );

        if (!layout) {
          layout = computeCanvasLayout(
            videoFrame.displayWidth || videoFrame.codedWidth,
            videoFrame.displayHeight || videoFrame.codedHeight,
            spec,
            scaleFactor,
            fitMode
          );
        }

        if (elapsedMs >= maxDurationMs && captured.length > 0) {
          break;
        }

        accumDelayMs += frameDurationMs;
        const shouldKeep = captured.length === 0 || accumDelayMs >= minStepMs || i === totalFrames - 1;
        if (shouldKeep) {
          const canvas = createCanvas(layout.canvasWidth, layout.canvasHeight);
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.clearRect(0, 0, layout.canvasWidth, layout.canvasHeight);
          ctx.drawImage(
            videoFrame,
            layout.srcX,
            layout.srcY,
            layout.srcW,
            layout.srcH,
            layout.drawX,
            layout.drawY,
            layout.drawW,
            layout.drawH
          );
          captured.push({ canvas, delayMs: Math.max(LIMITS.ANIMATED_MIN_FRAME_DELAY_MS, accumDelayMs) });
          accumDelayMs = 0;
        }
        elapsedMs += frameDurationMs;
      } finally {
        videoFrame.close();
      }
    }

    if (captured.length === 0 || !layout) {
      return null;
    }
    return {
      frames: captured,
      width: layout.canvasWidth,
      height: layout.canvasHeight,
      durationSec: Math.min(spec.maxDurationSec, elapsedMs / 1000)
    };
  } finally {
    try {
      decoder.close();
    } catch {
      // Ignore close failure
    }
  }
}

/**
 * Samples frames from a video Blob onto preset-sized canvases.
 * @param {Blob} blob
 * @param {object} spec
 * @param {{ fps: number, scaleFactor: number, startSec?: number, durationSec?: number, cancelSignal?: AbortSignal, onFrame?: (done: number, frameCount: number) => void }} options
 *   onFrame is called after each sampled frame so long seek-based decodes report progress
 * @returns {Promise<{ frames: Array<{ canvas: HTMLCanvasElement, delayMs: number }>, width: number, height: number, durationSec: number }>}
 */
async function decodeVideoFrames(blob, spec, options) {
  const { video, dispose } = await loadVideoFromBlob(blob, options.cancelSignal || null);
  try {
    const rawDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : spec.maxDurationSec;
    const startSec = Math.max(0, Math.min(rawDuration - LIMITS.ANIMATED_MIN_DURATION_SEC, Number(options.startSec) || 0));
    const requestedDur = Number(options.durationSec) > 0 ? Number(options.durationSec) : rawDuration - startSec;
    const effectiveDur = Math.max(LIMITS.ANIMATED_MIN_DURATION_SEC, Math.min(spec.maxDurationSec, requestedDur, rawDuration - startSec));
    const fps = Math.max(1, options.fps || spec.defaultFps);
    const frameCount = Math.max(1, Math.min(LIMITS.ANIMATED_MAX_EXTRACTED_FRAMES, Math.round(effectiveDur * fps)));
    const delayMs = Math.max(LIMITS.ANIMATED_MIN_FRAME_DELAY_MS, Math.round((effectiveDur * 1000) / frameCount));
    const layout = computeCanvasLayout(video.videoWidth, video.videoHeight, spec, options.scaleFactor, options.fitMode);

    const onFrame = typeof options.onFrame === 'function' ? options.onFrame : null;
    const frames = [];
    for (let i = 0; i < frameCount; i += 1) {
      throwIfAborted(options.cancelSignal);
      const t = startSec + (frameCount === 1 ? 0 : (i * effectiveDur) / frameCount);
      await seekVideoElement(video, Math.min(Math.max(0, rawDuration - LIMITS.ANIMATED_END_SEEK_MARGIN_SEC), Math.max(0, t)));
      const canvas = createCanvas(layout.canvasWidth, layout.canvasHeight);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, layout.canvasWidth, layout.canvasHeight);
      ctx.drawImage(
        video,
        layout.srcX,
        layout.srcY,
        layout.srcW,
        layout.srcH,
        layout.drawX,
        layout.drawY,
        layout.drawW,
        layout.drawH
      );
      frames.push({ canvas, delayMs });
      if (onFrame) {
        onFrame(frames.length, frameCount);
      }
    }

    return {
      frames,
      width: layout.canvasWidth,
      height: layout.canvasHeight,
      durationSec: effectiveDur
    };
  } finally {
    dispose();
  }
}

/**
 * Decodes a static image Blob into a single preset-sized canvas frame.
 * @param {Blob} blob
 * @param {object} spec
 * @param {number} scaleFactor
 * @returns {Promise<{ frames: Array<{ canvas: HTMLCanvasElement, delayMs: number }>, width: number, height: number, durationSec: number }>}
 */
async function decodeStaticImageFrame(blob, spec, scaleFactor, fitMode, cancelSignal = null) {
  const img = await loadImageFromBlob(blob, cancelSignal);
  const layout = computeCanvasLayout(
    img.naturalWidth || img.width,
    img.naturalHeight || img.height,
    spec,
    scaleFactor,
    fitMode
  );
  const canvas = createCanvas(layout.canvasWidth, layout.canvasHeight);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, layout.canvasWidth, layout.canvasHeight);
  ctx.drawImage(
    img,
    layout.srcX,
    layout.srcY,
    layout.srcW,
    layout.srcH,
    layout.drawX,
    layout.drawY,
    layout.drawW,
    layout.drawH
  );
  return {
    frames: [{ canvas, delayMs: LIMITS.ANIMATED_DEFAULT_SINGLE_FRAME_DELAY_MS }],
    width: layout.canvasWidth,
    height: layout.canvasHeight,
    durationSec: LIMITS.ANIMATED_DEFAULT_SINGLE_FRAME_DELAY_MS / UNIT_CONVERSIONS.MS_PER_SECOND
  };
}

/**
 * Encodes sampled canvas frames according to the target preset format.
 * @param {Array<{ canvas: HTMLCanvasElement, delayMs: number }>} frames
 * @param {number} width
 * @param {number} height
 * @param {object} spec
 * @param {number} quality
 * @param {AbortSignal | null} cancelSignal
 * @returns {Promise<Uint8Array>}
 */
async function encodeFramesForPreset(frames, width, height, spec, quality, cancelSignal) {
  if (spec.id === ANIMATED_EXPORT_PRESETS.GIF) {
    const rgbaFrames = frames.map(({ canvas, delayMs }) => {
      throwIfAborted(cancelSignal);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      return {
        rgba: ctx.getImageData(0, 0, width, height).data,
        delayMs
      };
    });
    return encodeGif(rgbaFrames, width, height, { loopCount: 0 });
  }

  if (spec.id === ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER) {
    const webpFrames = [];
    for (const { canvas, delayMs } of frames) {
      throwIfAborted(cancelSignal);
      const webpBytes = await canvasToBytes(canvas, 'image/webp', quality);
      webpFrames.push({ webpBytes, delayMs });
    }
    if (webpFrames.length === 1) {
      return webpFrames[0].webpBytes;
    }
    return assembleAnimatedWebp(webpFrames, width, height, { loopCount: 0 });
  }

  // Signal Sticker (APNG) - prefer compact 8-bit indexed APNG to reliably fit <= 300 KB
  if (typeof CompressionStream === 'function') {
    const rgbaFrames = frames.map(({ canvas, delayMs }) => {
      throwIfAborted(cancelSignal);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      return {
        rgba: ctx.getImageData(0, 0, width, height).data,
        delayMs
      };
    });
    return assembleIndexedApng(rgbaFrames, width, height, { loopCount: 0 });
  }
  const pngFrames = [];
  for (const { canvas, delayMs } of frames) {
    throwIfAborted(cancelSignal);
    const pngBytes = await canvasToBytes(canvas, 'image/png');
    pngFrames.push({ pngBytes, delayMs });
  }
  if (pngFrames.length === 1) {
    return pngFrames[0].pngBytes;
  }
  return assembleApng(pngFrames, width, height, { loopCount: 0 });
}

/**
 * Downsamples an already-decoded frame list to a lower target FPS in memory.
 * Frames are picked on an absolute time grid (step = 1000 / targetFps) so the result tracks the
 * target rate even when the base frame duration does not divide the step. Each kept frame's delay is
 * the gap to the next kept frame, which preserves total duration for variable-delay sources.
 * @param {{ frames: Array<{ canvas: HTMLCanvasElement, delayMs: number }>, width: number, height: number, durationSec: number }} baseDecoded
 * @param {number} targetFps
 * @returns {{ frames: Array<{ canvas: HTMLCanvasElement, delayMs: number }>, width: number, height: number, durationSec: number }}
 */
export function subsampleDecodedFrames(baseDecoded, targetFps) {
  if (!baseDecoded || baseDecoded.frames.length <= 1) {
    return baseDecoded;
  }
  const frames = baseDecoded.frames;
  const stepMs = 1000 / Math.max(1, targetFps);
  const startsMs = [];
  let totalMs = 0;
  for (const frame of frames) {
    startsMs.push(totalMs);
    totalMs += Math.max(0, Number(frame.delayMs) || 0);
  }
  const toleranceMs = (totalMs / frames.length) * LIMITS.ANIMATED_SUBSAMPLE_TOLERANCE_FRAME_RATIO;

  const keptIndexes = [];
  let nextGridMs = 0;
  for (let i = 0; i < frames.length; i += 1) {
    const delayMs = Math.max(0, Number(frames[i].delayMs) || 0);
    // A frame longer than one grid step must stay on screen even if it starts between two grid points.
    const spansGridPoint = delayMs > stepMs && startsMs[i] + delayMs > nextGridMs;
    if (startsMs[i] >= nextGridMs - toleranceMs || spansGridPoint) {
      keptIndexes.push(i);
      do {
        nextGridMs += stepMs;
      } while (nextGridMs - toleranceMs <= startsMs[i]);
    }
  }

  const sampled = keptIndexes.map((frameIndex, position) => {
    const endMs = position + 1 < keptIndexes.length ? startsMs[keptIndexes[position + 1]] : totalMs;
    return {
      canvas: frames[frameIndex].canvas,
      delayMs: endMs - startsMs[frameIndex]
    };
  });
  return {
    frames: sampled,
    width: baseDecoded.width,
    height: baseDecoded.height,
    durationSec: baseDecoded.durationSec
  };
}

/**
 * Downscales an already-decoded frame list onto a smaller canvas in memory without re-decoding media.
 * @param {{ frames: Array<{ canvas: HTMLCanvasElement, delayMs: number }>, width: number, height: number, durationSec: number }} decoded
 * @param {number} scaleFactor
 * @returns {{ frames: Array<{ canvas: HTMLCanvasElement, delayMs: number }>, width: number, height: number, durationSec: number }}
 */
export function downscaleDecodedFrames(decoded, scaleFactor) {
  if (!decoded || scaleFactor >= 0.999) {
    return decoded;
  }
  const targetW = Math.max(LIMITS.ANIMATED_MIN_CANVAS_PX, Math.round(decoded.width * scaleFactor));
  const targetH = Math.max(LIMITS.ANIMATED_MIN_CANVAS_PX, Math.round(decoded.height * scaleFactor));
  if (targetW === decoded.width && targetH === decoded.height) {
    return decoded;
  }
  const scaledFrames = decoded.frames.map(({ canvas, delayMs }) => {
    const out = createCanvas(targetW, targetH);
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, targetW, targetH);
    ctx.drawImage(canvas, 0, 0, decoded.width, decoded.height, 0, 0, targetW, targetH);
    return { canvas: out, delayMs };
  });
  return {
    frames: scaledFrames,
    width: targetW,
    height: targetH,
    durationSec: decoded.durationSec
  };
}

/**
 * Converts a media Blob (video, GIF, or image) into an animated GIF, WhatsApp WebP sticker, or Signal APNG sticker.
 * Decodes source frames once at full resolution/max FPS, then steps down scale, FPS, and quality in memory.
 * Progress is monotonic over the whole job: the decode steps come first (one per sampled video frame,
 * or a single step for images), then one step per encode attempt of the ladder.
 * @param {Blob} sourceBlob
 * @param {string} presetId
 * @param {{ mimeType?: string, startSec?: number, durationSec?: number, cancelSignal?: AbortSignal, onProgress?: (done: number, total: number) => void }} [options={}]
 * @returns {Promise<{ blob: Blob, bytes: Uint8Array, ext: string, mimeType: string, width: number, height: number, frameCount: number, durationSec: number, underLimit: boolean, presetId: string }>}
 */
export async function convertSourceBlobToAnimated(sourceBlob, presetId, options = {}) {
  const spec = resolvePresetSpec(presetId);
  const mimeType = (options.mimeType || sourceBlob.type || '').toLowerCase();
  const isVideo = mimeType.startsWith('video/');
  const isAnimatedImage = mimeType === 'image/gif' || mimeType === 'image/webp' || mimeType === 'image/apng';
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const encodeStepsFor = (isStatic) => spec.scaleLadder.length
    * (isStatic ? 1 : spec.fpsLadder.length)
    * spec.qualityLadder.length;

  throwIfAborted(options.cancelSignal);
  let treatedAsStatic = !isVideo && !isAnimatedImage;
  let baseDecoded = null;
  let decodeSteps = SINGLE_DECODE_STEP;
  if (isVideo) {
    baseDecoded = await decodeVideoFrames(sourceBlob, spec, {
      fps: spec.fpsLadder[0],
      scaleFactor: spec.scaleLadder[0],
      fitMode: options.fitMode,
      startSec: options.startSec,
      durationSec: options.durationSec,
      cancelSignal: options.cancelSignal,
      onFrame: onProgress
        ? (done, frameCount) => onProgress(done, frameCount + encodeStepsFor(frameCount <= 1))
        : null
    });
    decodeSteps = Math.max(SINGLE_DECODE_STEP, baseDecoded.frames.length);
  } else if (isAnimatedImage) {
    baseDecoded = await decodeAnimatedImageFrames(
      sourceBlob,
      mimeType,
      spec,
      spec.fpsLadder[0],
      spec.scaleLadder[0],
      options.fitMode,
      options.cancelSignal
    );
    if (!baseDecoded) {
      treatedAsStatic = true;
      baseDecoded = await decodeStaticImageFrame(sourceBlob, spec, spec.scaleLadder[0], options.fitMode, options.cancelSignal);
    }
  } else {
    baseDecoded = await decodeStaticImageFrame(sourceBlob, spec, spec.scaleLadder[0], options.fitMode, options.cancelSignal);
  }

  if (!baseDecoded || baseDecoded.frames.length <= 1) {
    treatedAsStatic = true;
  }

  let bestResult = null;
  const fpsCandidates = treatedAsStatic ? [spec.fpsLadder[0]] : spec.fpsLadder;
  const totalSteps = decodeSteps + encodeStepsFor(treatedAsStatic);
  let completedSteps = decodeSteps;
  if (onProgress && !isVideo) {
    onProgress(completedSteps, totalSteps);
  }

  for (const scaleFactor of spec.scaleLadder) {
    const scaledBase = downscaleDecodedFrames(baseDecoded, scaleFactor / spec.scaleLadder[0]);
    let previousFrameCount = -1;
    for (const fps of fpsCandidates) {
      throwIfAborted(options.cancelSignal);
      const decoded = fps < spec.fpsLadder[0]
        ? subsampleDecodedFrames(scaledBase, fps)
        : scaledBase;
      if (decoded.frames.length === previousFrameCount) {
        // Identical frame set to the previous step: re-encoding cannot change the size.
        completedSteps += spec.qualityLadder.length;
        if (onProgress) {
          onProgress(completedSteps, totalSteps);
        }
        continue;
      }
      previousFrameCount = decoded.frames.length;

      for (const quality of spec.qualityLadder) {
        throwIfAborted(options.cancelSignal);
        const bytes = await encodeFramesForPreset(
          decoded.frames,
          decoded.width,
          decoded.height,
          spec,
          quality,
          options.cancelSignal
        );
        completedSteps += 1;
        if (onProgress) {
          onProgress(completedSteps, totalSteps);
        }
        const candidate = {
          blob: new Blob([bytes], { type: spec.mimeType }),
          bytes,
          ext: spec.ext,
          mimeType: spec.mimeType,
          width: decoded.width,
          height: decoded.height,
          frameCount: decoded.frames.length,
          durationSec: decoded.durationSec,
          underLimit: bytes.length <= spec.maxBytes,
          presetId: spec.id
        };
        if (!bestResult || candidate.bytes.length < bestResult.bytes.length) {
          bestResult = candidate;
        }
        if (candidate.underLimit) {
          return candidate;
        }
      }
    }
  }

  return bestResult;
}

/**
 * Generates a 96x96 PNG tray icon for WhatsApp sticker packs from a media Blob.
 * @param {Blob} sourceBlob
 * @param {string} [mimeType='']
 * @returns {Promise<Uint8Array>}
 */
export async function renderWhatsAppTrayIcon(sourceBlob, mimeType = '') {
  const size = LIMITS.WHATSAPP_TRAY_ICON_PX;
  const resolvedMime = (mimeType || sourceBlob.type || '').toLowerCase();
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  if (resolvedMime.startsWith('video/')) {
    const { video, dispose } = await loadVideoFromBlob(sourceBlob);
    try {
      const ratio = Math.min(size / Math.max(1, video.videoWidth), size / Math.max(1, video.videoHeight));
      const drawW = Math.max(1, Math.round(video.videoWidth * ratio));
      const drawH = Math.max(1, Math.round(video.videoHeight * ratio));
      ctx.drawImage(video, Math.floor((size - drawW) / 2), Math.floor((size - drawH) / 2), drawW, drawH);
    } finally {
      dispose();
    }
  } else {
    const img = await loadImageFromBlob(sourceBlob);
    const natW = Math.max(1, img.naturalWidth || img.width);
    const natH = Math.max(1, img.naturalHeight || img.height);
    const ratio = Math.min(size / natW, size / natH);
    const drawW = Math.max(1, Math.round(natW * ratio));
    const drawH = Math.max(1, Math.round(natH * ratio));
    ctx.drawImage(img, Math.floor((size - drawW) / 2), Math.floor((size - drawH) / 2), drawW, drawH);
  }

  return canvasToBytes(canvas, 'image/png');
}

/**
 * Fetches a media URL and converts it using the requested animated export preset.
 * @param {{ targetUrl: string, presetId: string, startSec?: number, durationSec?: number, cancelSignal?: AbortSignal }} options
 * @returns {Promise<{ blob: Blob, bytes: Uint8Array, ext: string, mimeType: string, width: number, height: number, frameCount: number, durationSec: number, underLimit: boolean, presetId: string, sourceBlob: Blob }>}
 */
export async function convertUrlToAnimatedBlob(options) {
  const buffer = await fetchWithManagedTimeout(options.targetUrl, {
    responseMode: 'buffer',
    cancelSignal: options.cancelSignal,
    byteTracker: options.byteTracker
  });
  const mimeType = inferMimeTypeFromUrl(options.targetUrl, options.mimeType);
  const sourceBlob = new Blob([buffer], { type: mimeType });
  const result = await convertSourceBlobToAnimated(sourceBlob, options.presetId, {
    mimeType,
    fitMode: options.fitMode,
    startSec: options.startSec,
    durationSec: options.durationSec,
    cancelSignal: options.cancelSignal,
    onProgress: options.onProgress
  });
  return { ...result, sourceBlob };
}
