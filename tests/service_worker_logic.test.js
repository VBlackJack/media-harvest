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

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { BADGE_CONFIG, DOWNLOAD_ERROR_CODES, DOWNLOAD_STATES, FILENAME_TEMPLATES, LIMITS, LIVE_RECORD_END_REASONS, MESSAGE_TYPES, MSE_CONSTANTS, NATIVE_HOST, STORAGE_KEYS } from '../src/config/constants.js';
import { buildAnimatedExportPayload } from '../src/popup/popup_helpers.js';
import { buildStickerPackMseSubId } from '../src/shared/sticker_pack_rules.js';

const prevChrome = globalThis.chrome;
const prevFetch = globalThis.fetch;

const sessionStore = new Map();
const syncStore = new Map();
const localStore = new Map();
const messageHandlers = [];
const headersReceivedHandlers = [];
const beforeRequestHandlers = [];
const tabRemovedHandlers = [];
// When set, a session.set call whose entries make this predicate true rejects like a full quota.
let sessionSetFailure = null;
const downloadChangedHandlers = [];
const downloadErasedHandlers = [];
const downloads = [];
const cancelledDownloads = [];
const offscreenMessages = [];
const offscreenCallLog = [];
const createDocumentArgs = [];
let downloadSearchState = 'complete';
let badgeText = '';
let badgeColor = '';
const badgeHistory = [];
let offscreenExists = false;
let offscreenResponder = async () => ({
  ok: true,
  blobUrl: 'blob:chrome-extension://id/1',
  outputExtension: 'mp4'
});

const dnrUpdates = [];
// Live session rules, kept in step with updateSessionRules like the browser does.
const dnrLiveRules = new Map();
const tabMessages = [];
// Download state messages are kept apart, so tabMessages only lists the requests sent to page scripts.
const tabStateMessages = [];
const nativeMessages = [];
const runtimeBroadcasts = [];
const nativePorts = [];
const scriptInjections = [];
const defaultNativeResponder = async (msg) => {
  if (msg && msg.action === 'ping') {
    return { ok: true, hostVersion: '1.3.0', ytDlpVersion: '2026.01.01', ffmpegAvailable: true };
  }
  return { ok: true, outputDir: 'C:\\Users\\Test\\Downloads\\MediaHarvest' };
};
let nativeResponder = defaultNativeResponder;

globalThis.chrome = {
  action: {
    setBadgeBackgroundColor: async ({ color }) => {
      badgeColor = color;
    },
    setBadgeText: async ({ text }) => {
      badgeText = text;
      badgeHistory.push({ color: badgeColor, text });
    }
  },
  storage: {
    session: {
      get: async (key) => {
        if (typeof key === 'string') {
          return sessionStore.has(key) ? { [key]: sessionStore.get(key) } : {};
        }
        const out = {};
        for (const [k, v] of sessionStore.entries()) {
          out[k] = v;
        }
        return out;
      },
      set: async (entries) => {
        if (sessionSetFailure && sessionSetFailure(entries)) {
          throw new Error('QUOTA_BYTES quota exceeded');
        }
        for (const [k, v] of Object.entries(entries)) {
          sessionStore.set(k, v);
        }
      },
      remove: async (keys) => {
        for (const key of [keys].flat()) {
          sessionStore.delete(key);
        }
      }
    },
    sync: {
      get: async (key) => (syncStore.has(key) ? { [key]: syncStore.get(key) } : {}),
      set: async (entries) => {
        for (const [k, v] of Object.entries(entries)) {
          syncStore.set(k, v);
        }
      }
    },
    local: {
      get: async (key) => (localStore.has(key) ? { [key]: localStore.get(key) } : {}),
      set: async (entries) => {
        for (const [k, v] of Object.entries(entries)) {
          localStore.set(k, v);
        }
      },
      remove: async (key) => {
        localStore.delete(key);
      }
    }
  },
  webRequest: {
    onHeadersReceived: { addListener: (fn) => headersReceivedHandlers.push(fn) },
    onBeforeRequest: { addListener: (fn) => beforeRequestHandlers.push(fn) }
  },
  tabs: {
    onUpdated: { addListener: () => {} },
    onRemoved: { addListener: (fn) => tabRemovedHandlers.push(fn) },
    sendMessage: async (tabId, msg, opts) => {
      if (msg.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED) {
        tabStateMessages.push({ tabId, msg });
        return undefined;
      }
      tabMessages.push({ tabId, msg, opts });
      return { ok: true, blobUrl: 'blob:chrome-extension://id/mse1', outputExtension: 'mp4' };
    }
  },
  declarativeNetRequest: {
    updateSessionRules: async (update) => {
      dnrUpdates.push(update);
      // Atomic like the browser: removals first, then the additions; a duplicate id rejects the whole call.
      const remaining = new Set(dnrLiveRules.keys());
      for (const id of update.removeRuleIds || []) {
        remaining.delete(id);
      }
      for (const rule of update.addRules || []) {
        if (remaining.has(rule.id)) {
          throw new Error(`Rule with id ${rule.id} does not have a unique ID.`);
        }
        remaining.add(rule.id);
      }
      for (const id of update.removeRuleIds || []) {
        dnrLiveRules.delete(id);
      }
      for (const rule of update.addRules || []) {
        dnrLiveRules.set(rule.id, structuredClone(rule));
      }
    },
    getSessionRules: async () => [...dnrLiveRules.values()].map((rule) => structuredClone(rule))
  },
  scripting: {
    executeScript: async (injection) => scriptInjections.push(injection) && [{
      result: {
        pageTitle: 'Sample Page',
        pageUrl: 'https://example.com/watch',
        hasBlobVideo: false,
        videoElements: [],
        items: [
          {
            url: 'https://example.com/clip.mp4',
            type: 'video',
            ext: 'mp4',
            source: 'dom',
            title: 'Sample Video'
          }
        ]
      }
    }]
  },
  downloads: {
    download: async (opts) => {
      const id = downloads.length + 1;
      downloads.push({ id, ...opts });
      return id;
    },
    cancel: async (id) => {
      cancelledDownloads.push(id);
    },
    search: async ({ id }) => [{ id, state: downloadSearchState }],
    onChanged: {
      addListener: (fn) => downloadChangedHandlers.push(fn)
    },
    onErased: {
      addListener: (fn) => downloadErasedHandlers.push(fn)
    }
  },
  runtime: {
    id: 'test-ext-id',
    // Chrome-like: the extension origin host equals runtime.id.
    getURL: (rel) => `chrome-extension://test-ext-id/${rel}`,
    getContexts: async () => (offscreenCallLog.push('getContexts'), offscreenExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
    sendMessage: async (msg) => {
      if (msg && msg.target === 'offscreen') {
        offscreenMessages.push(msg);
        offscreenCallLog.push(`sendMessage:${msg.type}`);
        return offscreenResponder(msg);
      }
      runtimeBroadcasts.push(msg);
      return { ok: true };
    },
    sendNativeMessage: async (hostName, msg) => {
      nativeMessages.push({ hostName, msg });
      return nativeResponder(msg);
    },
    onMessage: {
      addListener: (fn) => messageHandlers.push(fn)
    }
  },
  offscreen: {
    Reason: { BLOBS: 'BLOBS' },
    createDocument: async (args) => {
      offscreenCallLog.push('createDocument');
      createDocumentArgs.push(args);
      offscreenExists = true;
    },
    closeDocument: async () => {
      offscreenExists = false;
    }
  }
};

await import('../src/background/service_worker.js');
await new Promise((resolve) => setTimeout(resolve, 0));
const trackedSinceAtStart = localStore.get(STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE);
const { startTrackingPrivateDownloads } = await import('../src/background/download_history.js');
const { cancelCompanionDownload, resetCompanionStatusCache } = await import('../src/background/companion_client.js');

function dispatchRuntimeMessage(message, sender = {}) {
  return new Promise((resolve) => {
    let responded = false;
    const sendResponse = (resp) => {
      if (!responded) {
        responded = true;
        resolve(resp);
      }
    };
    for (const handler of messageHandlers) {
      const isAsync = handler(message, sender, sendResponse);
      if (!isAsync && responded) {
        return;
      }
    }
  });
}

beforeEach(() => {
  sessionSetFailure = null;
  sessionStore.clear();
  syncStore.clear();
  downloads.length = 0;
  cancelledDownloads.length = 0;
  tabStateMessages.length = 0;
  localStore.delete(STORAGE_KEYS.DOWNLOAD_HISTORY);
  offscreenMessages.length = 0;
  offscreenCallLog.length = 0;
  createDocumentArgs.length = 0;
  runtimeBroadcasts.length = 0;
  nativePorts.length = 0;
  delete globalThis.chrome.runtime.connectNative;
  nativeResponder = defaultNativeResponder;
  resetCompanionStatusCache();
  badgeText = '';
  downloadSearchState = 'complete';
  offscreenExists = false;
  offscreenResponder = async () => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/1',
    outputExtension: 'mp4'
  });
  globalThis.fetch = prevFetch;
});

after(() => {
  globalThis.chrome = prevChrome;
  globalThis.fetch = prevFetch;
});

test('service_worker GET_MEDIA_FOR_TAB applies filenameTemplate and updates badge', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, {
    filenameTemplate: FILENAME_TEMPLATES.HOST_STEM
  });

  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
    tabId: 42,
    tabUrl: 'https://www.example.com/watch'
  });

  assert.equal(resp.ok, true);
  assert.equal(resp.items.length, 1);
  assert.equal(resp.items[0].suggestedFilename, 'example.com_clip.mp4');
  assert.equal(badgeText, '1');
});

test('service_worker INSPECT_HLS lists the variant of a live SegmentTemplate @duration manifest', async () => {
  const availabilityStart = new Date(Date.now() - 100000).toISOString();
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.mpd')) {
      return {
        ok: true,
        status: 200,
        text: async () => `
          <MPD type="dynamic" availabilityStartTime="${availabilityStart}">
            <Period>
              <AdaptationSet mimeType="video/mp4">
                <Representation id="hd" bandwidth="2000000" width="1280" height="720">
                  <SegmentTemplate timescale="1" duration="2" initialization="init.mp4" media="seg-$Number$.m4s"/>
                </Representation>
              </AdaptationSet>
            </Period>
          </MPD>`
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const inspectResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.INSPECT_HLS,
    url: 'https://cdn.example.com/live/manifest.mpd'
  });
  assert.equal(inspectResp.ok, true);
  assert.equal(inspectResp.streamFormat, 'dash');
  assert.equal(inspectResp.isDynamic, true);
  assert.equal(inspectResp.variants.length, 1);
  assert.equal(inspectResp.variants[0].resolution, '1280x720');
  assert.equal('segments' in inspectResp.variants[0], false);
  assert.ok(inspectResp.variants[0].segmentCount > 0);
  assert.equal('segments' in inspectResp, false);
});

test('service_worker INSPECT_HLS parses DASH .mpd manifests and CANCEL_DOWNLOAD aborts active stream build', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('.mpd')) {
      return {
        ok: true,
        status: 200,
        text: async () => `
          <MPD type="static" mediaPresentationDuration="PT10S">
            <Period>
              <AdaptationSet mimeType="video/mp4">
                <SegmentTemplate timescale="1" duration="5" initialization="init.mp4" media="seg-$Number$.m4s" startNumber="1"/>
                <Representation id="hd" bandwidth="2000000" width="1280" height="720"/>
              </AdaptationSet>
            </Period>
          </MPD>`
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const inspectResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.INSPECT_HLS,
    url: 'https://cdn.example.com/vod/manifest.mpd'
  });
  assert.equal(inspectResp.ok, true);
  assert.equal(inspectResp.streamFormat, 'dash');
  assert.equal(inspectResp.variants.length, 1);
  assert.equal(inspectResp.variants[0].resolution, '1280x720');
  assert.equal(inspectResp.totalDurationSec, 10);

  let releaseBuild;
  offscreenResponder = (msg) => {
    if (msg.type === MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB) {
      return new Promise((resolve) => {
        releaseBuild = resolve;
      });
    }
    if (msg.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD && releaseBuild) {
      releaseBuild({ ok: false, error: 'DOWNLOAD_CANCELLED' });
    }
    return Promise.resolve({ ok: true });
  };

  const downloadPromise = dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/vod/manifest.mpd',
      playlistUrl: 'https://cdn.example.com/vod/manifest.mpd#dash-video-hd',
      isStream: true,
      filename: 'video.mp4',
      requestId: 'req-cancel-test'
    }
  });

  await new Promise((resolve) => setTimeout(resolve, 15));
  const activeResp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_ACTIVE_BUILDS });
  assert.equal(activeResp.ok, true);
  assert.equal(activeResp.builds.length, 1);
  assert.equal(activeResp.builds[0].requestId, 'req-cancel-test');
  assert.equal(activeResp.builds[0].url, 'https://cdn.example.com/vod/manifest.mpd');

  const cancelResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.CANCEL_DOWNLOAD,
    requestId: 'req-cancel-test'
  });
  assert.equal(cancelResp.ok, true);

  const downloadResp = await downloadPromise;
  assert.equal(downloadResp.ok, false);
  assert.equal(downloadResp.error, 'DOWNLOAD_CANCELLED');
  assert.ok(
    offscreenMessages.some(
      (m) => m.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD && m.requestId === 'req-cancel-test'
    )
  );
});

test('service_worker handles DOWNLOAD_TWEET_VIDEO, CLEAR_MEDIA_FOR_TAB, and downloads.onChanged blob cleanup', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { promptSaveAs: true });
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}77`, [
    {
      url: 'https://video.twimg.com/ext_tw_video/987654321/pu/vid/720x1280/clip.mp4',
      type: 'video',
      ext: 'mp4',
      isStream: false
    }
  ]);

  const tweetResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
      payload: {
        mediaId: '987654321',
        authorHandle: 'creator',
        tweetId: '555666'
      }
    },
    { tab: { id: 77, url: 'https://x.com/creator/status/555666' } }
  );
  assert.equal(tweetResp.ok, true);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, 'creator_555666.mp4');
  assert.equal(downloads[0].saveAs, true);

  const clearResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB,
    tabId: 77
  });
  assert.equal(clearResp.ok, true);
  assert.equal(sessionStore.has(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}77`), false);

  downloadSearchState = 'in_progress';
  const streamResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/hls/master.m3u8',
      playlistUrl: 'https://cdn.example.com/hls/master.m3u8',
      isStream: true,
      filename: 'stream.mp4'
    }
  });
  assert.equal(streamResp.ok, true);
  const blobKey = `${STORAGE_KEYS.DOWNLOAD_BLOB_PREFIX}${streamResp.downloadId}`;
  assert.equal(sessionStore.get(blobKey), 'blob:chrome-extension://id/1');

  assert.equal(downloadChangedHandlers.length > 0, true);
  for (const listener of downloadChangedHandlers) {
    listener({ id: streamResp.downloadId, state: { current: 'complete' } });
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sessionStore.has(blobKey), false);
  assert.ok(
    offscreenMessages.some(
      (m) => m.type === MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB && m.blobUrl === 'blob:chrome-extension://id/1'
    )
  );
});

test('service_worker propagates HLS subtitles and live flag, downloads HLS subtitles, and preserves folder templates', async () => {
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key.endsWith('master_live.m3u8')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="fr",NAME="French",DEFAULT=YES,URI="subs/fr.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,SUBTITLES="subs"',
          'live_variant.m3u8'
        ].join('\n')
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => ['#EXTM3U', '#EXTINF:2.0,', 'seg1.ts'].join('\n')
    };
  };

  const inspectResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.INSPECT_HLS,
    url: 'https://cdn.example.com/hls/master_live.m3u8'
  });
  assert.equal(inspectResp.ok, true);
  assert.equal(inspectResp.isDynamic, true);
  assert.equal(inspectResp.subtitles.length, 1);
  assert.equal(inspectResp.subtitles[0].url, 'https://cdn.example.com/hls/subs/fr.m3u8');

  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { filenameTemplate: FILENAME_TEMPLATES.HOST_FOLDER });
  offscreenResponder = async () => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/sub1',
    outputExtension: 'vtt'
  });

  const subDlResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: {
      subtitleUrl: 'https://cdn.example.com/hls/subs/fr.m3u8',
      filename: 'example.com/clip_subtitles',
      allowFolders: true
    }
  });
  assert.equal(subDlResp.ok, true);
  assert.equal(downloads[0].filename, 'example.com/clip_subtitles.vtt');
  assert.ok(
    offscreenMessages.some(
      (m) => m.type === MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB && m.subtitleUrl === 'https://cdn.example.com/hls/subs/fr.m3u8'
    )
  );
});

test('service_worker INSPECT_HLS sends a segment count instead of the segment list of an HLS media playlist', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:4',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXTINF:4.0,',
      'seg0.ts',
      '#EXTINF:4.0,',
      'seg1.ts',
      '#EXTINF:4.0,',
      'seg2.ts',
      '#EXT-X-ENDLIST'
    ].join('\n')
  });
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.INSPECT_HLS,
    url: 'https://cdn.example.com/hls/media.m3u8'
  });
  assert.equal(resp.ok, true);
  assert.equal(resp.streamFormat, 'hls');
  assert.equal('segments' in resp, false);
  assert.equal(resp.segmentCount, 3);
});

test('service_worker keeps the last dot-suffix of extension-less download stems and strips real media extensions', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { filenameTemplate: FILENAME_TEMPLATES.HOST_STEM });
  offscreenResponder = async () => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/sub-stem',
    outputExtension: 'vtt'
  });
  const cases = [
    ['Mr. Bean at the beach', 'Mr._Bean_at_the_beach.vtt'],
    ['example.com_clip', 'example.com_clip.vtt'],
    ['Stickers v1.2', 'Stickers_v1.2.vtt'],
    ['clip.mp4', 'clip.vtt'],
    ['CLIP.MP4', 'CLIP.vtt']
  ];
  for (const [filename, expected] of cases) {
    downloads.length = 0;
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
      payload: { subtitleUrl: 'https://cdn.example.com/hls/subs/fr.m3u8', filename }
    });
    assert.equal(resp.ok, true, filename);
    assert.equal(downloads[0].filename, expected, filename);
  }
});

test('service_worker strips the MIME-derived extension of a suggested filename even when it is not a known media extension', async () => {
  const cases = [
    ['My_clip.bmp', 'png', 'My_clip.png'],
    ['My_clip.xicon', 'png', 'My_clip.png'],
    ['My_clip.apng', 'png', 'My_clip.png'],
    ['My_clip.heic', 'jpg', 'My_clip.jpg'],
    ['Mr. Bean at the beach.mp4', 'jpg', 'Mr._Bean_at_the_beach.jpg']
  ];
  for (const [filename, outExt, expected] of cases) {
    downloads.length = 0;
    offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/suggested', outputExtension: outExt });
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/media/source', filename, convertTo: outExt }
    });
    assert.equal(resp.ok, true, filename);
    assert.equal(downloads[0].filename, expected, filename);
  }
});

test('service_worker handles MSE capture/export, DOWNLOAD_SITE_VIDEO, DNR Referer rules, and Native Companion', async () => {
  dnrUpdates.length = 0;
  tabMessages.length = 0;
  nativeMessages.length = 0;

  for (const handler of messageHandlers) {
    handler(
      {
        type: MESSAGE_TYPES.MSE_STREAM_UPDATED,
        stream: {
          mseId: 'mse_55',
          url: 'mse://mse_55',
          mimeType: 'video/mp4',
          videoMime: 'video/mp4',
          audioMime: 'audio/mp4',
          totalBytes: 120000,
          duration: 15,
          title: 'Social Clip',
          pageUrl: 'https://www.instagram.com/reel/abc'
        }
      },
      { tab: { id: 88 }, frameId: 2 },
      () => {}
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 20));

  const tabMediaResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
    tabId: 88,
    tabUrl: 'https://www.instagram.com/reel/abc'
  });
  assert.equal(tabMediaResp.ok, true);
  assert.ok(tabMediaResp.items.some((item) => item.isMse && item.mseId === 'mse_55'));
  // The listing probes the frame that announced the stream; the mock answers without ids (unknown).
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.type, MESSAGE_TYPES.MSE_LIST_STREAMS);
  assert.deepEqual(tabMessages[0].opts, { frameId: 2 });
  tabMessages.length = 0;

  const siteResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_req_1',
        siteId: 'instagram',
        title: 'Instagram Reel Title',
        pageUrl: 'https://www.instagram.com/reel/abc'
      }
    },
    { tab: { id: 88, url: 'https://www.instagram.com/reel/abc' } }
  );
  assert.equal(siteResp.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].tabId, 88);
  assert.equal(tabMessages[0].msg.type, MESSAGE_TYPES.EXPORT_MSE_STREAM);
  assert.equal(tabMessages[0].msg.mseId, 'mse_55');
  assert.equal(tabMessages[0].opts.frameId, 2);

  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.INSPECT_HLS,
    url: 'https://cdn-protected.example.org/hls/master.m3u8',
    referer: 'https://player.example.com/watch/123'
  }).catch(() => {});
  assert.ok(dnrUpdates.some((u) => Array.isArray(u.addRules) && u.addRules[0].action.requestHeaders[0].value === 'https://player.example.com/watch/123'));
  assert.ok(dnrUpdates.some((u) => Array.isArray(u.removeRuleIds) && u.removeRuleIds.length === 1 && !u.addRules));

  const pingResp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CHECK_COMPANION });
  assert.equal(pingResp.ok, true);
  assert.equal(pingResp.available, true);
  assert.equal(pingResp.ytDlpVersion, '2026.01.01');

  const dlCompanionResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION,
    payload: {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      referer: 'https://www.youtube.com/'
    }
  });
  assert.equal(dlCompanionResp.ok, true);
  assert.equal(nativeMessages[1].msg.action, 'download');
});

test('service_worker applies same-origin/CDN DNR rules, correlates multi-video blobUrl, and streams connectNative progress', async () => {
  dnrUpdates.length = 0;
  tabMessages.length = 0;
  runtimeBroadcasts.length = 0;

  // Same-origin HLS request must still install an initiator-scoped *://*/* DNR rule
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.INSPECT_HLS,
    url: 'https://player.example.com/cdn/master.m3u8',
    referer: 'https://player.example.com/watch/1'
  }).catch(() => {});

  const addEntry = dnrUpdates.find((u) => Array.isArray(u.addRules));
  assert.ok(addEntry);
  assert.equal(addEntry.addRules[0].condition.urlFilter, '*://*/*');
  assert.deepEqual(addEntry.addRules[0].condition.initiatorDomains, ['test-ext-id']);
  // The rule is scoped to the target host, its parent domain and the referer host only
  assert.deepEqual(
    [...addEntry.addRules[0].condition.requestDomains].sort(),
    ['example.com', 'player.example.com']
  );

  // Multi-video feed correlation via blobUrl must pick matching MSE item over unrelated network MP4 or larger MSE item
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}91`, [
    {
      url: 'https://cdn.instagram.com/unrelated_large.mp4',
      type: 'video',
      ext: 'mp4',
      sizeBytes: 900000
    }
  ]);
  for (const handler of messageHandlers) {
    handler(
      {
        type: MESSAGE_TYPES.MSE_STREAM_UPDATED,
        stream: {
          mseId: 'mse_first',
          url: 'mse://mse_first',
          blobUrl: 'blob:https://www.instagram.com/vid-1',
          mimeType: 'video/mp4',
          totalBytes: 500000,
          pageUrl: 'https://www.instagram.com/'
        }
      },
      { tab: { id: 91 }, frameId: 0 },
      () => {}
    );
    handler(
      {
        type: MESSAGE_TYPES.MSE_STREAM_UPDATED,
        stream: {
          mseId: 'mse_second',
          url: 'mse://mse_second',
          blobUrl: 'blob:https://www.instagram.com/vid-2',
          mimeType: 'video/mp4',
          totalBytes: 120000,
          pageUrl: 'https://www.instagram.com/'
        }
      },
      { tab: { id: 91 }, frameId: 3 },
      () => {}
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 25));

  const siteResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_req_blob',
        siteId: 'instagram',
        pageUrl: 'https://www.instagram.com/',
        blobUrl: 'blob:https://www.instagram.com/vid-2'
      }
    },
    { tab: { id: 91, url: 'https://www.instagram.com/' } }
  );
  assert.equal(siteResp.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.mseId, 'mse_second');
  assert.equal(tabMessages[0].opts.frameId, 3);

  // connectNative streaming progress + enableCompanionCookies flag
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { enableCompanionCookies: true });
  globalThis.chrome.runtime.connectNative = (hostName) => {
    const messageListeners = [];
    const disconnectListeners = [];
    const posted = [];
    const port = {
      hostName,
      posted,
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
      disconnect: () => {},
      postMessage: (msg) => {
        posted.push(msg);
        queueMicrotask(() => {
          for (const fn of messageListeners) {
            fn({ event: 'progress', percent: 45 });
            fn({ event: 'done', ok: true, outputDir: 'C:\\Downloads\\MediaHarvest' });
          }
        });
      }
    };
    nativePorts.push(port);
    return port;
  };

  const dlStreamResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION,
    payload: {
      url: 'https://vimeo.com/123456',
      referer: 'https://vimeo.com/'
    }
  });
  assert.equal(dlStreamResp.ok, true);
  assert.equal(nativePorts.length, 1);
  assert.equal(nativePorts[0].posted[0].cookiesBrowser, 'chrome');
  assert.equal(nativePorts[0].posted[0].streamProgress, true);
  assert.ok(runtimeBroadcasts.some((m) => m.type === MESSAGE_TYPES.COMPANION_PROGRESS && m.percent === 45));

  // Image conversion via OFFSCREEN_CONVERT_IMAGE routes offscreen blob to chrome.downloads.download
  const prevOffscreenResponder = offscreenResponder;
  offscreenResponder = async (msg) => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/conv-png',
    outputExtension: msg.targetFormat || 'png'
  });
  try {
    const convResp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: {
        url: 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E',
        convertTo: 'png',
        width: 48,
        height: 48,
        filename: 'logo.png',
        requestId: 'req_conv_svg_1'
      }
    });
    assert.equal(convResp.ok, true);
    assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_CONVERT_IMAGE && m.targetFormat === 'png'));
    assert.ok(downloads.some((d) => d.url === 'blob:chrome-extension://id/conv-png' && d.filename === 'logo.png'));
  } finally {
    offscreenResponder = prevOffscreenResponder;
  }

  // Live HLS DVR recording dispatches OFFSCREEN_RECORD_HLS_LIVE and STOP_LIVE_RECORD forwards stop signal
  offscreenMessages.length = 0;
  const liveResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/live/stream.m3u8',
      playlistUrl: 'https://cdn.example.com/live/720.m3u8',
      isStream: true,
      recordLive: true,
      filename: 'live_show.mp4',
      requestId: 'req_live_1'
    }
  });
  assert.equal(liveResp.ok, true);
  assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE && m.requestId === 'req_live_1'));

  const stopResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.STOP_LIVE_RECORD,
    requestId: 'req_live_1'
  });
  assert.equal(stopResp.ok, true);
  assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD && m.requestId === 'req_live_1'));

  // Live DVR recording updates badge to red REC while active and restores count after completion
  badgeHistory.length = 0;
  downloads.length = 0;
  offscreenMessages.length = 0;
  let releaseLiveBuild;
  offscreenResponder = (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.OFFSCREEN_RECORD_HLS_LIVE) {
      return new Promise((resolve) => {
        releaseLiveBuild = resolve;
      });
    }
    return Promise.resolve({ ok: true });
  };
  const liveBadgePromise = dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/live/channel.m3u8',
      playlistUrl: 'https://cdn.example.com/live/720.m3u8',
      isStream: true,
      recordLive: true,
      tabId: 12,
      filename: 'channel.mp4',
      requestId: 'req_live_badge'
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(badgeHistory.some((b) => b.text === BADGE_CONFIG.REC_TEXT && b.color === BADGE_CONFIG.REC_COLOR));
  releaseLiveBuild({ ok: true, blobUrl: 'blob:chrome-extension://id/live-badge', outputExtension: 'mp4' });
  const liveBadgeResp = await liveBadgePromise;
  assert.equal(liveBadgeResp.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(badgeColor, BADGE_CONFIG.BACKGROUND_COLOR);
  assert.notEqual(badgeText, BADGE_CONFIG.REC_TEXT);

  // EXPORT_BATCH_ZIP invokes OFFSCREEN_BUILD_ZIP_BLOB and downloads archive.zip
  offscreenResponder = async () => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/batch-zip-1',
    outputExtension: 'zip'
  });
  const zipResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_BATCH_ZIP,
    payload: {
      items: [{ url: 'https://cdn.example.com/a.jpg', filename: 'a.jpg', ext: 'jpg' }],
      filename: 'gallery',
      referer: 'https://example.com/',
      requestId: 'req_zip_1'
    }
  });
  assert.equal(zipResp.ok, true);
  assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_BUILD_ZIP_BLOB && m.requestId === 'req_zip_1'));
  assert.ok(downloads.some((d) => d.filename === 'gallery.zip'));

  // START_TAB_CAPTURE requests chrome.tabCapture streamId, marks REC badge, exposes GET_ACTIVE_BUILDS, and STOP_TAB_CAPTURE stops it
  badgeHistory.length = 0;
  downloads.length = 0;
  offscreenMessages.length = 0;
  let capturedStreamTargetTab = null;
  let releaseTabCap;
  globalThis.chrome.tabCapture = {
    getMediaStreamId: async ({ targetTabId }) => {
      capturedStreamTargetTab = targetTabId;
      return 'stream_id_tab_44';
    }
  };
  offscreenResponder = (msg) => {
    if (msg && msg.type === MESSAGE_TYPES.OFFSCREEN_START_TAB_CAPTURE) {
      return new Promise((resolve) => {
        releaseTabCap = resolve;
      });
    }
    return Promise.resolve({ ok: true });
  };
  const capPromise = dispatchRuntimeMessage({
    type: MESSAGE_TYPES.START_TAB_CAPTURE,
    payload: {
      tabId: 44,
      tabUrl: 'https://example.com/watch',
      title: 'Live Broadcast',
      requestId: 'req_tabcap_1'
    }
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(capturedStreamTargetTab, 44);
  assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_START_TAB_CAPTURE && m.streamId === 'stream_id_tab_44'));
  assert.ok(badgeHistory.some((b) => b.text === BADGE_CONFIG.REC_TEXT && b.color === BADGE_CONFIG.REC_COLOR));

  const buildsSnap = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_ACTIVE_BUILDS });
  assert.equal(buildsSnap.ok, true);
  assert.ok(buildsSnap.builds.some((b) => b.requestId === 'req_tabcap_1' && b.isTabCapture === true));

  const stopCapResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.STOP_TAB_CAPTURE,
    requestId: 'req_tabcap_1'
  });
  assert.equal(stopCapResp.ok, true);
  assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_STOP_TAB_CAPTURE && m.requestId === 'req_tabcap_1'));

  releaseTabCap({ ok: true, blobUrl: 'blob:chrome-extension://id/tab-cap-1', outputExtension: 'webm' });
  const capDoneResp = await capPromise;
  assert.equal(capDoneResp.ok, true);
  assert.ok(downloads.some((d) => d.filename === 'Live_Broadcast.webm'));
  delete globalThis.chrome.tabCapture;
});

test('service_worker DOWNLOAD_SITE_VIDEO prefers matching muxed stream or companion audio over split video-only URLs', async () => {
  offscreenMessages.length = 0;

  // Case 1: Reddit DASH_720.mp4 video-only directVideoUrl with matching HLSPlaylist.m3u8 in tab network media
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}101`, [
    {
      url: 'https://v.redd.it/xyz123/DASH_720.mp4?source=fallback',
      type: 'video',
      ext: 'mp4',
      isStream: false
    },
    {
      url: 'https://v.redd.it/xyz123/HLSPlaylist.m3u8?a=1',
      type: 'stream',
      ext: 'mp4',
      isStream: true
    }
  ]);

  const respStream = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_reddit_stream',
        siteId: 'reddit',
        pageUrl: 'https://www.reddit.com/r/videos/comments/xyz123/',
        directVideoUrl: 'https://v.redd.it/xyz123/DASH_720.mp4?source=fallback'
      }
    },
    { tab: { id: 101, url: 'https://www.reddit.com/r/videos/comments/xyz123/' } }
  );
  assert.equal(respStream.ok, true);
  const streamBuildMsg = offscreenMessages.find((m) => m.requestId === 'site_reddit_stream');
  assert.ok(streamBuildMsg);
  assert.equal(streamBuildMsg.playlistUrl, 'https://v.redd.it/xyz123/HLSPlaylist.m3u8?a=1');

  // Case 2: Split DASH_720.mp4 + DASH_AUDIO_128.mp4 without manifest pairs progressiveMux cleanly
  offscreenMessages.length = 0;
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}102`, [
    {
      url: 'https://v.redd.it/abc456/DASH_720.mp4',
      type: 'video',
      ext: 'mp4',
      isStream: false
    },
    {
      url: 'https://v.redd.it/abc456/DASH_AUDIO_128.mp4',
      type: 'audio',
      ext: 'mp4',
      isStream: false
    }
  ]);

  const respPaired = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_reddit_paired',
        siteId: 'reddit',
        pageUrl: 'https://www.reddit.com/r/videos/comments/abc456/',
        directVideoUrl: 'https://v.redd.it/abc456/DASH_720.mp4'
      }
    },
    { tab: { id: 102, url: 'https://www.reddit.com/r/videos/comments/abc456/' } }
  );
  assert.equal(respPaired.ok, true);
  const pairedBuildMsg = offscreenMessages.find((m) => m.requestId === 'site_reddit_paired');
  assert.ok(pairedBuildMsg);
  assert.equal(pairedBuildMsg.progressiveMux, true);
  assert.equal(pairedBuildMsg.originalUrl, 'https://v.redd.it/abc456/DASH_720.mp4');
  assert.equal(pairedBuildMsg.audioUrl, 'https://v.redd.it/abc456/DASH_AUDIO_128.mp4');
});

test('service_worker DOWNLOAD_TWEET_VIDEO and DOWNLOAD_SITE_VIDEO prefer master playlists over audio/video sub-playlists', async () => {
  offscreenMessages.length = 0;

  // Reverse chronological capture order (like webRequest unshift): audio sub-playlist first, master last
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}103`, [
    {
      url: 'https://video.twimg.com/ext_tw_video/1999111222/pu/pl/mp4a/0/0/128000/aud.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      capturedAt: 3000
    },
    {
      url: 'https://video.twimg.com/ext_tw_video/1999111222/pu/pl/avc1/720x1280/vid.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      capturedAt: 2000
    },
    {
      url: 'https://video.twimg.com/ext_tw_video/1999111222/pu/pl/master_abc.m3u8?tag=12',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      capturedAt: 1000
    }
  ]);

  const tweetMasterResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
      payload: {
        requestId: 'tweet_master_req',
        mediaId: '1999111222',
        authorHandle: 'creator',
        tweetId: '777888'
      }
    },
    { tab: { id: 103, url: 'https://x.com/creator/status/777888' } }
  );
  assert.equal(tweetMasterResp.ok, true);
  const tweetMasterMsg = offscreenMessages.find((m) => m.requestId === 'tweet_master_req');
  assert.ok(tweetMasterMsg);
  assert.equal(tweetMasterMsg.playlistUrl, 'https://video.twimg.com/ext_tw_video/1999111222/pu/pl/master_abc.m3u8?tag=12');
  assert.equal(tweetMasterMsg.audioUrl, '');

  // When only sub-playlists were captured (no master), choose video sub-playlist and pair sibling mp4a audio
  offscreenMessages.length = 0;
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}104`, [
    {
      url: 'https://video.twimg.com/amplify_video/2000999/pl/mp4a/0/0/128000/aud_only.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      capturedAt: 2000
    },
    {
      url: 'https://video.twimg.com/amplify_video/2000999/pl/avc1/720x1280/vid_only.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      capturedAt: 1000
    }
  ]);

  const tweetSiblingResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
      payload: {
        requestId: 'tweet_sibling_req',
        mediaId: '2000999',
        authorHandle: 'creator',
        tweetId: '999000'
      }
    },
    { tab: { id: 104, url: 'https://x.com/creator/status/999000' } }
  );
  assert.equal(tweetSiblingResp.ok, true);
  const tweetSiblingMsg = offscreenMessages.find((m) => m.requestId === 'tweet_sibling_req');
  assert.ok(tweetSiblingMsg);
  assert.equal(tweetSiblingMsg.playlistUrl, 'https://video.twimg.com/amplify_video/2000999/pl/avc1/720x1280/vid_only.m3u8');
  assert.equal(tweetSiblingMsg.audioUrl, 'https://video.twimg.com/amplify_video/2000999/pl/mp4a/0/0/128000/aud_only.m3u8');

  // General site overlay also skips leading audio sub-playlist in favor of master playlist
  offscreenMessages.length = 0;
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}105`, [
    {
      url: 'https://cdn.example.com/hls/audio/en_128.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      capturedAt: 2000
    },
    {
      url: 'https://cdn.example.com/hls/master.m3u8',
      type: 'stream',
      ext: 'm3u8',
      isStream: true,
      capturedAt: 1000
    }
  ]);

  const siteMasterResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_master_req',
        siteId: 'generic',
        pageUrl: 'https://example.com/watch'
      }
    },
    { tab: { id: 105, url: 'https://example.com/watch' } }
  );
  assert.equal(siteMasterResp.ok, true);
  const siteMasterMsg = offscreenMessages.find((m) => m.requestId === 'site_master_req');
  assert.ok(siteMasterMsg);
  assert.equal(siteMasterMsg.playlistUrl, 'https://cdn.example.com/hls/master.m3u8');

  // Cross-CDN query identity / videoplayback companion audio pairing without shared folder prefix
  offscreenMessages.length = 0;
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}106`, [
    {
      url: 'https://rr1---edge.example.com/videoplayback?id=clip-998877&mime=video/mp4',
      type: 'video',
      ext: 'mp4',
      isStream: false
    },
    {
      url: 'https://rr2---edge.example.com/videoplayback?id=clip-998877&mime=audio/mp4',
      type: 'audio',
      ext: 'm4a',
      isStream: false
    }
  ]);
  const respCrossCdn = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_cross_cdn',
        siteId: 'youtube',
        pageUrl: 'https://www.youtube.com/watch?v=test',
        directVideoUrl: 'https://rr1---edge.example.com/videoplayback?id=clip-998877&mime=video/mp4'
      }
    },
    { tab: { id: 106, url: 'https://www.youtube.com/watch?v=test' } }
  );
  assert.equal(respCrossCdn.ok, true);
  const crossCdnMsg = offscreenMessages.find((m) => m.requestId === 'site_cross_cdn');
  assert.ok(crossCdnMsg);
  assert.equal(crossCdnMsg.progressiveMux, true);
  assert.equal(crossCdnMsg.audioUrl, 'https://rr2---edge.example.com/videoplayback?id=clip-998877&mime=audio/mp4');
});

test('service_worker handles OPEN_STREAM_SAVER, EXPORT_BATCH_ZIP, STOP_LIVE_RECORD, and GET_MEDIA error validation', async () => {
  const createdTabs = [];
  globalThis.chrome.tabs.create = async (opts) => {
    const tab = { id: 707, ...opts };
    createdTabs.push(tab);
    return tab;
  };
  try {
    const saverResp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.OPEN_STREAM_SAVER,
      payload: {
        url: 'https://cdn.example.com/huge.m3u8',
        playlistUrl: 'https://cdn.example.com/huge.m3u8',
        audioUrl: 'https://cdn.example.com/huge_audio.m3u8',
        isStream: true,
        referer: 'https://example.com/watch',
        filename: 'Huge Stream.mp4'
      }
    });
    assert.equal(saverResp.ok, true);
    assert.equal(createdTabs.length, 1);
    assert.ok(sessionStore.has(`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}${saverResp.jobId}`));

    offscreenMessages.length = 0;
    const zipResp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_BATCH_ZIP,
      payload: {
        requestId: 'zip_req_1',
        items: [{ url: 'https://cdn.example.com/pic1.png', ext: 'png', filename: 'pic1.png' }],
        renameMode: 'sequential',
        filename: 'pack.zip'
      }
    });
    assert.equal(zipResp.ok, true);
    const zipMsg = offscreenMessages.find((m) => m.type === MESSAGE_TYPES.OFFSCREEN_BUILD_ZIP_BLOB);
    assert.ok(zipMsg);
    assert.equal(zipMsg.renameMode, 'sequential');

    offscreenMessages.length = 0;
    const stopLiveResp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.STOP_LIVE_RECORD,
      requestId: 'live_req_9'
    });
    assert.equal(stopLiveResp.ok, true);
    assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_STOP_LIVE_RECORD));

    const badGet = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
      tabId: 88,
      tabUrl: 'chrome://settings'
    });
    assert.equal(badGet.ok, false);
    assert.equal(badGet.error, 'RESTRICTED_PAGE');

    offscreenMessages.length = 0;
    const cancelResp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.CANCEL_DOWNLOAD,
      requestId: ''
    });
    assert.equal(cancelResp.ok, true);
    assert.ok(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD));

    const prevNative = globalThis.chrome.runtime.sendNativeMessage;
    delete globalThis.chrome.runtime.sendNativeMessage;
    const compUnavailable = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CHECK_COMPANION });
    globalThis.chrome.runtime.sendNativeMessage = prevNative;
    assert.equal(compUnavailable.ok, true);
    assert.equal(compUnavailable.available, false);
  } finally {
    delete globalThis.chrome.tabs.create;
  }
});

test('service_worker forwards overlay qualityPreference/audioOnly and persists capped download history', async () => {
  localStore.clear();
  offscreenMessages.length = 0;

  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB,
    tabId: 109
  });
  sessionStore.set('tab_media_109', [{
    url: 'https://video.twimg.com/ext_tw_video/777777/pl/master.m3u8',
    type: 'stream',
    isStream: true,
    ext: 'mp4',
    title: 'Master'
  }]);

  const tweetResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
      payload: {
        requestId: 'req_hist_1',
        mediaId: '777777',
        authorHandle: 'alice',
        tweetId: '42',
        qualityPreference: 'lowest',
        audioOnly: true
      }
    },
    { tab: { id: 109, url: 'https://x.com/alice/status/42' } }
  );
  assert.equal(tweetResp.ok, true);
  const buildMsg = offscreenMessages.find((m) => m.requestId === 'req_hist_1');
  assert.ok(buildMsg);
  assert.equal(buildMsg.qualityPreference, 'lowest');
  assert.equal(buildMsg.audioOnly, true);

  const histResp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  assert.equal(histResp.ok, true);
  assert.equal(histResp.history.length, 1);
  assert.equal(histResp.history[0].ok, true);
  assert.equal(histResp.history[0].qualityPreference, 'lowest');
  assert.equal(histResp.history[0].audioOnly, true);

  const cleared = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY });
  assert.equal(cleared.ok, true);
  const histAfter = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  assert.equal(histAfter.history.length, 0);
});

test('service_worker keeps folder templates in GET_MEDIA_FOR_TAB filenames and DOWNLOAD_SITE_VIDEO downloads', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { filenameTemplate: FILENAME_TEMPLATES.HOST_FOLDER });

  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
    tabId: 42,
    tabUrl: 'https://www.example.com/watch'
  });
  assert.equal(resp.ok, true);
  assert.equal(resp.items[0].suggestedFilename, 'example.com/clip.mp4');

  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}140`, []);
  const siteResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_folder_req',
        siteId: 'generic',
        title: 'My Clip',
        pageUrl: 'https://www.example.com/watch',
        directVideoUrl: 'https://cdn.example.com/media/clip.mp4'
      }
    },
    { tab: { id: 140, url: 'https://www.example.com/watch' } }
  );
  assert.equal(siteResp.ok, true);
  assert.ok(downloads.length > 0);
  assert.match(downloads[downloads.length - 1].filename, /^example\.com\/.+\.mp4$/);
});

test('service_worker rejects audioOnly for animated image targets with NO_AUDIO_TRACK', async () => {
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}141`, []);
  const resp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_gif_audio_req',
        siteId: 'giphy',
        pageUrl: 'https://giphy.com/gifs/abc',
        directVideoUrl: 'https://media.giphy.com/media/abc/giphy.gif',
        isAnimatedImage: true,
        audioOnly: true
      }
    },
    { tab: { id: 141, url: 'https://giphy.com/gifs/abc' } }
  );
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'NO_AUDIO_TRACK');
  assert.equal(downloads.length, 0);

  const original = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_gif_original_req',
        siteId: 'giphy',
        pageUrl: 'https://giphy.com/gifs/abc',
        directVideoUrl: 'https://media.giphy.com/media/abc/giphy.webp',
        isAnimatedImage: true
      }
    },
    { tab: { id: 141, url: 'https://giphy.com/gifs/abc' } }
  );
  assert.equal(original.ok, true);
  assert.equal(downloads[downloads.length - 1].url, 'https://media.giphy.com/media/abc/giphy.webp');
  assert.match(downloads[downloads.length - 1].filename, /\.webp$/);
});

test('service_worker DOWNLOAD_TWEET_VIDEO falls back to the GIF thumbnail pattern and to MSE blobUrl matching', async () => {
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}142`, []);
  const gifResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
      payload: {
        requestId: 'tweet_gif_thumb_req',
        posterUrl: 'https://pbs.twimg.com/tweet_video_thumb/Ab-C_123xyz.jpg',
        authorHandle: 'creator',
        tweetId: '777'
      }
    },
    { tab: { id: 142, url: 'https://x.com/creator/status/777' } }
  );
  assert.equal(gifResp.ok, true);
  assert.equal(downloads[downloads.length - 1].url, 'https://video.twimg.com/tweet_video/Ab-C_123xyz.mp4');

  tabMessages.length = 0;
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}143`, []);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}143`, [
    {
      url: 'mse://mse_blob_1',
      mseId: 'mse_blob_1',
      blobUrl: 'blob:https://x.com/blob-match',
      isMse: true,
      type: 'video',
      ext: 'mp4',
      mimeType: 'video/mp4'
    }
  ]);
  const mseResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
      payload: {
        requestId: 'tweet_blob_req',
        blobUrl: 'blob:https://x.com/blob-match',
        authorHandle: 'creator',
        tweetId: '778'
      }
    },
    { tab: { id: 143, url: 'https://x.com/creator/status/778' } }
  );
  assert.equal(mseResp.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.type, MESSAGE_TYPES.EXPORT_MSE_STREAM);
  assert.equal(tabMessages[0].msg.mseId, 'mse_blob_1');
});

const FOLDER_SETTINGS = {
  downloadFolderVideo: 'Videos',
  downloadFolderImage: 'Images',
  downloadFolderAudio: 'Audio',
  downloadFolderAnimated: 'GIF',
  downloadFolderSubtitle: 'Subtitles'
};

function lastDownload() {
  return downloads[downloads.length - 1];
}

test('service_worker applies the video folder after the host-folder template on direct downloads', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, {
    filenameTemplate: FILENAME_TEMPLATES.HOST_FOLDER,
    ...FOLDER_SETTINGS
  });
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/media/clip.mp4',
      filename: 'example.com/clip.mp4',
      allowFolders: true
    }
  });
  assert.equal(resp.ok, true);
  assert.equal(lastDownload().filename, 'Videos/example.com/clip.mp4');
});

test('service_worker classifies direct downloads by payload mediaType and keeps the root without folders', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: 'https://cdn.example.com/media/talk.webm', filename: 'talk.webm', mediaType: 'audio' }
  });
  assert.equal(lastDownload().filename, 'Audio/talk.webm');

  syncStore.set(STORAGE_KEYS.USER_SETTINGS, {});
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: 'https://cdn.example.com/media/talk.webm', filename: 'talk.webm', mediaType: 'audio' }
  });
  assert.equal(lastDownload().filename, 'talk.webm');
});

test('service_worker routes conversions, subtitles, animated exports, and extraction to their folders', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);

  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/png', outputExtension: 'png' });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: 'https://cdn.example.com/pic.webp', filename: 'pic.png', convertTo: 'png' }
  });
  assert.equal(lastDownload().filename, 'Images/pic.png');

  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/vtt', outputExtension: 'vtt' });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: { subtitleUrl: 'https://cdn.example.com/hls/subs/fr.m3u8', filename: 'clip_subtitles' }
  });
  assert.equal(lastDownload().filename, 'Subtitles/clip_subtitles.vtt');

  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/gif', outputExtension: 'gif' });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
    payload: { url: 'https://cdn.example.com/clip.mp4', filename: 'clip', presetId: 'gif' }
  });
  assert.equal(lastDownload().filename, 'GIF/clip.gif');

  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/wa', outputExtension: 'webp' });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
    payload: { url: 'https://cdn.example.com/clip.mp4', filename: 'sticker', presetId: 'whatsapp_sticker' }
  });
  assert.equal(lastDownload().filename, 'GIF/sticker.webp');

  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/m4a', outputExtension: 'm4a' });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: 'https://cdn.example.com/clip.mp4', filename: 'clip_audio.m4a', audioOnly: true }
  });
  assert.equal(lastDownload().filename, 'Audio/clip_audio.m4a');
});

test('service_worker routes tab capture, sticker packs, and ZIP archives by category', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  globalThis.chrome.tabCapture = { getMediaStreamId: async () => 'stream-id' };
  try {
    offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/cap', outputExtension: 'webm' });
    const capResp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.START_TAB_CAPTURE,
      payload: { tabId: 5, tabUrl: 'https://example.com/live', title: 'Capture' }
    });
    assert.equal(capResp.ok, true);
    assert.equal(lastDownload().filename, 'Videos/Capture.webm');
  } finally {
    delete globalThis.chrome.tabCapture;
  }

  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/pack', outputExtension: 'zip' });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
    payload: {
      packName: 'mypack',
      items: [{ url: 'https://cdn.example.com/a.mp4', filename: 'a' }]
    }
  });
  assert.equal(lastDownload().filename, 'GIF/mypack.zip');

  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_BATCH_ZIP,
    payload: {
      filename: 'images.zip',
      items: [
        { url: 'https://cdn.example.com/a.png', ext: 'png' },
        { url: 'https://cdn.example.com/b.webp', ext: 'webp', convertTo: 'jpg' }
      ]
    }
  });
  assert.equal(lastDownload().filename, 'Images/images.zip');

  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_BATCH_ZIP,
    payload: {
      filename: 'mixed.zip',
      items: [
        { url: 'https://cdn.example.com/a.png', ext: 'png' },
        { url: 'https://cdn.example.com/b.mp4', ext: 'mp4' }
      ]
    }
  });
  assert.equal(lastDownload().filename, 'mixed.zip');
});

test('service_worker keeps history entries folder-free so a retry gets a single prefix', async () => {
  localStore.clear();
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: 'https://cdn.example.com/media/clip.mp4', filename: 'clip.mp4' }
  });
  assert.equal(lastDownload().filename, 'Videos/clip.mp4');

  const histResp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  const entry = histResp.history[0];
  assert.equal(entry.filename, 'clip.mp4');

  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: entry.url, filename: entry.filename }
  });
  assert.equal(lastDownload().filename, 'Videos/clip.mp4');
});

test('service_worker routes the site overlay original image download to the animated folder', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}150`, []);
  const resp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_gif_original',
        siteId: 'generic',
        title: 'Funny',
        pageUrl: 'https://www.example.com/watch',
        directVideoUrl: 'https://cdn.example.com/media/funny.webp',
        isAnimatedImage: true
      }
    },
    { tab: { id: 150, url: 'https://www.example.com/watch' } }
  );
  assert.equal(resp.ok, true);
  assert.match(lastDownload().filename, /^GIF\/.+\.webp$/);
});

test('service_worker retries without the folder when Chrome rejects the prefixed filename', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  const originalDownload = globalThis.chrome.downloads.download;
  let calls = 0;
  globalThis.chrome.downloads.download = async (opts) => {
    calls += 1;
    if (calls === 1) {
      throw new Error('Invalid filename');
    }
    return originalDownload(opts);
  };
  try {
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/media/clip.mp4', filename: 'clip.mp4' }
    });
    assert.equal(resp.ok, true);
    assert.equal(calls, 2);
    assert.equal(lastDownload().filename, 'clip.mp4');
  } finally {
    globalThis.chrome.downloads.download = originalDownload;
  }
});

test('service_worker does not retry a cancelled or non-filename failure and retries only filename errors', async () => {
  const originalDownload = globalThis.chrome.downloads.download;
  const attempts = [];
  const rejectOnce = (message) => async (opts) => {
    attempts.push(opts);
    if (attempts.length === 1) {
      throw new Error(message);
    }
    return originalDownload(opts);
  };
  try {
    syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
    globalThis.chrome.downloads.download = rejectOnce('Download canceled by the user');
    const cancelled = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/media/clip.mp4', filename: 'clip.mp4', saveAs: true }
    });
    assert.equal(cancelled.ok, false);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].saveAs, true);

    attempts.length = 0;
    globalThis.chrome.downloads.download = rejectOnce('Invalid filename');
    const invalid = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/media/clip.mp4', filename: 'clip.mp4' }
    });
    assert.equal(invalid.ok, true);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].filename, 'Videos/clip.mp4');
    assert.equal(attempts[1].filename, 'clip.mp4');

    attempts.length = 0;
    syncStore.set(STORAGE_KEYS.USER_SETTINGS, {});
    globalThis.chrome.downloads.download = rejectOnce('Invalid filename');
    const noFolder = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/media/clip.mp4', filename: 'clip.mp4' }
    });
    assert.equal(noFolder.ok, false);
    assert.equal(attempts.length, 1);
  } finally {
    globalThis.chrome.downloads.download = originalDownload;
  }
});

test('service_worker routes audio-only stream and MSE downloads to the audio folder', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/aud', outputExtension: 'webm' });
  const streamResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/hls/master.m3u8',
      playlistUrl: 'https://cdn.example.com/hls/master.m3u8',
      isStream: true,
      audioOnly: true,
      filename: 'talk'
    }
  });
  assert.equal(streamResp.ok, true);
  assert.equal(lastDownload().filename, 'Audio/talk.webm');

  const mseResp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'mse://mse_audio_1',
      mseId: 'mse_audio_1',
      isMse: true,
      audioOnly: true,
      tabId: 160,
      filename: 'podcast'
    }
  });
  assert.equal(mseResp.ok, true);
  assert.match(lastDownload().filename, /^Audio\/podcast\./);
});

test('service_worker routes an image ZIP item with an empty extension by its type to the images folder', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/zip', outputExtension: 'zip' });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_BATCH_ZIP,
    payload: {
      filename: 'pics.zip',
      items: [
        { url: 'https://cdn.example.com/a', ext: '', type: 'image' },
        { url: 'https://cdn.example.com/b', ext: '', type: 'image' }
      ]
    }
  });
  assert.equal(lastDownload().filename, 'Images/pics.zip');
});

test('service_worker history keeps mediaType and category hint so a retry stays in its category', async () => {
  localStore.clear();
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/media/loop.webp',
      filename: 'loop.webp',
      mediaType: 'image',
      downloadCategory: 'animated'
    }
  });
  assert.equal(lastDownload().filename, 'GIF/loop.webp');

  const histResp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  const entry = histResp.history[0];
  assert.equal(entry.filename, 'loop.webp');
  assert.equal(entry.mediaType, 'image');
  assert.equal(entry.downloadCategory, 'animated');

  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: entry.url,
      filename: entry.filename,
      mediaType: entry.mediaType,
      downloadCategory: entry.downloadCategory
    }
  });
  assert.equal(lastDownload().filename, 'GIF/loop.webp');
});

test('service_worker adds stream saver pickerOptions only when a video folder is set', async () => {
  globalThis.chrome.tabs.create = async (opts) => ({ id: 708, ...opts });
  const payload = {
    url: 'https://cdn.example.com/huge.m3u8',
    playlistUrl: 'https://cdn.example.com/huge.m3u8',
    isStream: true,
    filename: 'Huge.mp4'
  };
  try {
    const withoutFolder = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.OPEN_STREAM_SAVER, payload });
    const jobKey = (id) => `${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}${id}`;
    assert.equal(sessionStore.get(jobKey(withoutFolder.jobId)).pickerOptions, null);

    syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
    const withFolder = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.OPEN_STREAM_SAVER, payload });
    const picker = sessionStore.get(jobKey(withFolder.jobId)).pickerOptions;
    assert.equal(typeof picker.id, 'string');
    assert.equal(typeof picker.startIn, 'string');
  } finally {
    delete globalThis.chrome.tabs.create;
  }
});

const MSE_ANIM_VIDEO_MIME = 'video/mp4; codecs="avc1.64001f"';
const MSE_ANIM_BASE = Object.freeze({
  isMse: true,
  type: 'video',
  ext: 'mp4',
  mimeType: 'video/mp4',
  videoMime: MSE_ANIM_VIDEO_MIME
});
const MSE_STAGED_RESPONSE = Object.freeze({ ok: true, staged: true, byteLength: 4096 });

/**
 * Runs a scenario with a tab responder standing in for the content bridge, a fetch spy that
 * fails the test on any network access, and an offscreen stub answering the animated convert.
 * @param {(tabId: number, msg: object, opts: object | undefined) => any} tabResponder
 * @param {() => Promise<void>} run
 * @returns {Promise<{ fetchCalls: Array<unknown> }>}
 */
async function runMseAnimatedScenario(tabResponder, run) {
  const originalSendMessage = globalThis.chrome.tabs.sendMessage;
  const fetchCalls = [];
  tabMessages.length = 0;
  globalThis.fetch = async (...args) => {
    fetchCalls.push(args);
    throw new Error('UNEXPECTED_FETCH');
  };
  offscreenResponder = async (msg) => {
    if (msg.type === MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED) {
      const ext = msg.presetId === 'whatsapp_sticker' ? 'webp' : 'gif';
      return {
        ok: true,
        blobUrl: `blob:chrome-extension://id/mse-${ext}`,
        outputExtension: ext,
        byteLength: 2048,
        underLimit: true,
        presetId: msg.presetId
      };
    }
    return { ok: true };
  };
  globalThis.chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    if (msg.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED) {
      return originalSendMessage(tabId, msg, opts);
    }
    tabMessages.push({ tabId, msg, opts });
    return tabResponder(tabId, msg, opts);
  };
  try {
    await run();
  } finally {
    globalThis.chrome.tabs.sendMessage = originalSendMessage;
  }
  return { fetchCalls };
}

const convertMessages = () => offscreenMessages.filter((msg) => msg.type === MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED);

test('service_worker X path routes an animated preset on an MSE capture through the staged two-step export', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}150`, []);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}150`, [
    {
      ...MSE_ANIM_BASE,
      url: 'mse://mse_blob_anim',
      mseId: 'mse_blob_anim',
      frameId: 3,
      blobUrl: 'blob:https://x.com/blob-anim'
    }
  ]);
  let tweetResp;
  const { fetchCalls } = await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    tweetResp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
        payload: {
          requestId: 'tweet_anim_blob_req',
          blobUrl: 'blob:https://x.com/blob-anim',
          animatedPreset: 'gif',
          authorHandle: 'creator',
          tweetId: '900'
        }
      },
      { tab: { id: 150, url: 'https://x.com/creator/status/900' } }
    );
  });
  assert.equal(tweetResp.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].tabId, 150);
  assert.deepEqual(tabMessages[0].opts, { frameId: 3 });
  assert.deepEqual(tabMessages[0].msg, {
    type: MESSAGE_TYPES.EXPORT_MSE_STREAM,
    requestId: 'tweet_anim_blob_req',
    mseId: 'mse_blob_anim',
    audioOnly: false,
    videoOnly: true
  });
  const converts = convertMessages();
  assert.equal(converts.length, 1);
  assert.equal(converts[0].requestId, 'tweet_anim_blob_req');
  assert.equal(converts[0].targetUrl, 'mse://mse_blob_anim');
  assert.equal(converts[0].mseSourceRequestId, 'tweet_anim_blob_req');
  assert.equal(converts[0].mseSourceTabId, 150);
  assert.equal(converts[0].codecMime, MSE_ANIM_VIDEO_MIME);
  assert.equal(converts[0].presetId, 'gif');
  assert.equal(fetchCalls.length, 0);
  assert.equal(nativeMessages.some((entry) => entry.msg && String(entry.msg.url || '').startsWith('mse://')), false);
  assert.equal(lastDownload().url, 'blob:chrome-extension://id/mse-gif');
  assert.ok(lastDownload().filename.startsWith('GIF/'));
  assert.ok(lastDownload().filename.endsWith('.gif'));
});

test('service_worker site path routes an animated preset on a blob-matched MSE capture through the staged export', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}151`, []);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}151`, [
    { ...MSE_ANIM_BASE, url: 'mse://mse_site_anim', mseId: 'mse_site_anim', blobUrl: 'blob:https://www.instagram.com/anim' }
  ]);
  let siteResp;
  const { fetchCalls } = await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    siteResp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
        payload: {
          requestId: 'site_anim_blob_req',
          siteId: 'instagram',
          pageUrl: 'https://www.instagram.com/',
          title: 'Reel',
          blobUrl: 'blob:https://www.instagram.com/anim',
          animatedPreset: 'gif'
        }
      },
      { tab: { id: 151, url: 'https://www.instagram.com/' } }
    );
  });
  assert.equal(siteResp.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].tabId, 151);
  assert.equal(tabMessages[0].opts, undefined);
  assert.equal(tabMessages[0].msg.videoOnly, true);
  assert.equal(tabMessages[0].msg.audioOnly, false);
  assert.equal(tabMessages[0].msg.mseId, 'mse_site_anim');
  const converts = convertMessages();
  assert.equal(converts.length, 1);
  assert.equal(converts[0].mseSourceRequestId, 'site_anim_blob_req');
  assert.equal(converts[0].mseSourceTabId, 151);
  assert.equal(converts[0].codecMime, MSE_ANIM_VIDEO_MIME);
  assert.equal(fetchCalls.length, 0);
  assert.equal(lastDownload().filename, 'GIF/Reel.gif');
});

test('service_worker MSE animated export keeps the full stem of a title with dots', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  let resp;
  await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: {
        url: 'mse://mse_dotted_title',
        isMse: true,
        mseId: 'mse_dotted_title',
        frameId: 0,
        videoMime: MSE_ANIM_VIDEO_MIME,
        presetId: 'gif',
        filename: 'Mr. Bean at the beach',
        tabId: 168
      }
    });
  });
  assert.equal(resp.ok, true);
  assert.equal(lastDownload().filename, 'GIF/Mr._Bean_at_the_beach.gif');
});

test('service_worker EXPORT_ANIMATED_MEDIA with isMse from an extension page routes to the MSE export', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  let resp;
  const { fetchCalls } = await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: {
        url: 'mse://mse_popup_item',
        isMse: true,
        mseId: 'mse_popup_item',
        frameId: 0,
        videoMime: MSE_ANIM_VIDEO_MIME,
        mimeType: 'video/mp4',
        mediaType: 'video',
        presetId: 'whatsapp_sticker',
        filename: 'sticker',
        useCompanion: true,
        tabId: 160
      }
    });
  });
  assert.equal(resp.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].tabId, 160);
  assert.deepEqual(tabMessages[0].opts, { frameId: 0 });
  const converts = convertMessages();
  assert.equal(converts.length, 1);
  assert.equal(converts[0].presetId, 'whatsapp_sticker');
  assert.match(converts[0].requestId, /^anim_/);
  assert.equal(converts[0].mseSourceRequestId, converts[0].requestId);
  assert.equal(tabMessages[0].msg.requestId, converts[0].requestId);
  assert.equal(fetchCalls.length, 0);
  assert.equal(nativeMessages.some((entry) => entry.msg && String(entry.msg.url || '').startsWith('mse://')), false);
  assert.equal(lastDownload().filename, 'GIF/sticker.webp');
});

test('service_worker MSE animated export takes the mseId from the payload only and needs a tab', async () => {
  let fromUrlOnly;
  let noTab;
  let mismatched;
  await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    fromUrlOnly = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: { url: 'mse://mse_from_url', isMse: true, videoMime: MSE_ANIM_VIDEO_MIME, presetId: 'gif', tabId: 161 }
    });
    assert.equal(tabMessages.length, 0);
    noTab = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: { url: 'mse://mse_no_tab', isMse: true, mseId: 'mse_no_tab', videoMime: MSE_ANIM_VIDEO_MIME, presetId: 'gif' }
    });
    assert.equal(tabMessages.length, 0);
    mismatched = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: { url: 'mse://page_chosen_id', mseId: 'mse_real_id', videoMime: MSE_ANIM_VIDEO_MIME, presetId: 'gif', tabId: 161 }
    });
  });
  assert.equal(fromUrlOnly.ok, false);
  assert.equal(fromUrlOnly.error, 'MSE_NOT_FOUND');
  assert.equal(noTab.ok, false);
  assert.equal(noTab.error, 'NO_ACTIVE_TAB');
  assert.equal(mismatched.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.mseId, 'mse_real_id');
});

test('service_worker refuses an audio-only MSE item for animated export without sending anything', async () => {
  const audioPayloads = [
    { mediaType: 'audio', videoMime: '', mimeType: 'audio/mp4' },
    { mediaType: '', videoMime: '', mimeType: 'audio/webm' },
    { mediaType: '', videoMime: '', mimeType: '', audioMime: 'audio/mp4; codecs="mp4a.40.2"' }
  ];
  const responses = [];
  await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    for (const fields of audioPayloads) {
      responses.push(await dispatchRuntimeMessage({
        type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
        payload: { url: 'mse://mse_audio', isMse: true, mseId: 'mse_audio', presetId: 'gif', tabId: 162, ...fields }
      }));
    }
  });
  for (const resp of responses) {
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'ANIMATED_SOURCE_UNAVAILABLE');
  }
  assert.equal(tabMessages.length, 0);
  assert.equal(offscreenMessages.length, 0);
  assert.equal(downloads.length, 0);
});

test('service_worker maps a missing or failing bridge answer to MSE_NOT_FOUND and propagates bridge errors', async () => {
  const exportPayload = (requestId) => ({
    type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
    payload: { url: 'mse://mse_gone', isMse: true, mseId: 'mse_gone', videoMime: MSE_ANIM_VIDEO_MIME, presetId: 'gif', tabId: 163, requestId }
  });
  const responders = [
    () => undefined,
    () => {
      throw new Error('Could not establish connection. Receiving end does not exist.');
    },
    () => Promise.reject(new Error('Receiving end does not exist.')),
    () => ({ ok: false, error: 'ANIMATED_SOURCE_UNAVAILABLE' })
  ];
  const results = [];
  for (const [index, responder] of responders.entries()) {
    await runMseAnimatedScenario(responder, async () => {
      results.push(await dispatchRuntimeMessage(exportPayload(`mse_bridge_fail_${index}`)));
    });
  }
  assert.deepEqual(results.map((resp) => resp.error), [
    'MSE_NOT_FOUND',
    'MSE_NOT_FOUND',
    'MSE_NOT_FOUND',
    'ANIMATED_SOURCE_UNAVAILABLE'
  ]);
  assert.ok(results.every((resp) => resp.ok === false));
  assert.equal(convertMessages().length, 0);
  assert.equal(downloads.length, 0);
});

test('service_worker drops a possibly staged source in offscreen when the staging step fails', async () => {
  const failures = [
    { requestId: 'mse_stage_timeout_req', respond: () => ({ ok: false, error: 'MSE_EXPORT_TIMEOUT' }) },
    { requestId: 'mse_stage_gone_req', respond: () => Promise.reject(new Error('Receiving end does not exist.')) }
  ];
  for (const { requestId, respond } of failures) {
    let resp;
    await runMseAnimatedScenario(respond, async () => {
      resp = await dispatchRuntimeMessage({
        type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
        payload: { url: 'mse://mse_stage_fail', isMse: true, mseId: 'mse_stage_fail', videoMime: MSE_ANIM_VIDEO_MIME, presetId: 'gif', tabId: 166, requestId }
      });
    });
    assert.equal(resp.ok, false);
    const cancels = offscreenMessages.filter(
      (msg) => msg.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD && msg.requestId === requestId
    );
    assert.ok(cancels.length >= 1, `expected OFFSCREEN_CANCEL_BUILD for ${requestId}`);
  }
  assert.equal(convertMessages().length, 0);
  assert.equal(downloads.length, 0);
});

test('service_worker still reports the staging error when dropping the staged source fails', async () => {
  let resp;
  await runMseAnimatedScenario(() => ({ ok: false, error: 'MSE_EXPORT_TIMEOUT' }), async () => {
    offscreenResponder = async (msg) => {
      if (msg.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD) {
        throw new Error('OFFSCREEN_UNAVAILABLE');
      }
      return { ok: true };
    };
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: { url: 'mse://mse_stage_fail', isMse: true, mseId: 'mse_stage_fail', videoMime: MSE_ANIM_VIDEO_MIME, presetId: 'gif', tabId: 167, requestId: 'mse_stage_drop_fail_req' }
    });
  });
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'MSE_EXPORT_TIMEOUT');
});

test('service_worker cancel between the staging and convert steps drops the staged source and skips the convert', async () => {
  let resp;
  await runMseAnimatedScenario(async (_tabId, msg) => {
    const cancelResp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: msg.requestId });
    assert.equal(cancelResp.ok, true);
    return MSE_STAGED_RESPONSE;
  }, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
      payload: {
        url: 'mse://mse_cancel',
        isMse: true,
        mseId: 'mse_cancel',
        videoMime: MSE_ANIM_VIDEO_MIME,
        presetId: 'gif',
        tabId: 164,
        requestId: 'mse_anim_cancel_req'
      }
    });
  });
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
  assert.equal(convertMessages().length, 0);
  const cancels = offscreenMessages.filter((msg) => msg.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD);
  assert.ok(cancels.length >= 1);
  assert.ok(cancels.every((msg) => msg.requestId === 'mse_anim_cancel_req'));
  assert.equal(downloads.length, 0);
});

test('service_worker X path prefers a single HTTP candidate over a blob-matched MSE capture for animated presets', async () => {
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}165`, [
    { url: 'https://video.twimg.com/tweet_video/anim165.mp4', type: 'video', ext: 'mp4', isStream: false, mimeType: 'video/mp4' }
  ]);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}165`, [
    { ...MSE_ANIM_BASE, url: 'mse://mse_x_http', mseId: 'mse_x_http', blobUrl: 'blob:https://x.com/blob-165' }
  ]);
  let tweetResp;
  await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    globalThis.fetch = prevFetch;
    tweetResp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
        payload: {
          requestId: 'tweet_anim_http_req',
          blobUrl: 'blob:https://x.com/blob-165',
          animatedPreset: 'gif',
          authorHandle: 'creator',
          tweetId: '165'
        }
      },
      { tab: { id: 165, url: 'https://x.com/creator/status/165' } }
    );
  });
  assert.equal(tweetResp.ok, true);
  assert.equal(tabMessages.length, 0);
  const converts = convertMessages();
  assert.equal(converts.length, 1);
  assert.equal(converts[0].targetUrl, 'https://video.twimg.com/tweet_video/anim165.mp4');
  assert.equal(converts[0].mseSourceRequestId, undefined);
});

test('service_worker X path keeps PLAY_FIRST for an animated MSE capture when MSE capture is disabled', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { enableMseCapture: false });
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}166`, []);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}166`, [
    { ...MSE_ANIM_BASE, url: 'mse://mse_x_off', mseId: 'mse_x_off', blobUrl: 'blob:https://x.com/blob-166' }
  ]);
  let tweetResp;
  await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    tweetResp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
        payload: {
          requestId: 'tweet_anim_off_req',
          blobUrl: 'blob:https://x.com/blob-166',
          animatedPreset: 'gif',
          authorHandle: 'creator',
          tweetId: '166'
        }
      },
      { tab: { id: 166, url: 'https://x.com/creator/status/166' } }
    );
  });
  assert.equal(tweetResp.ok, false);
  assert.equal(tweetResp.error, 'PLAY_FIRST');
  assert.equal(tabMessages.length, 0);
  assert.equal(offscreenMessages.length, 0);
});

test('service_worker keeps PLAY_FIRST for an animated preset when no candidate was ever rejected', async () => {
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}152`, []);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}152`, []);
  const tabSender = { tab: { id: 152, url: 'https://x.com/creator/status/901' } };
  const tweetResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
      payload: {
        requestId: 'tweet_anim_empty_req',
        animatedPreset: 'gif',
        authorHandle: 'creator',
        tweetId: '901'
      }
    },
    tabSender
  );
  assert.equal(tweetResp.ok, false);
  assert.equal(tweetResp.error, 'PLAY_FIRST');
});

test('service_worker site path uses the blob-matched MSE capture for an animated preset, like the download button', async () => {
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}153`, [
    {
      url: 'https://cdn.example.com/anim/master.m3u8',
      type: 'stream',
      ext: 'mp4',
      isStream: true
    }
  ]);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}153`, [
    { ...MSE_ANIM_BASE, url: 'mse://mse_anim_a', mseId: 'mse_anim_a', blobUrl: 'blob:https://www.instagram.com/anim-a' },
    { ...MSE_ANIM_BASE, url: 'mse://mse_anim_b', mseId: 'mse_anim_b', blobUrl: 'blob:https://www.instagram.com/anim-b' }
  ]);
  let siteResp;
  await runMseAnimatedScenario(() => MSE_STAGED_RESPONSE, async () => {
    siteResp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
        payload: {
          requestId: 'site_anim_mse_pick_req',
          siteId: 'instagram',
          pageUrl: 'https://www.instagram.com/',
          blobUrl: 'blob:https://www.instagram.com/anim-a',
          animatedPreset: 'gif'
        }
      },
      { tab: { id: 153, url: 'https://www.instagram.com/' } }
    );
  });
  assert.equal(siteResp.ok, true);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.mseId, 'mse_anim_a');
  assert.equal(tabMessages[0].msg.videoOnly, true);
  const converts = convertMessages();
  assert.equal(converts.length, 1);
  assert.equal(converts[0].targetUrl, 'mse://mse_anim_a');
  assert.equal(converts[0].mseSourceRequestId, 'site_anim_mse_pick_req');
  assert.equal(converts[0].mseSourceTabId, 153);
});

test('service_worker passes the DOM scan limits from constants to the injected scanner', async () => {
  scriptInjections.length = 0;
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
    tabId: 151,
    tabUrl: 'https://www.example.com/watch'
  });
  const scanInjection = scriptInjections.find((entry) => Array.isArray(entry.args));
  assert.ok(scanInjection);
  assert.equal(scanInjection.args[0].maxCssBgElements, LIMITS.MAX_CSS_BG_ELEMENTS);
  assert.equal(scanInjection.args[0].maxScanCanvases, LIMITS.MAX_SCAN_CANVASES);
  assert.equal(scanInjection.args[0].maxScanCanvasPixels, LIMITS.MAX_SCAN_CANVAS_PIXELS);
  assert.equal(scanInjection.args[0].maxShadowScanRoots, LIMITS.MAX_SHADOW_SCAN_ROOTS);
});

test('service_worker sends the detected cookie browser (edge, firefox, chrome) to the companion', async () => {
  const realDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setUserAgent = (userAgent) => Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent },
    configurable: true,
    writable: true
  });
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { enableCompanionCookies: true });
  const cases = [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0', 'firefox'],
    ['Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0', 'edge'],
    ['Mozilla/5.0 AppleWebKit/537.36 Chrome/130.0 Safari/537.36', 'chrome']
  ];
  try {
    for (const [userAgent, expected] of cases) {
      setUserAgent(userAgent);
      const downloadsBefore = nativeMessages.filter((entry) => entry.msg.action === 'download').length;
      const resp = await dispatchRuntimeMessage({
        type: MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION,
        payload: { url: 'https://vimeo.com/123456', referer: 'https://vimeo.com/' }
      });
      assert.equal(resp.ok, true);
      // The first download also pings the host (version pre-check); the compatible status is then cached.
      assert.equal(nativeMessages.filter((entry) => entry.msg.action === 'download').length, downloadsBefore + 1);
      assert.equal(nativeMessages.at(-1).msg.action, 'download');
      assert.equal(nativeMessages.at(-1).msg.cookiesBrowser, expected);
    }
  } finally {
    if (realDescriptor) {
      Object.defineProperty(globalThis, 'navigator', realDescriptor);
    } else {
      delete globalThis.navigator;
    }
  }
});

test('service_worker offscreen transport stays in document mode and keeps the Chrome call order', async () => {
  const realSetInterval = globalThis.setInterval;
  let intervalStarts = 0;
  globalThis.setInterval = (...args) => {
    intervalStarts += 1;
    return realSetInterval(...args);
  };
  try {
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: {
        url: 'https://cdn.example.com/hls/playlist.m3u8',
        playlistUrl: 'https://cdn.example.com/hls/playlist.m3u8',
        isStream: true,
        filename: 'clip.ts',
        requestId: 'req-doc-mode'
      }
    });
    assert.equal(resp.ok, true);
  } finally {
    globalThis.setInterval = realSetInterval;
  }

  assert.equal(offscreenCallLog[0], 'getContexts');
  assert.equal(offscreenCallLog[1], 'createDocument');
  assert.equal(offscreenCallLog[2], `sendMessage:${MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB}`);
  assert.equal(createDocumentArgs.length, 1);
  assert.deepEqual(createDocumentArgs[0].reasons, ['BLOBS']);
  assert.equal(
    createDocumentArgs[0].justification,
    'Assemble non-DRM HLS segments into a downloadable Blob URL.'
  );
  assert.equal(intervalStarts, 0);
});

test('service_worker GET_ACTIVE_BUILDS queries getContexts in document mode', async () => {
  const resp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_ACTIVE_BUILDS });
  assert.deepEqual(resp, { ok: true, builds: [] });
  assert.deepEqual(offscreenCallLog, ['getContexts']);
});

const companionDownloadMessage = () => ({
  type: MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION,
  payload: { url: 'https://vimeo.com/123456', referer: 'https://vimeo.com/' }
});
const nativeActions = () => nativeMessages.map((entry) => entry.msg.action);

test('service_worker CHECK_COMPANION reports host version, thresholds, outdated and updateRecommended', async () => {
  const cases = [
    ['1.4.0', { outdated: false, updateRecommended: false }],
    ['1.10.0', { outdated: false, updateRecommended: false }],
    ['1.4.1-dev', { outdated: false, updateRecommended: false }],
    ['1.2.0', { outdated: false, updateRecommended: true }],
    ['1.1.0', { outdated: true, updateRecommended: false }],
    ['', { outdated: true, updateRecommended: false }],
    [undefined, { outdated: true, updateRecommended: false }],
    ['not-a-version', { outdated: true, updateRecommended: false }],
    [130, { outdated: true, updateRecommended: false }]
  ];
  for (const [hostVersion, expected] of cases) {
    resetCompanionStatusCache();
    nativeResponder = async () => ({ ok: true, hostVersion, ytDlpVersion: '2026.01.01', ffmpegAvailable: true });
    const status = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CHECK_COMPANION });
    assert.equal(status.ok, true, String(hostVersion));
    assert.equal(status.available, true, String(hostVersion));
    assert.equal(status.outdated, expected.outdated, String(hostVersion));
    assert.equal(status.updateRecommended, expected.updateRecommended, String(hostVersion));
    assert.equal(status.hostVersion, typeof hostVersion === 'string' ? hostVersion : '');
    assert.equal(status.minHostVersion, NATIVE_HOST.MIN_HOST_VERSION);
    assert.equal(status.recommendedHostVersion, NATIVE_HOST.RECOMMENDED_HOST_VERSION);
  }
});

test('service_worker CHECK_COMPANION does not flag an absent host as outdated, and flags an old host without yt-dlp', async () => {
  nativeResponder = async () => {
    throw new Error('Specified native messaging host not found.');
  };
  const missing = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CHECK_COMPANION });
  assert.equal(missing.available, false);
  assert.equal(missing.outdated, false);
  assert.equal(missing.updateRecommended, false);
  assert.equal(missing.hostVersion, '');

  nativeResponder = async () => ({ ok: false, hostVersion: '1.1.0', error: 'YTDLP_NOT_FOUND' });
  const oldNoYtDlp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CHECK_COMPANION });
  assert.equal(oldNoYtDlp.available, false);
  assert.equal(oldNoYtDlp.outdated, true);
  assert.equal(oldNoYtDlp.error, 'YTDLP_NOT_FOUND');
});

test('service_worker companion downloads fail with COMPANION_OUTDATED for old, missing and invalid host versions', async () => {
  for (const hostVersion of ['1.1.0', undefined, 'garbage', '']) {
    resetCompanionStatusCache();
    nativeMessages.length = 0;
    nativeResponder = async (msg) => (msg.action === 'ping'
      ? { ok: true, hostVersion, ytDlpVersion: '2026.01.01', ffmpegAvailable: true }
      : { ok: true });
    const resp = await dispatchRuntimeMessage(companionDownloadMessage());
    assert.equal(resp.ok, false, String(hostVersion));
    assert.equal(resp.error, 'COMPANION_OUTDATED', String(hostVersion));
    assert.deepEqual(nativeActions(), ['ping']);
  }
});

test('service_worker companion downloads run on a current host and on a recommended-update host', async () => {
  for (const hostVersion of ['1.3.0', '1.2.0']) {
    resetCompanionStatusCache();
    nativeMessages.length = 0;
    nativeResponder = async (msg) => (msg.action === 'ping'
      ? { ok: true, hostVersion, ytDlpVersion: '2026.01.01', ffmpegAvailable: true }
      : { ok: true, outputDir: 'C:\\Downloads\\MediaHarvest' });
    const resp = await dispatchRuntimeMessage(companionDownloadMessage());
    assert.equal(resp.ok, true, hostVersion);
    assert.deepEqual(nativeActions(), ['ping', 'download']);
  }
});

test('service_worker reuses a fresh compatible host status but never caches an outdated one', async () => {
  nativeMessages.length = 0;
  await dispatchRuntimeMessage(companionDownloadMessage());
  await dispatchRuntimeMessage(companionDownloadMessage());
  assert.deepEqual(nativeActions(), ['ping', 'download', 'download']);

  resetCompanionStatusCache();
  nativeMessages.length = 0;
  nativeResponder = async (msg) => (msg.action === 'ping'
    ? { ok: true, hostVersion: '1.1.0', ffmpegAvailable: true }
    : { ok: true });
  const blocked = await dispatchRuntimeMessage(companionDownloadMessage());
  assert.equal(blocked.error, 'COMPANION_OUTDATED');

  // The user updates the host files: the next download pings again and goes through.
  nativeResponder = defaultNativeResponder;
  const allowed = await dispatchRuntimeMessage(companionDownloadMessage());
  assert.equal(allowed.ok, true);
  assert.deepEqual(nativeActions(), ['ping', 'ping', 'download']);
});

test('service_worker proceeds to the download when the version pre-check cannot reach the host', async () => {
  nativeResponder = async (msg) => {
    if (msg.action === 'ping') {
      throw new Error('Native host has exited.');
    }
    return { ok: false, error: 'YTDLP_NOT_FOUND' };
  };
  const resp = await dispatchRuntimeMessage(companionDownloadMessage());
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'YTDLP_NOT_FOUND');
});

test('service_worker cancel during the version pre-check aborts before the download starts', async () => {
  nativeMessages.length = 0;
  let releasePing;
  nativeResponder = (msg) => (msg.action === 'ping'
    ? new Promise((resolve) => {
        releasePing = () => resolve({ ok: true, hostVersion: '1.3.0', ffmpegAvailable: true });
      })
    : Promise.resolve({ ok: true }));
  const pendingResp = dispatchRuntimeMessage(companionDownloadMessage());
  await new Promise((resolve) => setTimeout(resolve, 0));
  cancelCompanionDownload('https://vimeo.com/123456');
  releasePing();
  const resp = await pendingResp;
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
  assert.deepEqual(nativeActions(), ['ping']);
});

test('service_worker auto-routed animated exports skip an outdated companion and encode in the browser', async () => {
  const exportPayload = {
    url: 'https://cdn.example.com/clip.mp4',
    filename: 'clip',
    presetId: 'gif',
    autoCompanion: true
  };
  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/gif', outputExtension: 'gif' });

  nativeResponder = async (msg) => (msg.action === 'ping'
    ? { ok: true, hostVersion: '1.1.0', ytDlpVersion: '2026.01.01', ffmpegAvailable: true }
    : { ok: true });
  nativeMessages.length = 0;
  const outdated = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA, payload: exportPayload });
  assert.equal(outdated.ok, true);
  assert.deepEqual(nativeActions(), ['ping']);
  assert.ok(offscreenMessages.length > 0);
  // Let the first export's fire-and-forget offscreen lifecycle check finish before resetting the log.
  await new Promise((resolve) => setImmediate(resolve));

  resetCompanionStatusCache();
  nativeResponder = defaultNativeResponder;
  nativeMessages.length = 0;
  offscreenMessages.length = 0;
  const current = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA, payload: exportPayload });
  assert.equal(current.ok, true);
  assert.ok(nativeActions().includes('download'));
  assert.equal(offscreenMessages.length, 0);
});

test('service_worker cancel during the pre-check also works with connectNative, and leaves no pending entry behind', async () => {
  nativeMessages.length = 0;
  let connected = 0;
  globalThis.chrome.runtime.connectNative = () => {
    connected += 1;
    const messageListeners = [];
    return {
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      onDisconnect: { addListener: () => {} },
      disconnect: () => {},
      postMessage: () => queueMicrotask(() => messageListeners.forEach((fn) => fn({ event: 'done', ok: true })))
    };
  };
  let releasePing;
  nativeResponder = (msg) => (msg.action === 'ping'
    ? new Promise((resolve) => {
        releasePing = () => resolve({ ok: true, hostVersion: '1.3.0', ffmpegAvailable: true });
      })
    : Promise.resolve({ ok: true }));
  const cancelled = dispatchRuntimeMessage(companionDownloadMessage());
  await new Promise((resolve) => setTimeout(resolve, 0));
  cancelCompanionDownload('https://vimeo.com/123456');
  releasePing();
  assert.equal((await cancelled).error, 'DOWNLOAD_CANCELLED');
  assert.equal(connected, 0);

  // A stale Cancel must not poison the next download of the same URL.
  nativeResponder = defaultNativeResponder;
  const next = await dispatchRuntimeMessage(companionDownloadMessage());
  assert.equal(next.ok, true);
  assert.equal(connected, 1);
});

/* ------------------------------------------------------------ Sticker & GIF Pack with MSE items */

const PACK_MSE_VIDEO_MIME = 'video/mp4; codecs="avc1.64001f"';
const PACK_BUILD_RESPONSE = Object.freeze({ ok: true, blobUrl: 'blob:chrome-extension://id/pack-mse', outputExtension: 'zip' });

/**
 * Builds an MSE pack item as the popup sends it.
 * @param {string} mseId
 * @param {number} tabId
 * @param {object} [overrides]
 * @returns {object}
 */
function packMseItem(mseId, tabId, overrides = {}) {
  return {
    url: `mse://${mseId}`,
    filename: mseId,
    ext: 'mp4',
    mimeType: 'video/mp4',
    type: 'video',
    isMse: true,
    mseId,
    frameId: 0,
    videoMime: PACK_MSE_VIDEO_MIME,
    tabId,
    ...overrides
  };
}

/**
 * Records captured MSE streams for a tab the way recordMseMedia stores them.
 * @param {number} tabId
 * @param {string[]} mseIds
 * @param {Record<string, object>} [overridesById] record fields to override, by mseId
 */
function seedTabMseRecords(tabId, mseIds, overridesById = {}) {
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}${tabId}`, mseIds.map((mseId) => ({
    url: `mse://${mseId}`,
    type: 'video',
    isMse: true,
    mseId,
    frameId: 0,
    videoMime: PACK_MSE_VIDEO_MIME,
    ...(overridesById[mseId] || {})
  })));
}

/**
 * Runs a pack export scenario with a tab responder standing in for the content bridge and an
 * offscreen stub; records tab and offscreen messages in one ordered log.
 * @param {{ tabResponder?: Function, onConvert?: Function }} handlers
 * @param {() => Promise<void>} run
 * @returns {Promise<{ log: string[] }>}
 */
async function runMsePackScenario({ tabResponder = () => MSE_STAGED_RESPONSE, onConvert = () => ({ ok: true, prepared: true, byteLength: 64 }) }, run) {
  const originalSendMessage = globalThis.chrome.tabs.sendMessage;
  const log = [];
  tabMessages.length = 0;
  offscreenResponder = async (msg) => {
    log.push(`offscreen:${msg.type}:${msg.requestId}`);
    if (msg.type === MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED) {
      return onConvert(msg);
    }
    if (msg.type === MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK) {
      return PACK_BUILD_RESPONSE;
    }
    return { ok: true };
  };
  globalThis.chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    tabMessages.push({ tabId, msg, opts });
    log.push(`tab:${msg.type}:${msg.requestId}`);
    return tabResponder(tabId, msg, opts);
  };
  try {
    await run();
  } finally {
    globalThis.chrome.tabs.sendMessage = originalSendMessage;
  }
  return { log };
}

const packBuildMessages = () => offscreenMessages.filter((msg) => msg.type === MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK);
const offscreenCancelIds = () => offscreenMessages
  .filter((msg) => msg.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD)
  .map((msg) => msg.requestId);

test('service_worker pack without MSE items sends the single pack build message as before', async () => {
  let resp;
  await runMsePackScenario({}, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: {
        presetId: 'gif',
        requestId: 'pack_plain_req',
        items: [
          { url: 'https://cdn.example.com/a.mp4', filename: 'a' },
          { url: 'https://cdn.example.com/b.gif', filename: 'b' }
        ]
      }
    });
  });
  assert.equal(resp.ok, true);
  assert.equal(tabMessages.length, 0);
  assert.equal(convertMessages().length, 0);
  assert.deepEqual(offscreenCancelIds(), []);
  const builds = packBuildMessages();
  assert.equal(builds.length, 1);
  assert.equal(builds[0].requestId, 'pack_plain_req');
  assert.deepEqual(builds[0].items.map((item) => item.url), ['https://cdn.example.com/a.mp4', 'https://cdn.example.com/b.gif']);
  assert.ok(builds[0].items.every((item) => !Object.hasOwn(item, 'isMse')));
});

test('service_worker mixed pack stages and prepares each MSE item in order, then builds the pack', async () => {
  const packId = 'pack_mixed_req';
  seedTabMseRecords(30, ['mse_pack_a'], { mse_pack_a: { frameId: 2 } });
  seedTabMseRecords(31, ['mse_pack_b']);
  let resp;
  const { log } = await runMsePackScenario({}, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: {
        presetId: 'gif',
        fitMode: 'cover',
        requestId: packId,
        packName: 'mixed',
        items: [
          { url: 'https://cdn.example.com/a.mp4', filename: 'a' },
          packMseItem('mse_pack_a', 30, { frameId: 2, startSec: 1.5, durationSec: 2 }),
          { url: 'https://cdn.example.com/b.gif', filename: 'b' },
          packMseItem('mse_pack_b', 31)
        ]
      }
    });
  });
  assert.equal(resp.ok, true, resp.error);
  const subA = buildStickerPackMseSubId(packId, 1);
  const subB = buildStickerPackMseSubId(packId, 3);
  const orderedTypes = [
    MESSAGE_TYPES.EXPORT_MSE_STREAM,
    MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED,
    MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK
  ];
  const relevant = log.filter((line) => orderedTypes.some((type) => line.includes(`:${type}:`)));
  assert.deepEqual(relevant, [
    `tab:${MESSAGE_TYPES.EXPORT_MSE_STREAM}:${subA}`,
    `offscreen:${MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED}:${subA}`,
    `tab:${MESSAGE_TYPES.EXPORT_MSE_STREAM}:${subB}`,
    `offscreen:${MESSAGE_TYPES.OFFSCREEN_CONVERT_ANIMATED}:${subB}`,
    `offscreen:${MESSAGE_TYPES.OFFSCREEN_BUILD_STICKER_PACK}:${packId}`
  ]);
  assert.equal(tabMessages[0].tabId, 30);
  assert.deepEqual(tabMessages[0].opts, { frameId: 2 });
  assert.equal(tabMessages[0].msg.mseId, 'mse_pack_a');
  assert.equal(tabMessages[0].msg.videoOnly, true);
  assert.equal(tabMessages[0].msg.audioOnly, false);
  assert.equal(tabMessages[1].tabId, 31);
  assert.deepEqual(tabMessages[1].opts, { frameId: 0 });

  const [convertA, convertB] = convertMessages();
  assert.equal(convertA.requestId, subA);
  assert.equal(convertA.mseSourceRequestId, subA);
  assert.equal(convertA.mseSourceTabId, 30);
  assert.equal(convertA.targetUrl, 'mse://mse_pack_a');
  assert.equal(convertA.codecMime, PACK_MSE_VIDEO_MIME);
  assert.equal(convertA.presetId, 'gif');
  assert.equal(convertA.fitMode, 'cover');
  assert.equal(convertA.startSec, 1.5);
  assert.equal(convertA.durationSec, 2);
  assert.deepEqual(convertA.packPrepare, { packRequestId: packId, index: 1 });
  assert.deepEqual(convertB.packPrepare, { packRequestId: packId, index: 3 });

  const [build] = packBuildMessages();
  assert.equal(build.items.length, 4);
  assert.equal(build.items[1].isMse, true);
  assert.equal(build.items[1].mseId, 'mse_pack_a');
  assert.equal(build.items[3].isMse, true);
  assert.deepEqual(offscreenCancelIds(), []);
  assert.equal(downloads.length, 1);
  assert.notEqual(downloads[0].url.startsWith('mse://'), true);
});

test('service_worker pack skips an MSE item its tab never captured, or an audio-only one, without messaging the tab', async () => {
  seedTabMseRecords(32, ['mse_known_audio'], {
    mse_known_audio: { type: 'audio', videoMime: '', audioMime: 'audio/mp4', mimeType: 'audio/mp4' }
  });
  localStore.set(STORAGE_KEYS.STICKER_PACK, [
    packMseItem('mse_unknown', 32),
    packMseItem('mse_known_audio', 32, { type: 'audio', videoMime: '', mimeType: 'audio/mp4' })
  ]);
  let resp;
  try {
    await runMsePackScenario({}, async () => {
      resp = await dispatchRuntimeMessage({
        type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
        payload: { presetId: 'gif', requestId: 'pack_unknown_req' }
      });
    });
  } finally {
    localStore.delete(STORAGE_KEYS.STICKER_PACK);
  }
  assert.equal(resp.ok, true, resp.error);
  assert.equal(tabMessages.length, 0);
  assert.equal(convertMessages().length, 0);
  const [build] = packBuildMessages();
  assert.equal(build.items.length, 2);
  assert.ok(build.items.every((item) => item.isMse === true));
});

test('service_worker pack drops a failed staging under the item sub id and still converts the next item', async () => {
  const packId = 'pack_stage_fail_req';
  seedTabMseRecords(33, ['mse_fail', 'mse_ok']);
  let resp;
  await runMsePackScenario({
    tabResponder: (_tabId, msg) => (msg.mseId === 'mse_fail' ? { ok: false, error: 'MSE_EXPORT_TIMEOUT' } : MSE_STAGED_RESPONSE)
  }, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: { presetId: 'gif', requestId: packId, items: [packMseItem('mse_fail', 33), packMseItem('mse_ok', 33)] }
    });
  });
  assert.equal(resp.ok, true, resp.error);
  assert.deepEqual(offscreenCancelIds(), [buildStickerPackMseSubId(packId, 0)]);
  const converts = convertMessages();
  assert.equal(converts.length, 1);
  assert.equal(converts[0].requestId, buildStickerPackMseSubId(packId, 1));
  assert.equal(packBuildMessages().length, 1);
  assert.equal(packBuildMessages()[0].items.length, 2);
});

test('service_worker pack keeps going when a convert fails', async () => {
  const packId = 'pack_convert_fail_req';
  seedTabMseRecords(34, ['mse_c1', 'mse_c2']);
  let resp;
  await runMsePackScenario({
    onConvert: (msg) => (msg.requestId.endsWith('0') ? { ok: false, error: 'ANIMATED_CONVERT_FAILED' } : { ok: true, prepared: true })
  }, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: { presetId: 'gif', requestId: packId, items: [packMseItem('mse_c1', 34), packMseItem('mse_c2', 34)] }
    });
  });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(convertMessages().length, 2);
  assert.equal(packBuildMessages().length, 1);
  assert.deepEqual(offscreenCancelIds(), []);
});

test('service_worker pack cancel during staging drops the sub id and the pack, and skips the convert', async () => {
  const packId = 'pack_cancel_stage_req';
  seedTabMseRecords(35, ['mse_s1', 'mse_s2']);
  let resp;
  let cancelsWhileStaging = [];
  await runMsePackScenario({
    tabResponder: async () => {
      const cancelResp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: packId });
      assert.equal(cancelResp.ok, true);
      // Still inside the staging call: only the build state's active sub id can have produced this.
      cancelsWhileStaging = offscreenCancelIds();
      return MSE_STAGED_RESPONSE;
    }
  }, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: { presetId: 'gif', requestId: packId, items: [packMseItem('mse_s1', 35), packMseItem('mse_s2', 35)] }
    });
  });
  const subId = buildStickerPackMseSubId(packId, 0);
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
  assert.equal(tabMessages.length, 1);
  assert.equal(convertMessages().length, 0);
  assert.equal(packBuildMessages().length, 0);
  const cancels = offscreenCancelIds();
  assert.ok(cancels.includes(packId));
  assert.ok(cancels.includes(subId));
  assert.ok(cancels.every((id) => id === packId || id === subId));
  assert.ok(cancelsWhileStaging.includes(subId), 'the sub id is cancelled before staging returns');
  assert.ok(cancels.filter((id) => id === subId).length >= 2);
  assert.equal(downloads.length, 0);
});

test('service_worker pack cancel between items stops before the next item and drops the prepared results', async () => {
  const packId = 'pack_cancel_between_req';
  seedTabMseRecords(36, ['mse_b1', 'mse_b2']);
  let resp;
  await runMsePackScenario({
    onConvert: async () => {
      await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: packId });
      return { ok: false, error: 'DOWNLOAD_CANCELLED' };
    }
  }, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: { presetId: 'gif', requestId: packId, items: [packMseItem('mse_b1', 36), packMseItem('mse_b2', 36)] }
    });
  });
  assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
  assert.equal(tabMessages.length, 1);
  assert.equal(convertMessages().length, 1);
  assert.equal(packBuildMessages().length, 0);
  const cancels = offscreenCancelIds();
  // The cancel reached the converting sub-build, and the pack group was dropped on the way out.
  assert.ok(cancels.includes(buildStickerPackMseSubId(packId, 0)));
  assert.ok(cancels.filter((id) => id === packId).length >= 2);
  assert.equal(downloads.length, 0);
});

test('service_worker pack normalizes payload items again and drops a forged MSE item', async () => {
  seedTabMseRecords(37, ['mse_forged']);
  let resp;
  let emptyResp;
  await runMsePackScenario({}, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: {
        presetId: 'gif',
        requestId: 'pack_forged_req',
        items: [
          packMseItem('mse_forged', 37, { tabId: undefined }),
          packMseItem('mse_forged', 37, { url: 'mse://other_id' }),
          { url: 'javascript:alert(1)' },
          { url: 'https://cdn.example.com/kept.mp4' }
        ]
      }
    });
    emptyResp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: { presetId: 'gif', requestId: 'pack_forged_only_req', items: [packMseItem('mse_forged', 37, { tabId: -1 })] }
    });
  });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(tabMessages.length, 0);
  const builds = packBuildMessages();
  assert.equal(builds.length, 1);
  assert.deepEqual(builds[0].items.map((item) => item.url), ['https://cdn.example.com/kept.mp4']);
  assert.equal(emptyResp.ok, false);
  assert.equal(emptyResp.error, 'EMPTY_PLAYLIST');
});

test('service_worker pack applies the WhatsApp item cap before preparing MSE items', async () => {
  const packId = 'pack_cap_req';
  seedTabMseRecords(38, ['mse_in_cap', 'mse_over_cap']);
  const httpItems = Array.from({ length: LIMITS.WHATSAPP_PACK_MAX_ITEMS + 5 }, (_, index) => ({
    url: `https://cdn.example.com/s${index}.mp4`
  }));
  httpItems.splice(2, 0, packMseItem('mse_in_cap', 38));
  httpItems.splice(LIMITS.WHATSAPP_PACK_MAX_ITEMS + 1, 0, packMseItem('mse_over_cap', 38));
  let resp;
  await runMsePackScenario({}, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: { presetId: 'whatsapp_sticker', requestId: packId, items: httpItems }
    });
  });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.mseId, 'mse_in_cap');
  const [convert] = convertMessages();
  assert.deepEqual(convert.packPrepare, { packRequestId: packId, index: 2 });
  const [build] = packBuildMessages();
  assert.equal(build.items.length, LIMITS.WHATSAPP_PACK_MAX_ITEMS);
  assert.ok(build.items.every((item) => item.mseId !== 'mse_over_cap'));
});

test('service_worker pack cancel during the capture record lookup never starts a stage', async () => {
  const packId = 'pack_cancel_lookup_req';
  seedTabMseRecords(39, ['mse_lookup']);
  const recordKey = `${STORAGE_KEYS.TAB_MSE_PREFIX}39`;
  const originalGet = globalThis.chrome.storage.session.get;
  globalThis.chrome.storage.session.get = async (key) => {
    if (key === recordKey) {
      await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: packId });
    }
    return originalGet(key);
  };
  let resp;
  try {
    await runMsePackScenario({}, async () => {
      resp = await dispatchRuntimeMessage({
        type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
        payload: { presetId: 'gif', requestId: packId, items: [packMseItem('mse_lookup', 39)] }
      });
    });
  } finally {
    globalThis.chrome.storage.session.get = originalGet;
  }
  assert.equal(resp.ok, false);
  assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
  assert.equal(tabMessages.length, 0);
  assert.equal(convertMessages().length, 0);
  assert.equal(packBuildMessages().length, 0);
  const cancels = offscreenCancelIds();
  assert.ok(cancels.includes(packId));
  assert.ok(cancels.every((id) => id === packId));
});

test('service_worker pack takes frameId and codecs from the capture record, and skips an audio-only record', async () => {
  const packId = 'pack_record_authority_req';
  const recordVideoMime = 'video/webm; codecs="vp9"';
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}40`, [
    { url: 'mse://mse_rec_video', type: 'video', isMse: true, mseId: 'mse_rec_video', frameId: 3, videoMime: recordVideoMime, audioMime: '', mimeType: 'video/webm' },
    { url: 'mse://mse_rec_audio', type: 'audio', isMse: true, mseId: 'mse_rec_audio', frameId: 0, videoMime: '', audioMime: 'audio/mp4', mimeType: 'audio/mp4' }
  ]);
  let resp;
  await runMsePackScenario({}, async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: {
        presetId: 'gif',
        requestId: packId,
        items: [
          packMseItem('mse_rec_video', 40, { frameId: 0, videoMime: PACK_MSE_VIDEO_MIME }),
          packMseItem('mse_rec_audio', 40, { frameId: 0, videoMime: PACK_MSE_VIDEO_MIME })
        ]
      }
    });
  });
  assert.equal(resp.ok, true, resp.error);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.mseId, 'mse_rec_video');
  assert.deepEqual(tabMessages[0].opts, { frameId: 3 });
  const converts = convertMessages();
  assert.equal(converts.length, 1);
  assert.equal(converts[0].codecMime, recordVideoMime);
  assert.equal(packBuildMessages().length, 1);
});

/* ------------------------------------------------------------ MSE stream removal */

const MSE_REMOVAL_SETTLE_MS = 30;
const MSE_REMOVAL_TAB = 301;
const MSE_REMOVAL_OTHER_TAB = 302;

/**
 * Delivers a message the way a content script does: no response is expected.
 * @param {object} message
 * @param {object} sender
 * @returns {Promise<void>}
 */
async function postFromContentScript(message, sender) {
  for (const handler of messageHandlers) {
    handler(message, sender, () => {});
  }
  await new Promise((resolve) => setTimeout(resolve, MSE_REMOVAL_SETTLE_MS));
}

/**
 * Reports a captured MSE stream from a frame of a tab.
 * @param {number} tabId
 * @param {number} frameId
 * @param {string} mseId
 * @returns {Promise<void>}
 */
function reportMseStream(tabId, frameId, mseId) {
  return postFromContentScript({
    type: MESSAGE_TYPES.MSE_STREAM_UPDATED,
    stream: {
      mseId,
      url: `mse://${mseId}`,
      mimeType: 'video/mp4',
      videoMime: 'video/mp4',
      totalBytes: 120000,
      title: 'Clip',
      pageUrl: 'https://example.com/watch'
    }
  }, { tab: { id: tabId }, frameId });
}

const reportMseRemoval = (tabId, frameId, mseIds) => postFromContentScript({
  type: MESSAGE_TYPES.MSE_STREAMS_REMOVED,
  mseIds
}, { tab: { id: tabId }, frameId });

const storedMseIds = (tabId) => (sessionStore.get(`${STORAGE_KEYS.TAB_MSE_PREFIX}${tabId}`) || [])
  .map((item) => `${item.frameId}:${item.mseId}`)
  .sort();
const mediaUpdatedBroadcasts = (tabId) => runtimeBroadcasts.filter(
  (msg) => msg && msg.type === MESSAGE_TYPES.MEDIA_UPDATED && msg.tabId === tabId
);

test('service_worker keys MSE captures by frame and mseId and removes only the reporting frame\'s id', async () => {
  await reportMseStream(MSE_REMOVAL_TAB, 0, 'mse_dup');
  await reportMseStream(MSE_REMOVAL_TAB, 2, 'mse_dup');
  await reportMseStream(MSE_REMOVAL_TAB, 2, 'mse_keep');
  await reportMseStream(MSE_REMOVAL_OTHER_TAB, 2, 'mse_dup');
  assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), ['0:mse_dup', '2:mse_dup', '2:mse_keep']);

  await reportMseRemoval(MSE_REMOVAL_TAB, 2, ['mse_dup']);
  assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), ['0:mse_dup', '2:mse_keep']);
  assert.deepEqual(storedMseIds(MSE_REMOVAL_OTHER_TAB), ['2:mse_dup']);
});

test('service_worker updates the badge and broadcasts MEDIA_UPDATED when an MSE capture is removed', async () => {
  await reportMseStream(MSE_REMOVAL_TAB, 0, 'mse_badge');
  assert.equal(badgeText, '1');
  const broadcastsBefore = mediaUpdatedBroadcasts(MSE_REMOVAL_TAB).length;
  await reportMseRemoval(MSE_REMOVAL_TAB, 0, ['mse_badge']);
  assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), []);
  assert.equal(badgeText, '');
  assert.equal(mediaUpdatedBroadcasts(MSE_REMOVAL_TAB).length, broadcastsBefore + 1);
});

test('service_worker ignores malformed, oversized and over-long MSE removal messages', async () => {
  const longId = 'x'.repeat(MSE_CONSTANTS.MAX_MSE_ID_LENGTH + 1);
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}${MSE_REMOVAL_TAB}`, [
    { url: 'mse://mse_a', type: 'video', isMse: true, mseId: 'mse_a', frameId: 0 },
    { url: `mse://${longId}`, type: 'video', isMse: true, mseId: longId, frameId: 0 }
  ]);
  const tooMany = ['mse_a', ...Array.from({ length: MSE_CONSTANTS.MAX_REMOVAL_IDS }, (_, i) => `filler_${i}`)];
  for (const mseIds of ['mse_a', { 0: 'mse_a' }, null, [], [42, null, {}], tooMany, [longId]]) {
    await reportMseRemoval(MSE_REMOVAL_TAB, 0, mseIds);
  }
  await postFromContentScript({ type: MESSAGE_TYPES.MSE_STREAMS_REMOVED }, { tab: { id: MSE_REMOVAL_TAB }, frameId: 0 });
  await postFromContentScript({ type: MESSAGE_TYPES.MSE_STREAMS_REMOVED, mseIds: ['mse_a'] }, { frameId: 0 });
  assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), ['0:mse_a', `0:${longId}`].sort());
});

test('service_worker writes nothing and broadcasts nothing when no MSE removal id matches', async () => {
  await reportMseStream(MSE_REMOVAL_TAB, 0, 'mse_present');
  const originalSet = globalThis.chrome.storage.session.set;
  let writes = 0;
  globalThis.chrome.storage.session.set = async (entries) => {
    writes += 1;
    return originalSet(entries);
  };
  const broadcastsBefore = mediaUpdatedBroadcasts(MSE_REMOVAL_TAB).length;
  try {
    await reportMseRemoval(MSE_REMOVAL_TAB, 0, ['mse_unknown']);
    await reportMseRemoval(MSE_REMOVAL_TAB, 5, ['mse_present']);
  } finally {
    globalThis.chrome.storage.session.set = originalSet;
  }
  assert.equal(writes, 0);
  assert.equal(mediaUpdatedBroadcasts(MSE_REMOVAL_TAB).length, broadcastsBefore);
  assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), ['0:mse_present']);
});

test('service_worker removes MSE captures even when MSE capture is disabled', async () => {
  await reportMseStream(MSE_REMOVAL_TAB, 0, 'mse_disabled');
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { enableMseCapture: false });
  await reportMseRemoval(MSE_REMOVAL_TAB, 0, ['mse_disabled']);
  assert.deepEqual(storedMseIds(MSE_REMOVAL_TAB), []);
});

test('service_worker pack matches the capture record by frame as well as mseId', async () => {
  const frameZeroMime = 'video/webm; codecs="vp8"';
  const frameTwoMime = 'video/webm; codecs="vp9"';
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}41`, [
    { url: 'mse://mse_twin', type: 'video', isMse: true, mseId: 'mse_twin', frameId: 0, videoMime: frameZeroMime, audioMime: '', mimeType: 'video/webm' },
    { url: 'mse://mse_twin', type: 'video', isMse: true, mseId: 'mse_twin', frameId: 2, videoMime: frameTwoMime, audioMime: '', mimeType: 'video/webm' }
  ]);
  let matched;
  await runMsePackScenario({}, async () => {
    matched = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: {
        presetId: 'gif',
        requestId: 'pack_twin_frame_match',
        items: [packMseItem('mse_twin', 41, { frameId: 2 })]
      }
    });
  });
  assert.equal(matched.ok, true, matched.error);
  assert.equal(tabMessages.length, 1);
  assert.deepEqual(tabMessages[0].opts, { frameId: 2 });
  assert.equal(convertMessages()[0].codecMime, frameTwoMime);

  // A frame that matches neither record is not guessed: the item is skipped.
  await runMsePackScenario({}, async () => {
    await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
      payload: {
        presetId: 'gif',
        requestId: 'pack_twin_frame_miss',
        items: [packMseItem('mse_twin', 41, { frameId: 5 })]
      }
    });
  });
  assert.equal(tabMessages.length, 0);
});

/* ------------------------------------------------------------ MSE frame reconciliation on listing */

const FRAME_PROBE_TAB = 311;
const FRAME_PROBE_OTHER_TAB = 312;
const FRAME_PROBE_LIST_URL = 'https://example.com/watch';
const FRAME_PROBE_OLD_CAPTURED_AT = 1;
const FRAME_PROBE_RACE_DELAY_MS = 10;

/**
 * Seeds MSE records ("frameId:mseId" keys) captured long before any probe starts.
 * @param {number} tabId
 * @param {string[]} keys
 */
function seedFrameRecords(tabId, keys) {
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}${tabId}`, keys.map((key) => {
    const [frameId, mseId] = key.split(':');
    return {
      url: `mse://${mseId}`,
      type: 'video',
      isMse: true,
      mseId,
      frameId: Number(frameId),
      videoMime: 'video/mp4',
      capturedAt: FRAME_PROBE_OLD_CAPTURED_AT
    };
  }));
}

/**
 * Replaces the tab messaging mock for one scenario; MSE_LIST_STREAMS probes go to `onProbe`
 * (a rejection or a value), anything else keeps the default answer.
 * @param {(tabId: number, frameId: number) => Promise<unknown>|unknown} onProbe
 * @param {() => Promise<void>} run
 */
async function withProbeResponder(onProbe, run) {
  const original = globalThis.chrome.tabs.sendMessage;
  tabMessages.length = 0;
  globalThis.chrome.tabs.sendMessage = async (tabId, msg, opts) => {
    tabMessages.push({ tabId, msg, opts });
    if (msg && msg.type === MESSAGE_TYPES.MSE_LIST_STREAMS) {
      return onProbe(tabId, opts && opts.frameId);
    }
    if (msg && msg.type === MESSAGE_TYPES.EXPORT_MSE_STREAM) {
      return { ok: false, error: 'MSE_NOT_FOUND' };
    }
    return { ok: true, blobUrl: 'blob:chrome-extension://id/mse1', outputExtension: 'mp4' };
  };
  try {
    await run();
  } finally {
    globalThis.chrome.tabs.sendMessage = original;
  }
}

const probeMessages = () => tabMessages.filter((m) => m.msg.type === MESSAGE_TYPES.MSE_LIST_STREAMS);
const listFrameProbeTab = (tabId = FRAME_PROBE_TAB) => dispatchRuntimeMessage({
  type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
  tabId,
  tabUrl: FRAME_PROBE_LIST_URL
});
const listedMseKeys = (resp) => resp.items.filter((item) => item.isMse)
  .map((item) => `${item.frameId}:${item.mseId}`).sort();

test('service_worker listing probes each frame once and drops captures a frame no longer lists', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a', '0:gone_a', '2:keep_b', '2:gone_b', '2:gone_c']);
  const broadcastsBefore = mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length;
  let resp;
  await withProbeResponder((_tabId, frameId) => ({
    ok: true,
    mseIds: frameId === 0 ? ['keep_a'] : ['keep_b']
  }), async () => {
    resp = await listFrameProbeTab();
    assert.equal(probeMessages().length, 2);
    assert.deepEqual(probeMessages().map((m) => m.opts).sort((a, b) => a.frameId - b.frameId), [{ frameId: 0 }, { frameId: 2 }]);
    assert.ok(probeMessages().every((m) => m.tabId === FRAME_PROBE_TAB));
  });
  assert.deepEqual(listedMseKeys(resp), ['0:keep_a', '2:keep_b']);
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:keep_a', '2:keep_b']);
  assert.equal(badgeText, '3');
  assert.equal(mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length, broadcastsBefore);
});

test('service_worker listing removes only the items of a frame that no longer exists', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:main_a', '3:child_a', '3:child_b']);
  seedFrameRecords(FRAME_PROBE_OTHER_TAB, ['3:other_a']);
  let resp;
  await withProbeResponder((_tabId, frameId) => (
    frameId === 3 ? Promise.reject(new Error('Could not establish connection')) : { ok: true, mseIds: ['main_a'] }
  ), async () => {
    resp = await listFrameProbeTab();
  });
  assert.deepEqual(listedMseKeys(resp), ['0:main_a']);
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:main_a']);
  assert.deepEqual(storedMseIds(FRAME_PROBE_OTHER_TAB), ['3:other_a']);
});

test('service_worker listing keeps captures when a frame answer is missing or malformed', async () => {
  const tooMany = Array.from({ length: MSE_CONSTANTS.MAX_REMOVAL_IDS + 1 }, (_, i) => `id_${i}`);
  const tooLong = 'x'.repeat(MSE_CONSTANTS.MAX_MSE_ID_LENGTH + 1);
  const unknownAnswers = [
    undefined,
    null,
    'ok',
    { ok: true },
    { ok: true, mseIds: 'keep_a' },
    { ok: false, mseIds: [] },
    { ok: true, mseIds: tooMany },
    { ok: true, mseIds: [42] },
    { ok: true, mseIds: [''] },
    { ok: true, mseIds: [tooLong] }
  ];
  for (const answer of unknownAnswers) {
    seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a', '2:keep_b']);
    let resp;
    await withProbeResponder(() => answer, async () => {
      resp = await listFrameProbeTab();
    });
    assert.deepEqual(listedMseKeys(resp), ['0:keep_a', '2:keep_b'], JSON.stringify(answer));
    assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:keep_a', '2:keep_b']);
  }
});

test('service_worker listing keeps captures of a frame that does not answer within the probe timeout', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:gone_a', '2:keep_b']);
  let resp;
  const startedAt = Date.now();
  await withProbeResponder((_tabId, frameId) => (
    frameId === 2 ? new Promise(() => {}) : { ok: true, mseIds: [] }
  ), async () => {
    resp = await listFrameProbeTab();
  });
  assert.equal(Date.now() - startedAt >= MSE_CONSTANTS.FRAME_PROBE_TIMEOUT_MS - 50, true);
  assert.deepEqual(listedMseKeys(resp), ['2:keep_b']);
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['2:keep_b']);
});

test('service_worker listing keeps a stream recorded again while its frame was being probed', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:busy', '0:stale']);
  let resp;
  await withProbeResponder(() => {
    // The stream is recorded after the probe started and before the frame answers. The record
    // write is queued at once; its settle delay is not awaited, so no timer runs between the probe
    // and its answer, and a stalled event loop cannot let the probe timeout win and keep '0:stale'.
    void reportMseStream(FRAME_PROBE_TAB, 0, 'busy');
    return { ok: true, mseIds: [] };
  }, async () => {
    resp = await listFrameProbeTab();
  });
  assert.deepEqual(listedMseKeys(resp), ['0:busy']);
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:busy']);
});

test('service_worker listing sends no probe when MSE capture is disabled', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { enableMseCapture: false });
  seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a']);
  await withProbeResponder(() => ({ ok: true, mseIds: [] }), async () => {
    await listFrameProbeTab();
    assert.equal(probeMessages().length, 0);
  });
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:keep_a']);
});

test('service_worker concurrent listings of one tab share one probe per frame', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a', '2:gone_b']);
  let resps;
  await withProbeResponder(async (_tabId, frameId) => {
    await new Promise((resolve) => setTimeout(resolve, FRAME_PROBE_RACE_DELAY_MS));
    return { ok: true, mseIds: frameId === 0 ? ['keep_a'] : [] };
  }, async () => {
    resps = await Promise.all([listFrameProbeTab(), listFrameProbeTab()]);
    assert.equal(probeMessages().length, 2);
  });
  for (const resp of resps) {
    assert.deepEqual(listedMseKeys(resp), ['0:keep_a']);
  }
});

test('service_worker listing writes nothing when every frame still lists its captures', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a', '2:keep_b']);
  const originalSet = globalThis.chrome.storage.session.set;
  const writtenKeys = [];
  globalThis.chrome.storage.session.set = async (entries) => {
    writtenKeys.push(...Object.keys(entries));
    return originalSet(entries);
  };
  const broadcastsBefore = mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length;
  try {
    await withProbeResponder((_tabId, frameId) => ({
      ok: true,
      mseIds: frameId === 0 ? ['keep_a'] : ['keep_b']
    }), async () => {
      await listFrameProbeTab();
    });
  } finally {
    globalThis.chrome.storage.session.set = originalSet;
  }
  assert.equal(writtenKeys.includes(`${STORAGE_KEYS.TAB_MSE_PREFIX}${FRAME_PROBE_TAB}`), false);
  assert.equal(mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length, broadcastsBefore);
});

test('service_worker prunes stale captures and broadcasts when an MSE export finds no capture', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['2:gone_a', '0:keep_a']);
  const broadcastsBefore = mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length;
  let resp;
  await withProbeResponder((_tabId, frameId) => (
    frameId === 2 ? Promise.reject(new Error('no receiver')) : { ok: true, mseIds: ['keep_a'] }
  ), async () => {
    resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: {
        url: 'mse://gone_a',
        mseId: 'gone_a',
        frameId: 2,
        isMse: true,
        tabId: FRAME_PROBE_TAB,
        filename: 'clip.mp4',
        requestId: 'req-mse-gone'
      }
    });
    await new Promise((resolve) => setTimeout(resolve, MSE_REMOVAL_SETTLE_MS));
    assert.equal(probeMessages().length >= 1, true);
  });
  assert.equal(resp.ok, false);
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:keep_a']);
  assert.equal(mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length, broadcastsBefore + 1);
});

test('service_worker listing still returns the stored captures when the reconcile write fails', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a', '2:gone_b']);
  const originalSet = globalThis.chrome.storage.session.set;
  globalThis.chrome.storage.session.set = async (entries) => {
    if (Object.keys(entries).includes(`${STORAGE_KEYS.TAB_MSE_PREFIX}${FRAME_PROBE_TAB}`)) {
      throw new Error('quota exceeded');
    }
    return originalSet(entries);
  };
  let resp;
  try {
    await withProbeResponder((_tabId, frameId) => ({ ok: true, mseIds: frameId === 0 ? ['keep_a'] : [] }), async () => {
      resp = await listFrameProbeTab();
    });
  } finally {
    globalThis.chrome.storage.session.set = originalSet;
  }
  assert.equal(resp.ok, true);
  assert.deepEqual(listedMseKeys(resp), ['0:keep_a', '2:gone_b']);
});

test('service_worker prunes one id of a frame without touching the same id in another frame', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:dup', '2:dup']);
  let resp;
  await withProbeResponder((_tabId, frameId) => ({ ok: true, mseIds: frameId === 0 ? ['dup'] : [] }), async () => {
    resp = await listFrameProbeTab();
  });
  assert.deepEqual(listedMseKeys(resp), ['0:dup']);
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:dup']);
});

test('service_worker listing never removes a capture that has no capturedAt', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:old_a', '0:undated']);
  const records = sessionStore.get(`${STORAGE_KEYS.TAB_MSE_PREFIX}${FRAME_PROBE_TAB}`);
  delete records[1].capturedAt;
  let resp;
  await withProbeResponder(() => ({ ok: true, mseIds: [] }), async () => {
    resp = await listFrameProbeTab();
  });
  assert.deepEqual(listedMseKeys(resp), ['0:undated']);
});

test('service_worker broadcasting caller joining an in-flight run broadcasts when that run removed something', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a', '2:gone_b']);
  const broadcastsBefore = mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length;
  await withProbeResponder(async (_tabId, frameId) => {
    await new Promise((resolve) => setTimeout(resolve, FRAME_PROBE_RACE_DELAY_MS));
    return { ok: true, mseIds: frameId === 0 ? ['keep_a'] : [] };
  }, async () => {
    const listing = listFrameProbeTab();
    await new Promise((resolve) => setTimeout(resolve, 2));
    await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'mse://gone_b', mseId: 'gone_b', frameId: 2, isMse: true, tabId: FRAME_PROBE_TAB, filename: 'c.mp4', requestId: 'req-join-1' }
    });
    await listing;
    await new Promise((resolve) => setTimeout(resolve, MSE_REMOVAL_SETTLE_MS));
  });
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:keep_a']);
  assert.equal(mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length >= broadcastsBefore + 1, true);
});

test('service_worker export failure joining an in-flight listing still gets a fresh probe for a late dead capture', async () => {
  seedFrameRecords(FRAME_PROBE_TAB, ['0:keep_a']);
  const broadcastsBefore = mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length;
  let gone = false;
  await withProbeResponder(async (_tabId, frameId) => {
    await new Promise((resolve) => setTimeout(resolve, FRAME_PROBE_RACE_DELAY_MS));
    return frameId === 2 && gone ? Promise.reject(new Error('no receiver')) : { ok: true, mseIds: ['keep_a', 'late_b'] };
  }, async () => {
    const listing = listFrameProbeTab();
    await new Promise((resolve) => setTimeout(resolve, 2));
    // The frame dies and its capture shows up after the in-flight run took its snapshot.
    gone = true;
    const records = sessionStore.get(`${STORAGE_KEYS.TAB_MSE_PREFIX}${FRAME_PROBE_TAB}`);
    records.push({ url: 'mse://late_b', type: 'video', isMse: true, mseId: 'late_b', frameId: 2, videoMime: 'video/mp4', capturedAt: FRAME_PROBE_OLD_CAPTURED_AT });
    await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'mse://late_b', mseId: 'late_b', frameId: 2, isMse: true, tabId: FRAME_PROBE_TAB, filename: 'c.mp4', requestId: 'req-join-2' }
    });
    await listing;
    await new Promise((resolve) => setTimeout(resolve, MSE_REMOVAL_SETTLE_MS * 2));
  });
  assert.deepEqual(storedMseIds(FRAME_PROBE_TAB), ['0:keep_a']);
  assert.equal(mediaUpdatedBroadcasts(FRAME_PROBE_TAB).length >= broadcastsBefore + 1, true);
});

const CAPTURE_SETTLE_MS = 40;
const CAPTURE_TAB_BASE = 9100;
const CAPTURE_BIG_URL_CHARS = 10000;

/**
 * Feeds one successful media response to the webRequest capture listener.
 * @param {number} tabId
 * @param {string} url
 */
function fireCapturedResponse(tabId, url) {
  for (const handler of headersReceivedHandlers) {
    handler({
      tabId,
      url,
      statusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: 'video/mp4' },
        { name: 'Content-Length', value: '5000000' }
      ]
    });
  }
}

/**
 * Sends one MSE stream summary the way the content bridge does.
 * @param {number} tabId
 * @param {object} stream
 */
function fireMseSummary(tabId, stream) {
  for (const handler of messageHandlers) {
    handler({ type: MESSAGE_TYPES.MSE_STREAM_UPDATED, stream }, { tab: { id: tabId }, frameId: 0 }, () => {});
  }
}

const settleCapture = () => new Promise((resolve) => setTimeout(resolve, CAPTURE_SETTLE_MS));
const storedNetwork = (tabId) => sessionStore.get(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}${tabId}`) || [];
const storedMse = (tabId) => sessionStore.get(`${STORAGE_KEYS.TAB_MSE_PREFIX}${tabId}`) || [];

test('service_worker drops a captured network URL longer than the URL cap and keeps a normal one', async () => {
  const tabId = CAPTURE_TAB_BASE + 1;
  fireCapturedResponse(tabId, `https://cdn.example.com/${'a'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}.mp4`);
  fireCapturedResponse(tabId, 'https://cdn.example.com/ok.mp4');
  await settleCapture();
  assert.deepEqual(storedNetwork(tabId).map((item) => item.url), ['https://cdn.example.com/ok.mp4']);
});

test('service_worker empties an over-long referer on a captured network entry', async () => {
  const tabId = CAPTURE_TAB_BASE + 2;
  for (const handler of headersReceivedHandlers) {
    handler({
      tabId,
      url: 'https://cdn.example.com/clip.mp4',
      statusCode: 200,
      documentUrl: `https://page.example.com/${'d'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}`,
      responseHeaders: [{ name: 'Content-Type', value: 'video/mp4' }, { name: 'Content-Length', value: '5000000' }]
    });
  }
  await settleCapture();
  assert.equal(storedNetwork(tabId).length, 1);
  assert.equal(storedNetwork(tabId)[0].referer, '');
});

test('service_worker truncates a long MSE title and empties an over-long pageUrl and url', async () => {
  const tabId = CAPTURE_TAB_BASE + 3;
  fireMseSummary(tabId, {
    mseId: 'mse_long',
    url: `https://cdn.example.com/${'u'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}`,
    mimeType: 'video/mp4',
    videoMime: 'video/mp4',
    totalBytes: 1000,
    title: 't'.repeat(LIMITS.MAX_CAPTURED_TITLE_CHARS * 20),
    pageUrl: `https://page.example.com/${'p'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}`
  });
  await settleCapture();
  const [entry] = storedMse(tabId);
  assert.ok(entry);
  assert.equal(entry.title.length, LIMITS.MAX_CAPTURED_TITLE_CHARS);
  assert.equal(entry.referer, '');
  assert.equal(entry.url, `${MSE_CONSTANTS.URL_PREFIX}mse_long`);
});

test('service_worker ignores an MSE summary whose id exceeds the id bound', async () => {
  const tabId = CAPTURE_TAB_BASE + 4;
  fireMseSummary(tabId, { mseId: 'x'.repeat(MSE_CONSTANTS.MAX_MSE_ID_LENGTH + 1), mimeType: 'video/mp4', totalBytes: 1 });
  await settleCapture();
  assert.deepEqual(storedMse(tabId), []);
});

test('service_worker keeps the stored network list under the per-tab byte budget, evicting the oldest first', async () => {
  const tabId = CAPTURE_TAB_BASE + 5;
  const total = Math.ceil(LIMITS.MAX_CAPTURED_BYTES_PER_TAB / CAPTURE_BIG_URL_CHARS) + 20;
  for (let i = 0; i < total; i += 1) {
    fireCapturedResponse(tabId, `https://cdn.example.com/${String(i).padStart(4, '0')}/${'b'.repeat(CAPTURE_BIG_URL_CHARS)}.mp4`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await settleCapture();
  const list = storedNetwork(tabId);
  assert.ok(list.length > 0 && list.length < total);
  assert.equal(JSON.stringify(list).length <= LIMITS.MAX_CAPTURED_BYTES_PER_TAB, true);
  assert.ok(list[0].url.includes(`/${String(total - 1).padStart(4, '0')}/`), 'the newest entry is kept first');
  assert.equal(list.some((item) => item.url.includes('/0000/')), false, 'the oldest entry is evicted');
});

test('service_worker keeps the stored MSE list under the per-tab byte budget', async () => {
  const tabId = CAPTURE_TAB_BASE + 6;
  const total = Math.ceil(LIMITS.MAX_CAPTURED_BYTES_PER_TAB / CAPTURE_BIG_URL_CHARS) + 20;
  for (let i = 0; i < total; i += 1) {
    fireMseSummary(tabId, {
      mseId: `mse_${i}`,
      mimeType: 'video/mp4',
      videoMime: 'video/mp4',
      totalBytes: 1000,
      title: 'x'.repeat(LIMITS.MAX_CAPTURED_TITLE_CHARS),
      pageUrl: `https://page.example.com/${'p'.repeat(CAPTURE_BIG_URL_CHARS)}`
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await settleCapture();
  const list = storedMse(tabId);
  assert.ok(list.length > 0 && list.length < total);
  assert.equal(JSON.stringify(list).length <= LIMITS.MAX_CAPTURED_BYTES_PER_TAB, true);
  assert.equal(list[0].mseId, `mse_${total - 1}`);
});

test('service_worker survives a rejected session write during capture and captures again once writes succeed', async () => {
  const tabId = CAPTURE_TAB_BASE + 7;
  sessionSetFailure = () => true;
  fireCapturedResponse(tabId, 'https://cdn.example.com/first.mp4');
  fireMseSummary(tabId, { mseId: 'mse_quota', mimeType: 'video/mp4', videoMime: 'video/mp4', totalBytes: 10 });
  await settleCapture();
  assert.deepEqual(storedNetwork(tabId), []);
  assert.deepEqual(storedMse(tabId), []);
  sessionSetFailure = null;
  fireCapturedResponse(tabId, 'https://cdn.example.com/second.mp4');
  fireMseSummary(tabId, { mseId: 'mse_ok', mimeType: 'video/mp4', videoMime: 'video/mp4', totalBytes: 10 });
  await settleCapture();
  assert.deepEqual(storedNetwork(tabId).map((item) => item.url), ['https://cdn.example.com/second.mp4']);
  assert.deepEqual(storedMse(tabId).map((item) => item.mseId), ['mse_ok']);
});

test('service_worker keeps a built blob and reports success when only the blob-key write is rejected', async () => {
  sessionSetFailure = (entries) => Object.keys(entries).some((key) => key.startsWith(STORAGE_KEYS.DOWNLOAD_BLOB_PREFIX));
  downloadSearchState = 'in_progress';
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/hls/quota.m3u8',
      playlistUrl: 'https://cdn.example.com/hls/quota.m3u8',
      isStream: true,
      filename: 'quota.mp4'
    }
  });
  assert.equal(resp.ok, true);
  assert.equal(offscreenMessages.some((m) => m.type === MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB), false);
  const finished = runtimeBroadcasts.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_FINISHED);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].ok, true);
  // The completed download still releases its blob although the key was never stored.
  for (const listener of downloadChangedHandlers) {
    listener({ id: resp.downloadId, state: { current: 'complete' } });
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(offscreenMessages.some(
    (m) => m.type === MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB && m.blobUrl === 'blob:chrome-extension://id/1'
  ));
});

test('service_worker fails OPEN_STREAM_SAVER through the error response when the job write is rejected', async () => {
  let tabsCreated = 0;
  globalThis.chrome.tabs.create = async (opts) => {
    tabsCreated += 1;
    return { id: 710, ...opts };
  };
  try {
    sessionSetFailure = (entries) => Object.keys(entries).some((key) => key.startsWith(STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX));
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.OPEN_STREAM_SAVER,
      payload: { url: 'https://cdn.example.com/big/master.m3u8', isStream: true, filename: 'big.mp4' }
    });
    assert.equal(resp.ok, false);
    assert.equal(typeof resp.error, 'string');
    assert.equal(tabsCreated, 0);
  } finally {
    delete globalThis.chrome.tabs.create;
  }
});

const DNR_REFERER = 'https://page.example.com/watch';

/**
 * Returns the request domains of every extension-initiator rule added since dnrUpdates was last cleared.
 * @returns {string[][]}
 */
function addedRequestDomains() {
  return dnrUpdates
    .flatMap((update) => update.addRules || [])
    .map((rule) => rule.condition.requestDomains || []);
}

test('service_worker scopes a stream download rule to the variant, audio and segment hosts it inspected', async () => {
  const masterUrl = 'https://cdn.example.com/hls/dnr_master.m3u8';
  const variantUrl = 'https://video.vcdn.net/v/720.m3u8';
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key === masterUrl) {
      return {
        ok: true,
        status: 200,
        text: async () => [
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",LANGUAGE="en",DEFAULT=YES,URI="https://audio.acdn.org/a/en.m3u8"',
          '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"',
          variantUrl
        ].join('\n')
      };
    }
    if (key === variantUrl) {
      return {
        ok: true,
        status: 200,
        text: async () => ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXTINF:4,', 'https://seg.scdn.io/s/1.ts', '#EXT-X-ENDLIST'].join('\n')
      };
    }
    throw new Error(`Unexpected fetch URL: ${key}`);
  };
  dnrUpdates.length = 0;
  const inspect = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.INSPECT_HLS, url: masterUrl, referer: DNR_REFERER });
  assert.equal(inspect.ok, true);
  // The variant sample fetch runs under its own rule scoped to the variant host.
  assert.ok(addedRequestDomains().some((domains) => domains.includes('video.vcdn.net')));

  dnrUpdates.length = 0;
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: masterUrl, playlistUrl: masterUrl, isStream: true, filename: 'dnr.mp4', referer: DNR_REFERER }
  });
  assert.equal(resp.ok, true);
  const [domains] = addedRequestDomains();
  for (const host of ['cdn.example.com', 'page.example.com', 'video.vcdn.net', 'audio.acdn.org', 'seg.scdn.io']) {
    assert.equal(domains.includes(host), true, host);
  }
});

test('service_worker adds the playlist and audio payload hosts to the stream rule without any inspection', async () => {
  dnrUpdates.length = 0;
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://quality.qcdn.net/v/1080.m3u8',
      playlistUrl: 'https://master.mcdn.org/hls/never_inspected.m3u8',
      audioUrl: 'https://audio.acdn2.io/a.m3u8',
      isStream: true,
      filename: 'plain.mp4',
      referer: DNR_REFERER
    }
  });
  assert.equal(resp.ok, true);
  const [domains] = addedRequestDomains();
  for (const host of ['quality.qcdn.net', 'master.mcdn.org', 'audio.acdn2.io']) {
    assert.equal(domains.includes(host), true, host);
  }
});

test('service_worker keeps separate rules for two concurrent stream jobs on different hosts', async () => {
  dnrUpdates.length = 0;
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  offscreenResponder = async () => {
    await gate;
    return { ok: true, blobUrl: 'blob:chrome-extension://id/1', outputExtension: 'mp4' };
  };
  const first = dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: 'https://a.one-host.test/m.m3u8', isStream: true, filename: 'one.mp4', referer: 'https://one-page.test/p', audioUrl: 'https://aud.one-audio.test/a.m3u8' }
  });
  const second = dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: 'https://b.two-host.test/m.m3u8', isStream: true, filename: 'two.mp4', referer: 'https://two-page.test/p', audioUrl: 'https://aud.two-audio.test/a.m3u8' }
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  release();
  await Promise.all([first, second]);
  const rules = dnrUpdates.flatMap((update) => update.addRules || []);
  const oneRule = rules.find((rule) => rule.condition.requestDomains.includes('a.one-host.test'));
  const twoRule = rules.find((rule) => rule.condition.requestDomains.includes('b.two-host.test'));
  assert.ok(oneRule && twoRule && oneRule.id !== twoRule.id);
  assert.equal(oneRule.condition.requestDomains.includes('aud.one-audio.test'), true);
  assert.equal(oneRule.condition.requestDomains.includes('aud.two-audio.test'), false);
  assert.equal(twoRule.condition.requestDomains.includes('aud.two-audio.test'), true);
  assert.equal(twoRule.condition.requestDomains.includes('b.two-host.test') && oneRule.condition.requestDomains.includes('b.two-host.test'), false);
});

/**
 * Runs a live-record stream download whose offscreen build returns the given end reason.
 * @param {unknown} liveEndReason
 * @returns {Promise<{ resp: object, finished: object }>}
 */
async function recordLiveWithEndReason(liveEndReason) {
  offscreenResponder = async () => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/1',
    outputExtension: 'ts',
    liveEndReason
  });
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/live/end_reason.m3u8',
      isStream: true,
      recordLive: true,
      filename: 'live.ts',
      requestId: `req-live-${String(liveEndReason)}`
    }
  });
  const finished = runtimeBroadcasts.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_FINISHED).pop();
  return { resp, finished };
}

test('service_worker forwards a known liveEndReason to the download response and the finished broadcast', async () => {
  for (const reason of Object.values(LIVE_RECORD_END_REASONS)) {
    runtimeBroadcasts.length = 0;
    const { resp, finished } = await recordLiveWithEndReason(reason);
    assert.equal(resp.ok, true);
    assert.equal(resp.liveEndReason, reason);
    assert.equal(finished.ok, true);
    assert.equal(finished.liveEndReason, reason);
  }
});

test('service_worker drops an unknown or mistyped liveEndReason', async () => {
  for (const reason of ['bogus', 42, null, undefined, { size_cap: true }]) {
    runtimeBroadcasts.length = 0;
    const { resp, finished } = await recordLiveWithEndReason(reason);
    assert.equal(resp.ok, true);
    assert.equal('liveEndReason' in resp, false);
    assert.equal('liveEndReason' in finished, false);
  }
});

/**
 * Runs a stream download whose offscreen build returns extra completion fields.
 * @param {object} extra
 * @param {string} tag
 * @returns {Promise<{ resp: object, finished: object }>}
 */
async function recordLiveWithExtras(extra, tag) {
  offscreenResponder = async () => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/1',
    outputExtension: 'ts',
    ...extra
  });
  runtimeBroadcasts.length = 0;
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: `https://cdn.example.com/live/extras_${tag}.m3u8`,
      isStream: true,
      recordLive: true,
      filename: 'live.ts',
      requestId: `req-extras-${tag}`
    }
  });
  const finished = runtimeBroadcasts.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_FINISHED).pop();
  return { resp, finished };
}

test('service_worker forwards liveSkippedSegments and segmentsTruncated when valid', async () => {
  const { resp, finished } = await recordLiveWithExtras({ liveSkippedSegments: 3, segmentsTruncated: true }, 'valid');
  assert.equal(resp.ok, true);
  assert.equal(resp.liveSkippedSegments, 3);
  assert.equal(resp.segmentsTruncated, true);
  assert.equal(finished.liveSkippedSegments, 3);
  assert.equal(finished.segmentsTruncated, true);
});

test('service_worker omits invalid liveSkippedSegments and segmentsTruncated', async () => {
  const invalid = [
    { liveSkippedSegments: 0, segmentsTruncated: false },
    { liveSkippedSegments: -2, segmentsTruncated: 'true' },
    { liveSkippedSegments: 1.5, segmentsTruncated: 1 },
    { liveSkippedSegments: '4', segmentsTruncated: null },
    { liveSkippedSegments: Number.MAX_SAFE_INTEGER + 2 },
    {}
  ];
  for (const [index, extra] of invalid.entries()) {
    const { resp, finished } = await recordLiveWithExtras(extra, `bad${index}`);
    assert.equal(resp.ok, true);
    for (const message of [resp, finished]) {
      assert.equal('liveSkippedSegments' in message, false);
      assert.equal('segmentsTruncated' in message, false);
    }
  }
});

test('service_worker skips download history for an incognito sender tab', async () => {
  await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY });
  const extUrl = globalThis.chrome.runtime.getURL('popup/popup.html');
  const resp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/priv/clip.mp4', filename: 'private-clip', requestId: 'req-incog-sender' }
    },
    { tab: { id: 31, incognito: true }, url: extUrl }
  );
  assert.equal(resp.ok, true);
  const hist = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  assert.equal(hist.history.length, 0);
});

test('service_worker skips download history when chrome.tabs.get reports an incognito tab', async () => {
  await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY });
  const originalGet = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async (tabId) => ({ id: tabId, incognito: tabId === 77 });
  try {
    const priv = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/priv/a.mp4', filename: 'a', requestId: 'req-incog-id', tabId: 77 }
    });
    assert.equal(priv.ok, true);
    let hist = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
    assert.equal(hist.history.length, 0);
    const normal = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/pub/b.mp4', filename: 'b', requestId: 'req-normal-id', tabId: 78 }
    });
    assert.equal(normal.ok, true);
    hist = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
    assert.equal(hist.history.length, 1);
  } finally {
    if (originalGet === undefined) {
      delete globalThis.chrome.tabs.get;
    } else {
      globalThis.chrome.tabs.get = originalGet;
    }
  }
});

test('service_worker still records history when the originating tab cannot be determined', async () => {
  await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY });
  const originalGet = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async () => {
    throw new Error('No tab with id');
  };
  try {
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/pub/c.mp4', filename: 'c', requestId: 'req-unknown-tab', tabId: 5 }
    });
    assert.equal(resp.ok, true);
    const hist = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
    assert.equal(hist.history.length, 1);
  } finally {
    if (originalGet === undefined) {
      delete globalThis.chrome.tabs.get;
    } else {
      globalThis.chrome.tabs.get = originalGet;
    }
  }
});

test('service_worker does not remember inspected related URLs longer than the URL cap', async () => {
  const masterUrl = 'https://cdn.example.com/hls/longurl_master.m3u8';
  const longVariant = `https://long.vcdn.net/${'v'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}.m3u8`;
  globalThis.fetch = async (url) => {
    const key = String(url);
    if (key === masterUrl) {
      return {
        ok: true,
        status: 200,
        text: async () => ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720', longVariant].join('\n')
      };
    }
    return { ok: true, status: 200, text: async () => ['#EXTM3U', '#EXTINF:4,', 'https://seg.longseg.io/1.ts', '#EXT-X-ENDLIST'].join('\n') };
  };
  const inspect = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.INSPECT_HLS, url: masterUrl, referer: DNR_REFERER });
  assert.equal(inspect.ok, true);
  dnrUpdates.length = 0;
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: masterUrl, playlistUrl: masterUrl, isStream: true, filename: 'long.mp4', referer: DNR_REFERER }
  });
  const [domains] = addedRequestDomains();
  assert.equal(domains.includes('long.vcdn.net'), false);
});

const OFFSCREEN_SENDER = { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/src/offscreen/offscreen.html' };

/**
 * Runs a stream download with a Referer rule and calls `duringBuild` while the offscreen build is
 * in flight, so the job's requestId and rule exist. Resolves with what the callback returned and the
 * download response.
 * @param {string} requestId
 * @param {(ctx: { ruleId: number }) => Promise<any>} duringBuild
 * @param {object} [extraResult] Extra fields of the offscreen build result.
 * @returns {Promise<{ during: any, resp: object, ruleId: number | undefined }>}
 */
async function runJobWithRule(requestId, duringBuild, extraResult = {}) {
  let during;
  let ruleId;
  offscreenResponder = async (msg) => {
    if (msg.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD) {
      return { ok: true };
    }
    ruleId = [...dnrLiveRules.keys()].pop();
    during = await duringBuild({ ruleId });
    return { ok: true, blobUrl: 'blob:chrome-extension://id/1', outputExtension: 'mp4', ...extraResult };
  };
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/hls/ext_scope.m3u8',
      playlistUrl: 'https://cdn.example.com/hls/ext_scope.m3u8',
      isStream: true,
      filename: 'scope.mp4',
      requestId,
      referer: 'https://example.com/watch'
    }
  });
  return { during, resp, ruleId };
}

function extendMessage(requestId, urls) {
  return { type: MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE, requestId, urls };
}

test('service_worker extends the Referer rule of a running job from its own offscreen document', async () => {
  dnrLiveRules.clear();
  const { during, resp, ruleId } = await runJobWithRule('req-ext-1', async ({ ruleId: id }) => {
    const answer = await dispatchRuntimeMessage(
      extendMessage('req-ext-1', ['https://seg.cdn-ext.net/a.ts', 'https://seg.cdn-ext.net/b.ts', 'https://key.cdn-ext.net/k']),
      OFFSCREEN_SENDER
    );
    return { answer, domains: dnrLiveRules.get(id).condition.requestDomains };
  });
  assert.equal(resp.ok, true);
  assert.deepEqual(during.answer, { ok: true, added: 2 });
  assert.equal(during.domains.includes('seg.cdn-ext.net'), true);
  assert.equal(during.domains.includes('key.cdn-ext.net'), true);
  // The rule is gone after the job, and the job is no longer known.
  assert.equal(dnrLiveRules.has(ruleId), false);
  const after = await dispatchRuntimeMessage(extendMessage('req-ext-1', ['https://x.cdn-ext.net/a.ts']), OFFSCREEN_SENDER);
  assert.deepEqual(after, { ok: false });
});

test('service_worker refuses an extension request from a content script, a web page or another extension page', async () => {
  dnrLiveRules.clear();
  const { during } = await runJobWithRule('req-ext-2', async ({ ruleId }) => {
    const before = dnrLiveRules.get(ruleId).condition.requestDomains.length;
    const urls = ['https://evil.cdn-ext.net/a.ts'];
    const answers = {
      contentScript: await dispatchRuntimeMessage(extendMessage('req-ext-2', urls), { tab: { id: 5, url: 'https://evil.example.org/' }, url: 'https://evil.example.org/', frameId: 0 }),
      webPage: await dispatchRuntimeMessage(extendMessage('req-ext-2', urls), { url: 'https://evil.example.org/page' }),
      otherExtension: await dispatchRuntimeMessage(extendMessage('req-ext-2', urls), { id: 'other-ext', url: 'chrome-extension://other-ext/x.html' }),
      popup: await dispatchRuntimeMessage(extendMessage('req-ext-2', urls), { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/src/popup/popup.html' }),
      extensionTab: await dispatchRuntimeMessage(extendMessage('req-ext-2', urls), { id: 'test-ext-id', tab: { id: 6 }, url: OFFSCREEN_SENDER.url })
    };
    return { answers, unchanged: dnrLiveRules.get(ruleId).condition.requestDomains.length === before };
  });
  for (const answer of Object.values(during.answers)) {
    assert.equal(answer.ok, false);
  }
  assert.equal(during.unchanged, true);
});

test('service_worker refuses an extension request for an unknown requestId and a malformed URL list', async () => {
  dnrLiveRules.clear();
  const { during } = await runJobWithRule('req-ext-3', async () => ({
    unknown: await dispatchRuntimeMessage(extendMessage('not-a-job', ['https://s.cdn-ext.net/a.ts']), OFFSCREEN_SENDER),
    noList: await dispatchRuntimeMessage({ type: MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE, requestId: 'req-ext-3', urls: 'https://s.cdn-ext.net/a.ts' }, OFFSCREEN_SENDER),
    badId: await dispatchRuntimeMessage({ type: MESSAGE_TYPES.OFFSCREEN_EXTEND_REFERER_SCOPE, requestId: 7, urls: [] }, OFFSCREEN_SENDER)
  }));
  assert.deepEqual(during.unknown, { ok: false });
  assert.deepEqual(during.noList, { ok: false });
  assert.deepEqual(during.badId, { ok: false });
});

test('service_worker caps the URL list and drops oversized or non-string entries', async () => {
  dnrLiveRules.clear();
  const { during } = await runJobWithRule('req-ext-4', async ({ ruleId }) => {
    const longUrl = `https://long.cdn-ext.net/${'a'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS)}`;
    const answerBad = await dispatchRuntimeMessage(extendMessage('req-ext-4', [longUrl, 12, null, {}, 'https://ok.cdn-ext.net/a.ts']), OFFSCREEN_SENDER);
    const domains = dnrLiveRules.get(ruleId).condition.requestDomains;
    // Only the first MAX_REFERER_SCOPE_EXTEND_URLS entries are considered: the host in the last slot is ignored.
    const many = Array.from({ length: LIMITS.MAX_REFERER_SCOPE_EXTEND_URLS }, () => 'https://filler.example.com/s.ts');
    many.push('https://beyond.cdn-ext.net/s.ts');
    const answerMany = await dispatchRuntimeMessage(extendMessage('req-ext-4', many), OFFSCREEN_SENDER);
    return { answerBad, answerMany, domains, finalDomains: dnrLiveRules.get(ruleId).condition.requestDomains };
  });
  assert.deepEqual(during.answerBad, { ok: true, added: 1 });
  assert.equal(during.domains.includes('long.cdn-ext.net'), false);
  assert.equal(during.domains.includes('ok.cdn-ext.net'), true);
  assert.equal(during.answerMany.ok, true);
  assert.equal(during.finalDomains.includes('beyond.cdn-ext.net'), false);
});

test('service_worker clears the requestId to rule map when the build fails or is cancelled', async () => {
  dnrLiveRules.clear();
  // Failure path.
  let failedRule;
  offscreenResponder = async (msg) => {
    if (msg.type === MESSAGE_TYPES.OFFSCREEN_CANCEL_BUILD) {
      return { ok: true };
    }
    failedRule = [...dnrLiveRules.keys()].pop();
    const inside = await dispatchRuntimeMessage(extendMessage('req-ext-5', ['https://f.cdn-ext.net/a.ts']), OFFSCREEN_SENDER);
    assert.equal(inside.ok, true);
    return { ok: false, error: 'HLS_ERROR' };
  };
  const failed = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/hls/fail_scope.m3u8',
      playlistUrl: 'https://cdn.example.com/hls/fail_scope.m3u8',
      isStream: true,
      filename: 'f.mp4',
      requestId: 'req-ext-5',
      referer: 'https://example.com/watch'
    }
  });
  assert.equal(failed.ok, false);
  assert.equal(dnrLiveRules.has(failedRule), false);
  assert.deepEqual(await dispatchRuntimeMessage(extendMessage('req-ext-5', ['https://f2.cdn-ext.net/a.ts']), OFFSCREEN_SENDER), { ok: false });

  // Cancellation path: the cancel lands while the build is in flight.
  const cancelled = await runJobWithRule('req-ext-6', async () => {
    await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CANCEL_DOWNLOAD, requestId: 'req-ext-6' });
    return null;
  });
  assert.equal(cancelled.resp.ok, false);
  assert.equal(dnrLiveRules.has(cancelled.ruleId), false);
  assert.deepEqual(await dispatchRuntimeMessage(extendMessage('req-ext-6', ['https://c.cdn-ext.net/a.ts']), OFFSCREEN_SENDER), { ok: false });
});

test('service_worker forwards a positive finite excludedDurationSec and drops invalid values', async () => {
  const good = await recordLiveWithExtras({ excludedDurationSec: 30.5 }, 'excl-ok');
  assert.equal(good.resp.excludedDurationSec, 30.5);
  assert.equal(good.finished.excludedDurationSec, 30.5);
  const invalid = [0, -1, Number.NaN, Infinity, '30', null, true, {}];
  for (const [index, value] of invalid.entries()) {
    const { resp, finished } = await recordLiveWithExtras({ excludedDurationSec: value }, `excl-bad${index}`);
    assert.equal(resp.ok, true);
    assert.equal('excludedDurationSec' in resp, false);
    assert.equal('excludedDurationSec' in finished, false);
  }
});

test('the stateful session-rules mock is atomic and rejects a duplicate id like the browser', async () => {
  const dnr = globalThis.chrome.declarativeNetRequest;
  const rule = (id) => ({ id, priority: 1, action: { type: 'block' }, condition: { urlFilter: 'x' } });
  const baseline = dnrLiveRules.size;
  const probeId = 987650;
  await dnr.updateSessionRules({ addRules: [rule(probeId)] });
  try {
    await assert.rejects(
      dnr.updateSessionRules({ addRules: [rule(probeId)] }),
      /Rule with id 987650 does not have a unique ID\./
    );
    await assert.rejects(
      dnr.updateSessionRules({ addRules: [rule(987651), rule(987651)] }),
      /Rule with id 987651 does not have a unique ID\./
    );
    // A rejected call changes nothing, even for the valid rule that preceded the duplicate.
    assert.equal(dnrLiveRules.has(987651), false);
    assert.equal(dnrLiveRules.size, baseline + 1);
    // Removing and adding the same id in one call is allowed.
    await dnr.updateSessionRules({ removeRuleIds: [probeId], addRules: [rule(probeId)] });
    assert.equal(dnrLiveRules.has(probeId), true);
  } finally {
    await dnr.updateSessionRules({ removeRuleIds: [probeId] });
  }
});

test('service_worker forwards a positive safe integer liveCapBytes and drops invalid values', async () => {
  const cap = 3584 * 1024 * 1024;
  const good = await recordLiveWithExtras({ liveCapBytes: cap }, 'cap-ok');
  assert.equal(good.resp.liveCapBytes, cap);
  assert.equal(good.finished.liveCapBytes, cap);
  const bad = [0, -5, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, '1024', null, undefined, true];
  for (const [index, value] of bad.entries()) {
    const { resp, finished } = await recordLiveWithExtras({ liveCapBytes: value }, `cap-bad${index}`);
    assert.equal(resp.ok, true);
    assert.equal('liveCapBytes' in resp, false);
    assert.equal('liveCapBytes' in finished, false);
  }
});

test('service_worker overlay responses carry the completion extras of a tweet and a site download', async () => {
  const extras = { segmentsTruncated: true, excludedDurationSec: 42.5, liveSkippedSegments: 2 };
  const previousResponder = offscreenResponder;
  offscreenResponder = async () => ({
    ok: true,
    blobUrl: 'blob:chrome-extension://id/overlay-extras',
    outputExtension: 'mp4',
    ...extras
  });
  try {
    await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB, tabId: 118 });
    sessionStore.set('tab_media_118', [{
      url: 'https://video.twimg.com/ext_tw_video/888888/pl/master.m3u8',
      type: 'stream',
      isStream: true,
      ext: 'mp4',
      title: 'Master'
    }]);
    const tweetResp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
        payload: { requestId: 'req_overlay_extras_tw', mediaId: '888888', authorHandle: 'bob', tweetId: '43' }
      },
      { tab: { id: 118, url: 'https://x.com/bob/status/43' } }
    );
    assert.equal(tweetResp.ok, true);
    assert.equal(tweetResp.segmentsTruncated, true);
    assert.equal(tweetResp.excludedDurationSec, 42.5);
    assert.equal(tweetResp.liveSkippedSegments, 2);

    const siteResp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
        payload: {
          requestId: 'req_overlay_extras_site',
          directSrc: 'https://cdn.example.com/site/overlay_extras.m3u8',
          isStream: true,
          pageTitle: 'Page'
        }
      },
      { tab: { id: 118, url: 'https://example.com/watch' } }
    );
    assert.equal(siteResp.ok, true, JSON.stringify(siteResp));
    assert.equal(siteResp.segmentsTruncated, true);
    assert.equal(siteResp.excludedDurationSec, 42.5);
  } finally {
    offscreenResponder = previousResponder;
  }
});

test('service_worker drops an oversized captured Content-Type and extension but keeps the classified entry', async () => {
  const tabId = CAPTURE_TAB_BASE + 20;
  const hugeContentType = `video/${'x'.repeat(200 * 1024)}`;
  for (const handler of headersReceivedHandlers) {
    handler({
      tabId,
      url: 'https://cdn.example.com/stream-without-extension',
      statusCode: 200,
      responseHeaders: [
        { name: 'Content-Type', value: hugeContentType },
        { name: 'Content-Length', value: '5000000' }
      ]
    });
  }
  fireCapturedResponse(tabId, 'https://cdn.example.com/ok.mp4');
  await settleCapture();
  const entries = storedNetwork(tabId);
  const huge = entries.find((item) => item.url.endsWith('stream-without-extension'));
  assert.ok(huge, 'the classified entry is kept');
  assert.equal(huge.mimeType, '');
  assert.ok(huge.ext.length <= LIMITS.MAX_CAPTURED_EXT_CHARS);
  assert.ok(JSON.stringify(entries).length < LIMITS.MAX_CAPTURED_URL_CHARS);
  assert.ok(entries.some((item) => item.url.endsWith('ok.mp4') && item.mimeType === 'video/mp4'));
});

test('service_worker stores the complete size of a partial response and no size for a manifest', async () => {
  const receive = (url, statusCode, headers) => {
    for (const handler of headersReceivedHandlers) {
      handler({
        tabId: 612,
        statusCode,
        url,
        responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value }))
      });
    }
  };
  receive('https://cdn.example.com/range.mp4', 206, {
    'Content-Type': 'video/mp4',
    'Content-Length': '12288',
    'Content-Range': 'bytes 0-12287/5200000'
  });
  receive('https://cdn.example.com/master.m3u8', 200, {
    'Content-Type': 'application/vnd.apple.mpegurl',
    'Content-Length': '900'
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const stored = sessionStore.get(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}612`);
  const sizes = Object.fromEntries(stored.map((item) => [item.url, item.sizeBytes]));
  assert.equal(sizes['https://cdn.example.com/range.mp4'], 5200000);
  assert.equal(sizes['https://cdn.example.com/master.m3u8'], 0);
});

/** Fires a browser download change on every registered listener and lets the chains settle. */
async function fireDownloadChanged(delta) {
  for (const listener of downloadChangedHandlers) {
    listener(delta);
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const readHistory = () => localStore.get(STORAGE_KEYS.DOWNLOAD_HISTORY) || [];

const downloadClip = (payload = {}, sender = {}) => dispatchRuntimeMessage({
  type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
  payload: { url: 'https://cdn.example.com/media/clip.mp4', filename: 'clip.mp4', requestId: 'req-track', ...payload }
}, sender);

test('service_worker records a download in progress and follows it to an interruption', async () => {
  downloadSearchState = 'in_progress';
  const resp = await downloadClip({ tabId: 9, convertTo: '' });
  assert.equal(resp.ok, true);
  assert.equal(readHistory()[0].state, DOWNLOAD_STATES.IN_PROGRESS);
  assert.equal(readHistory()[0].downloadId, resp.downloadId);
  assert.equal(readHistory()[0].ok, true);

  await fireDownloadChanged({ id: resp.downloadId, state: { current: 'interrupted' }, error: { current: 'NETWORK_FAILED' } });

  assert.equal(readHistory()[0].state, DOWNLOAD_STATES.INTERRUPTED);
  assert.equal(readHistory()[0].ok, false);
  assert.equal(readHistory()[0].error, DOWNLOAD_ERROR_CODES.NETWORK);
  const expected = {
    type: MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED,
    downloadId: resp.downloadId,
    requestId: 'req-track',
    state: DOWNLOAD_STATES.INTERRUPTED,
    error: DOWNLOAD_ERROR_CODES.NETWORK
  };
  assert.deepEqual(runtimeBroadcasts.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED), [expected]);
  assert.deepEqual(tabStateMessages, [{ tabId: 9, msg: expected }]);
});

test('service_worker stores nothing identifying for a private download', async () => {
  downloadSearchState = 'in_progress';
  const resp = await downloadClip({ referer: 'https://private.example.com/page' }, {
    id: 'test-ext-id',
    url: 'chrome-extension://test-ext-id/src/popup/popup.html',
    tab: { id: 5, incognito: true }
  });
  assert.equal(resp.ok, true);
  assert.equal(readHistory().length, 0);
  const record = sessionStore.get(`${STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX}${resp.downloadId}`);
  assert.equal(record.historyId, '');
  assert.equal(record.retry, null);
  assert.doesNotMatch(JSON.stringify(record), /example\.com|clip/);
});

test('service_worker follows an offscreen download without creating a history entry', async () => {
  downloadSearchState = 'in_progress';
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: { subtitleUrl: 'https://cdn.example.com/subs/fr.m3u8', requestId: 'req-sub', tabId: 31 }
  });
  assert.equal(resp.ok, true);
  await fireDownloadChanged({ id: resp.downloadId, state: { current: 'complete' } });
  assert.equal(readHistory().length, 0);
  assert.deepEqual(tabStateMessages.map((m) => [m.tabId, m.msg.requestId, m.msg.state]), [[31, 'req-sub', DOWNLOAD_STATES.COMPLETE]]);
});

test('service_worker reconciles entries in progress before listing the history', async () => {
  localStore.set(STORAGE_KEYS.DOWNLOAD_HISTORY, [
    { id: 'a', state: DOWNLOAD_STATES.IN_PROGRESS, downloadId: 41, ok: true, timestamp: Date.now() },
    { id: 'b', state: DOWNLOAD_STATES.IN_PROGRESS, downloadId: null, ok: true, timestamp: Date.now() },
    { id: 'legacy', ok: true, timestamp: 1 }
  ]);
  downloadSearchState = 'complete';
  const resp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  assert.equal(resp.ok, true);
  assert.deepEqual(resp.history.map((entry) => entry.state), [DOWNLOAD_STATES.COMPLETE, DOWNLOAD_STATES.UNKNOWN, undefined]);
});

test('service_worker SHOW_DOWNLOAD reveals the file of a history entry and reports a missing one', async () => {
  const originalSearch = globalThis.chrome.downloads.search;
  const shown = [];
  const now = Date.now();
  const startedLater = new Date(now + LIMITS.DOWNLOAD_ID_START_TOLERANCE_MS * 2).toISOString();
  globalThis.chrome.downloads.show = async (id) => shown.push(id);
  localStore.set(STORAGE_KEYS.DOWNLOAD_HISTORY, [
    { id: 'plain', downloadId: 4, timestamp: now },
    { id: 'retried', downloadId: 5, downloadIdSetAt: now + LIMITS.DOWNLOAD_ID_START_TOLERANCE_MS * 2, timestamp: now },
    { id: 'no-download', downloadId: null, timestamp: now }
  ]);
  try {
    const show = (historyId, sender) => dispatchRuntimeMessage({ type: MESSAGE_TYPES.SHOW_DOWNLOAD, historyId }, sender);
    const missing = { ok: false, error: 'DOWNLOAD_FILE_MISSING' };
    globalThis.chrome.downloads.search = async ({ id }) => [{ id }];
    assert.deepEqual(await show('plain'), { ok: true });
    assert.deepEqual(await show('no-download'), missing);
    assert.deepEqual(await show('unknown'), missing);
    assert.deepEqual(await show(undefined), missing);

    globalThis.chrome.downloads.search = async ({ id }) => [{ id, startTime: startedLater }];
    // The id of "plain" now belongs to a later download; "retried" received its id that late.
    assert.deepEqual(await show('plain'), missing);
    assert.deepEqual(await show('retried'), { ok: true });

    globalThis.chrome.downloads.search = async ({ id }) => [{ id, exists: false }];
    assert.deepEqual(await show('plain'), missing);
    globalThis.chrome.downloads.search = async () => [];
    assert.deepEqual(await show('plain'), missing);

    const fromPage = await show('plain', { id: 'test-ext-id', url: 'https://example.com/', tab: { id: 1 } });
    assert.equal(fromPage.error, 'FORBIDDEN_SENDER');
    assert.deepEqual(shown, [4, 5]);
  } finally {
    globalThis.chrome.downloads.search = originalSearch;
    delete globalThis.chrome.downloads.show;
  }
});

test('service_worker treats a closed Save As dialog as a cancellation, not a failure', async () => {
  const originalDownload = globalThis.chrome.downloads.download;
  globalThis.chrome.downloads.download = async () => {
    throw new Error('Download canceled by the user');
  };
  try {
    const resp = await downloadClip({ saveAs: true });
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'DOWNLOAD_CANCELLED');
    assert.equal(readHistory().length, 0);
  } finally {
    globalThis.chrome.downloads.download = originalDownload;
  }
});

test('service_worker routes subtitle progress to the tab the popup names', async () => {
  let release;
  offscreenResponder = (msg) => (msg.type === MESSAGE_TYPES.OFFSCREEN_BUILD_SUBTITLE_BLOB
    ? new Promise((resolve) => { release = resolve; })
    : Promise.resolve({ ok: true }));
  const pending = dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: { subtitleUrl: 'https://cdn.example.com/subs/fr.m3u8', requestId: 'req-sub-tab', tabId: 33 }
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = tabMessages.length;
  await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_ACTIVE_BUILDS });
  for (const handler of messageHandlers) {
    handler({ type: MESSAGE_TYPES.DOWNLOAD_PROGRESS, requestId: 'req-sub-tab', done: 1, total: 2 }, {}, () => {});
  }
  release({ ok: true, blobUrl: 'blob:chrome-extension://id/sub-tab', outputExtension: 'vtt' });
  await pending;
  assert.equal(tabMessages[before].tabId, 33);
});

test('service_worker answers START_BATCH_QUEUE once running, refuses a second one and keeps private items out of history', async () => {
  const originalDownload = globalThis.chrome.downloads.download;
  globalThis.chrome.tabs.get = async (tabId) => ({ id: tabId, incognito: tabId === 66 });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.chrome.downloads.download = async (opts) => {
    await gate;
    return originalDownload(opts);
  };
  try {
    const item = { url: 'https://cdn.example.com/media/private.mp4', filename: 'private.mp4', requestId: 'b1', tabId: 66 };
    const started = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.START_BATCH_QUEUE, items: [item] });
    assert.equal(started.ok, true);
    assert.equal(started.running, true);
    assert.equal(started.activeRequestId, 'b1');
    // The private window closes before its item is recorded.
    delete globalThis.chrome.tabs.get;

    const second = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.START_BATCH_QUEUE, items: [item] });
    assert.deepEqual([second.ok, second.error], [false, 'BATCH_ALREADY_RUNNING']);
    const invalid = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.START_BATCH_QUEUE, items: 'x' });
    assert.equal(invalid.ok, false);

    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const state = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_BATCH_QUEUE_STATE });
    assert.equal(state.running, false);
    assert.equal(state.startedCount, 1);
    assert.equal(readHistory().length, 0);
  } finally {
    release();
    globalThis.chrome.downloads.download = originalDownload;
    delete globalThis.chrome.tabs.get;
  }
});

/** Runs a direct download the server refuses, with the offscreen answer of the second attempt. */
async function runForbiddenDownload(fetchAnswer, payload = {}) {
  const originalSearch = globalThis.chrome.downloads.search;
  const erased = [];
  globalThis.chrome.downloads.erase = async ({ id }) => erased.push(id);
  // The first download is refused; the one saved from the Blob URL completes.
  globalThis.chrome.downloads.search = async ({ id }) => [id === 1
    ? { id, state: 'interrupted', error: 'SERVER_FORBIDDEN' }
    : { id, state: 'complete' }];
  offscreenResponder = async (msg) => (msg.type === MESSAGE_TYPES.OFFSCREEN_BUILD_FILE_BLOB ? fetchAnswer : { ok: true });
  try {
    const resp = await downloadClip({ referer: 'https://example.com/watch', ...payload });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const states = runtimeBroadcasts.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED);
    const fetches = offscreenMessages.filter((m) => m.type === MESSAGE_TYPES.OFFSCREEN_BUILD_FILE_BLOB);
    return { resp, states, fetches, erased };
  } finally {
    globalThis.chrome.downloads.search = originalSearch;
    delete globalThis.chrome.downloads.erase;
  }
}

test('service_worker saves a refused file through the offscreen fetch under the same history entry', async () => {
  const run = await runForbiddenDownload({ ok: true, blobUrl: 'blob:chrome-extension://id/file' });
  assert.equal(run.resp.ok, true);
  assert.equal('retry' in run.resp, false);
  assert.equal(run.fetches.length, 1);
  assert.equal(run.fetches[0].requestId, 'req-track');
  assert.equal(downloads.length, 2);
  assert.equal(downloads[1].url, 'blob:chrome-extension://id/file');
  assert.equal(downloads[1].filename, downloads[0].filename);
  assert.deepEqual(run.erased, [1]);
  assert.equal(readHistory().length, 1);
  assert.deepEqual([readHistory()[0].state, readHistory()[0].downloadId], [DOWNLOAD_STATES.COMPLETE, 2]);
  assert.deepEqual(run.states.map((m) => m.state), [DOWNLOAD_STATES.IN_PROGRESS, DOWNLOAD_STATES.COMPLETE]);
});

test('service_worker reports the refusal when the second attempt fails too', async () => {
  const run = await runForbiddenDownload({ ok: false, error: 'HTTP 500' });
  assert.equal(downloads.length, 1);
  assert.deepEqual(run.states.map((m) => [m.state, m.error]), [[DOWNLOAD_STATES.INTERRUPTED, DOWNLOAD_ERROR_CODES.FORBIDDEN]]);
  assert.equal(readHistory()[0].error, DOWNLOAD_ERROR_CODES.FORBIDDEN);
  assert.equal(runtimeBroadcasts.filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_FINISHED && !m.ok).length, 0);
});

test('service_worker does not fetch a refused file without a referer or after a Save As choice', async () => {
  for (const payload of [{ referer: '' }, { saveAs: true }]) {
    downloads.length = 0;
    offscreenMessages.length = 0;
    const run = await runForbiddenDownload({ ok: true, blobUrl: 'blob:chrome-extension://id/file' }, payload);
    assert.equal(run.fetches.length, 0, JSON.stringify(payload));
    assert.equal(readHistory()[0].state, DOWNLOAD_STATES.INTERRUPTED);
  }
});

/** Starts a stream download whose Blob URL is still being read, with a settable browser item. */
async function withPausableDownload(run) {
  const originalSearch = globalThis.chrome.downloads.search;
  let item = { state: 'in_progress' };
  globalThis.chrome.downloads.search = async ({ id }) => [{ id, ...item }];
  try {
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/hls/pause.m3u8', isStream: true, filename: 'pause.mp4' }
    });
    assert.equal(resp.ok, true);
    const id = resp.downloadId;
    await run({
      set: (next) => {
        item = next;
      },
      change: (delta) => fireDownloadChanged({ id, ...delta }),
      revokes: () => offscreenMessages.filter((m) => m.type === MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB).length
    });
  } finally {
    globalThis.chrome.downloads.search = originalSearch;
  }
}

const PAUSED = Object.freeze({ state: 'interrupted', paused: true, error: 'USER_CANCELED' });
const PAUSE_DELTA = Object.freeze({ state: { current: 'interrupted' }, paused: { current: true } });

test('service_worker keeps the Blob URL of a paused download and revokes it once at the end', async () => {
  await withPausableDownload(async ({ set, change, revokes }) => {
    set(PAUSED);
    await change(PAUSE_DELTA);
    await change({ error: { current: 'USER_CANCELED' } });
    // The same pause, told by the item only.
    await change({ state: { current: 'interrupted' } });
    assert.equal(revokes(), 0);

    set({ state: 'in_progress', paused: false });
    await change({ state: { current: 'in_progress' }, paused: { current: false } });
    await change({ paused: { current: false } });
    assert.equal(revokes(), 0);

    set({ state: 'complete' });
    await change({ state: { current: 'complete' } });
    assert.equal(revokes(), 1);
  });
});

test('service_worker revokes once when a paused download is cancelled', async () => {
  await withPausableDownload(async ({ set, change, revokes }) => {
    set(PAUSED);
    await change(PAUSE_DELTA);
    set({ state: 'interrupted', paused: false, error: 'USER_CANCELED' });
    await change({ paused: { current: false } });
    await change({ paused: { current: false } });
    assert.equal(revokes(), 1);
  });
});

test('service_worker releases everything once when a download paused in Chromium is cancelled', async () => {
  const originalSearch = globalThis.chrome.downloads.search;
  let item = { state: 'in_progress' };
  globalThis.chrome.downloads.search = async ({ id }) => [{ id, ...item }];
  const pause = async (id) => {
    item = { state: 'in_progress', paused: true, canResume: true };
    await fireDownloadChanged({ id, paused: { previous: false, current: true }, canResume: { previous: false, current: true } });
  };
  const cancel = async (id) => {
    item = { state: 'interrupted', paused: true, error: 'USER_CANCELED', canResume: false };
    await fireDownloadChanged({
      id,
      state: { previous: 'in_progress', current: 'interrupted' },
      error: { current: 'USER_CANCELED' },
      canResume: { previous: true, current: false }
    });
  };
  const announced = () => runtimeBroadcasts
    .filter((m) => m.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED)
    .map((m) => m.state);
  try {
    const stream = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/hls/cancel.m3u8', isStream: true, filename: 'cancel.mp4' }
    });
    await pause(stream.downloadId);
    await cancel(stream.downloadId);
    assert.equal(offscreenMessages.filter((m) => m.type === MESSAGE_TYPES.OFFSCREEN_REVOKE_BLOB).length, 1);
    assert.deepEqual(readHistory(), []);
    assert.deepEqual(announced(), [DOWNLOAD_STATES.CANCELLED]);

    item = { state: 'in_progress' };
    runtimeBroadcasts.length = 0;
    const direct = await downloadClip({ referer: 'https://example.com/watch' });
    const key = `${STORAGE_KEYS.DNR_DOWNLOAD_PREFIX}${direct.downloadId}`;
    const ruleId = sessionStore.get(key);
    assert.ok(dnrLiveRules.has(ruleId));
    dnrUpdates.length = 0;
    await pause(direct.downloadId);
    assert.ok(dnrLiveRules.has(ruleId));
    await cancel(direct.downloadId);
    assert.equal(sessionStore.has(key), false);
    assert.equal(dnrUpdates.filter((u) => (u.removeRuleIds || []).includes(ruleId)).length, 1);
    assert.deepEqual(readHistory(), []);
    assert.deepEqual(announced(), [DOWNLOAD_STATES.CANCELLED]);
  } finally {
    globalThis.chrome.downloads.search = originalSearch;
  }
});

test('service_worker revokes once on a completion and on an error', async () => {
  for (const state of ['complete', 'interrupted']) {
    offscreenMessages.length = 0;
    await withPausableDownload(async ({ set, change, revokes }) => {
      set({ state });
      await change({ state: { current: state } });
      assert.equal(revokes(), 1, state);
    });
  }
});

test('service_worker keeps the Referer rule of a paused direct download until it ends', async () => {
  const originalSearch = globalThis.chrome.downloads.search;
  globalThis.chrome.downloads.search = async ({ id }) => [{ id, state: 'in_progress' }];
  try {
    const resp = await downloadClip({ referer: 'https://example.com/watch' });
    const key = `${STORAGE_KEYS.DNR_DOWNLOAD_PREFIX}${resp.downloadId}`;
    assert.ok(sessionStore.has(key));
    await fireDownloadChanged({ id: resp.downloadId, ...PAUSE_DELTA });
    assert.ok(sessionStore.has(key));
    await fireDownloadChanged({ id: resp.downloadId, state: { current: 'complete' } });
    assert.equal(sessionStore.has(key), false);
  } finally {
    globalThis.chrome.downloads.search = originalSearch;
  }
});

test('service_worker keeps the Blob URL of a download already paused when it is checked', async () => {
  const originalSearch = globalThis.chrome.downloads.search;
  globalThis.chrome.downloads.search = async ({ id }) => [{ id, ...PAUSED }];
  try {
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/hls/early.m3u8', isStream: true, filename: 'early.mp4' }
    });
    assert.equal(sessionStore.has(`${STORAGE_KEYS.DOWNLOAD_BLOB_PREFIX}${resp.downloadId}`), true);
  } finally {
    globalThis.chrome.downloads.search = originalSearch;
  }
});

const SPLIT_VIDEO_URL = 'https://v.redd.it/abc/DASH_720.mp4';
const SPLIT_AUDIO_URL = 'https://v.redd.it/abc/DASH_AUDIO_128.mp4';

const extensionPage = () => ({ id: 'test-ext-id', url: globalThis.chrome.runtime.getURL('src/popup/popup.html') });

const lastBuildMessage = () => offscreenMessages.find((m) => m.type === MESSAGE_TYPES.OFFSCREEN_BUILD_HLS_BLOB);

test('service_worker records a video with a separate audio track as not being a stream', async () => {
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: SPLIT_VIDEO_URL, audioUrl: SPLIT_AUDIO_URL, isStream: false }
  }, extensionPage());

  assert.equal(localStore.get(STORAGE_KEYS.DOWNLOAD_HISTORY)[0].isStream, false);
  assert.equal(lastBuildMessage().progressiveMux, true);
});

test('service_worker muxes the retry of a split video stored as a stream', async () => {
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: SPLIT_VIDEO_URL, playlistUrl: SPLIT_VIDEO_URL, audioUrl: SPLIT_AUDIO_URL, isStream: true }
  }, extensionPage());

  assert.equal(lastBuildMessage().progressiveMux, true);
  assert.equal(localStore.get(STORAGE_KEYS.DOWNLOAD_HISTORY)[0].isStream, false);
});

test('service_worker keeps a manifest with a separate audio track as a stream', async () => {
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: {
      url: 'https://cdn.example.com/manifest.mpd',
      playlistUrl: SPLIT_VIDEO_URL,
      audioUrl: SPLIT_AUDIO_URL,
      isStream: true
    }
  }, extensionPage());

  assert.equal(lastBuildMessage().progressiveMux, false);
});

/** Runs a scenario with the browser told apart as Firefox. */
async function asFirefox(run) {
  const previousBrowser = globalThis.browser;
  globalThis.browser = { runtime: { getBrowserInfo: async () => ({ name: 'Firefox' }) } };
  try {
    await run();
  } finally {
    globalThis.browser = previousBrowser;
  }
}

const PRIVATE_DOWNLOAD = Object.freeze({
  type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
  payload: Object.freeze({ url: 'https://cdn.example.com/private.mp4' })
});
const privateSender = () => ({ ...extensionPage(), tab: { id: 31, incognito: true }, url: extensionPage().url });

test('service_worker keeps a direct download of a private window private on Firefox', async () => {
  await asFirefox(async () => {
    await dispatchRuntimeMessage(PRIVATE_DOWNLOAD, privateSender());
    await dispatchRuntimeMessage(PRIVATE_DOWNLOAD, extensionPage());
  });
  await dispatchRuntimeMessage(PRIVATE_DOWNLOAD, privateSender());

  assert.deepEqual(downloads.map((d) => d.incognito), [true, undefined, undefined]);
  assert.equal('incognito' in downloads[2], false);
});

test('service_worker never repeats a refused private download as a normal one', async () => {
  const originalDownload = globalThis.chrome.downloads.download;
  const attempts = [];
  globalThis.chrome.downloads.download = async (opts) => {
    attempts.push(opts);
    throw new Error('Permission to download in private browsing denied');
  };
  try {
    await asFirefox(async () => {
      const resp = await dispatchRuntimeMessage(PRIVATE_DOWNLOAD, privateSender());
      assert.equal(resp.ok, false);
    });
  } finally {
    globalThis.chrome.downloads.download = originalDownload;
  }

  assert.deepEqual(attempts.map((a) => a.incognito), [true]);
});

test('service_worker keeps batch items and page buttons of a private window private on Firefox', async () => {
  const originalGet = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async (tabId) => ({ id: tabId, incognito: tabId === 31 });
  try {
    await asFirefox(async () => {
      await dispatchRuntimeMessage({
        type: MESSAGE_TYPES.START_BATCH_QUEUE,
        items: [{ url: 'https://cdn.example.com/batch.mp4', tabId: 31 }]
      }, extensionPage());
      await new Promise((resolve) => setTimeout(resolve, 30));
      // The sender tab alone says it is private: the tab may be gone when the download starts.
      globalThis.chrome.tabs.get = async () => {
        throw new Error('No tab with id');
      };
      await dispatchRuntimeMessage({
        type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
        payload: { requestId: 'site_1', directVideoUrl: 'https://cdn.example.com/button.mp4' }
      }, { id: 'test-ext-id', tab: { id: 31, incognito: true, url: 'https://example.com/watch' } });
    });
  } finally {
    globalThis.chrome.tabs.get = originalGet;
  }

  assert.deepEqual(downloads.map((d) => d.incognito), [true, true]);
});

const FAILURE_TAB = 57;
const failureKey = `${STORAGE_KEYS.TAB_FAILURES_PREFIX}${FAILURE_TAB}`;
const storedFailures = () => sessionStore.get(failureKey) || [];
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Runs a scenario with chrome.downloads.download refusing every request. */
async function withRefusingDownloads(message, run) {
  const originalDownload = globalThis.chrome.downloads.download;
  globalThis.chrome.downloads.download = async () => {
    throw new Error(message);
  };
  try {
    await run();
  } finally {
    globalThis.chrome.downloads.download = originalDownload;
  }
}

function download(requestId, extra = {}) {
  return dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
    payload: { url: `https://cdn.example.com/${requestId}.mp4`, tabId: FAILURE_TAB, requestId, ext: 'mp4', ...extra }
  }, extensionPage());
}

test('service_worker hands the failures of a tab to every popup until one says it showed them', async () => {
  await withRefusingDownloads('NETWORK_DOWN', () => download('dl-a'));

  assert.deepEqual(storedFailures(), [{
    requestId: 'dl-a', url: 'https://cdn.example.com/dl-a.mp4', name: 'dl-a.mp4', error: 'NETWORK_DOWN'
  }]);
  assert.deepEqual(badgeHistory.at(-1), { color: BADGE_CONFIG.FAILURE_COLOR, text: BADGE_CONFIG.FAILURE_TEXT });

  const listing = { type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB, tabId: FAILURE_TAB, tabUrl: 'https://example.com/watch' };
  const first = await dispatchRuntimeMessage(listing);
  assert.deepEqual(first.recentFailures.map((f) => f.requestId), ['dl-a']);
  // A popup closed before it rendered has shown nothing: the next one gets the same.
  assert.equal(badgeText, BADGE_CONFIG.FAILURE_TEXT);
  assert.deepEqual((await dispatchRuntimeMessage(listing)).recentFailures, first.recentFailures);
  await dispatchRuntimeMessage(
    { type: MESSAGE_TYPES.FAILURES_SEEN, tabId: FAILURE_TAB, requestIds: ['dl-a'] }, extensionPage()
  );
  assert.deepEqual((await dispatchRuntimeMessage(listing)).recentFailures, []);
  assert.equal(badgeText, '1');
});

test('service_worker keeps nothing identifying of a private failure', async () => {
  await withRefusingDownloads('NETWORK_DOWN', () => dispatchRuntimeMessage(
    { type: MESSAGE_TYPES.DOWNLOAD_MEDIA, payload: { url: 'https://cdn.example.com/secret.mp4', tabId: FAILURE_TAB } },
    { ...extensionPage(), tab: { id: FAILURE_TAB, incognito: true }, url: extensionPage().url }
  ));

  const [{ requestId, ...rest }] = storedFailures();
  assert.match(requestId, /^dl_/);
  assert.deepEqual(rest, { url: '', name: '', error: 'NETWORK_DOWN' });

  // Its id is what lets exactly this one be forgotten.
  await withRefusingDownloads('NETWORK_DOWN', () => dispatchRuntimeMessage(
    { type: MESSAGE_TYPES.DOWNLOAD_MEDIA, payload: { url: 'https://cdn.example.com/other.mp4', tabId: FAILURE_TAB, requestId: 'dl-second' } },
    { ...extensionPage(), tab: { id: FAILURE_TAB, incognito: true }, url: extensionPage().url }
  ));
  await dispatchRuntimeMessage(
    { type: MESSAGE_TYPES.FAILURES_SEEN, tabId: FAILURE_TAB, requestIds: [requestId] }, extensionPage()
  );
  assert.deepEqual(storedFailures().map((f) => f.requestId), ['dl-second']);
});

test('service_worker records no failure for a cancellation or a page button', async () => {
  await withRefusingDownloads('Download canceled by the user', () => download('dl-cancel'));
  await withRefusingDownloads('NETWORK_DOWN', async () => {
    await download('x_1');
    await download('site_1');
  });

  assert.deepEqual(storedFailures(), []);
});

test('service_worker keeps only the most recent failures of a tab', async () => {
  await withRefusingDownloads('NETWORK_DOWN', async () => {
    for (let i = 0; i <= LIMITS.MAX_TAB_FAILURES; i += 1) {
      await download(`dl-${i}`);
    }
  });

  assert.equal(storedFailures().length, LIMITS.MAX_TAB_FAILURES);
  assert.equal(storedFailures()[0].requestId, `dl-${LIMITS.MAX_TAB_FAILURES}`);
});

test('service_worker records a download that ends interrupted, until the same address completes', async () => {
  downloadSearchState = 'in_progress';
  await download('dl-late');
  assert.deepEqual(storedFailures(), []);

  downloadChangedHandlers.forEach((fn) => fn({
    id: 1, state: { current: DOWNLOAD_STATES.INTERRUPTED }, error: { current: 'NETWORK_FAILED' }, paused: { current: false }
  }));
  await pause();
  assert.deepEqual(storedFailures().map((f) => [f.requestId, f.name, f.error]), [
    ['dl-late', 'dl-late.mp4', DOWNLOAD_ERROR_CODES.NETWORK]
  ]);
  assert.equal(badgeText, BADGE_CONFIG.FAILURE_TEXT);

  downloadSearchState = 'complete';
  await download('dl-again', { url: 'https://cdn.example.com/dl-late.mp4' });
  await pause();
  assert.deepEqual(storedFailures(), []);
  assert.equal(badgeText, '');
});

test('service_worker records a failed build once, with or without a download to follow', async () => {
  offscreenResponder = async () => ({ ok: false, error: 'HLS_ERROR' });
  await download('dl-stream', { url: 'https://cdn.example.com/live.m3u8', isStream: true });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: { subtitleUrl: 'https://cdn.example.com/subs.vtt', tabId: FAILURE_TAB, requestId: 'sub-a' }
  }, extensionPage());

  assert.deepEqual(storedFailures().map((f) => [f.requestId, f.error]), [['sub-a', 'HLS_ERROR'], ['dl-stream', 'HLS_ERROR']]);
});

test('service_worker FAILURES_SEEN clears the failures for extension pages only', async () => {
  await withRefusingDownloads('NETWORK_DOWN', () => download('dl-seen'));
  const seen = { type: MESSAGE_TYPES.FAILURES_SEEN, tabId: FAILURE_TAB, requestIds: ['dl-seen'] };

  const refused = await dispatchRuntimeMessage(seen, { id: 'test-ext-id', tab: { id: 1 }, url: 'https://example.com/' });
  assert.equal(refused.ok, false);
  assert.equal(storedFailures().length, 1);

  assert.deepEqual(await dispatchRuntimeMessage(seen, extensionPage()), { ok: true });
  assert.deepEqual(storedFailures(), []);
  assert.equal(badgeText, '');
});

test('service_worker drops the failures on navigation and when the tab closes', async () => {
  await withRefusingDownloads('NETWORK_DOWN', () => download('dl-nav'));
  beforeRequestHandlers.forEach((fn) => fn({ tabId: FAILURE_TAB, type: 'main_frame', url: 'https://example.com/next' }));
  await pause();
  assert.deepEqual(storedFailures(), []);
  assert.equal(badgeText, '');

  await withRefusingDownloads('NETWORK_DOWN', () => download('dl-closed'));
  tabRemovedHandlers.forEach((fn) => fn(FAILURE_TAB));
  await pause();
  assert.equal(sessionStore.has(failureKey), false);
});

test('service_worker bounds the address and the name it keeps of a followed download', async () => {
  downloadSearchState = 'in_progress';
  const oversized = 'a'.repeat(LIMITS.MAX_CAPTURED_URL_CHARS);
  await download('dl-inline', {
    url: `data:image/png;base64,${oversized}`,
    filename: `${'n'.repeat(LIMITS.MAX_CAPTURED_TITLE_CHARS + 1)}.png`
  });
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: { subtitleUrl: `https://cdn.example.com/${oversized}.vtt`, filename: 'subs', tabId: FAILURE_TAB }
  }, extensionPage());

  const records = [1, 2].map((id) => sessionStore.get(`${STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX}${id}`));
  assert.deepEqual(records.map((record) => record.url), ['', '']);
  assert.equal(records[0].name.length, LIMITS.MAX_CAPTURED_TITLE_CHARS);
});

test('service_worker forgets the failure of a download the user then cancels in the browser', async () => {
  await withRefusingDownloads('NETWORK_DOWN', () => download('dl-other'));
  downloadSearchState = 'in_progress';
  await download('dl-dropped');
  const interrupt = async (reason) => {
    downloadChangedHandlers.forEach((fn) => fn({
      id: 1, state: { current: DOWNLOAD_STATES.INTERRUPTED }, error: { current: reason }, paused: { current: false }
    }));
    await pause();
  };

  await interrupt('NETWORK_FAILED');
  assert.equal(storedFailures().length, 2);
  await interrupt('USER_CANCELED');

  assert.deepEqual(storedFailures().map((f) => f.requestId), ['dl-other']);
});

test('service_worker clears the badge when the only failed download is cancelled', async () => {
  downloadSearchState = 'in_progress';
  await download('dl-only');
  for (const reason of ['NETWORK_FAILED', 'USER_CANCELED']) {
    downloadChangedHandlers.forEach((fn) => fn({
      id: 1, state: { current: DOWNLOAD_STATES.INTERRUPTED }, error: { current: reason }, paused: { current: false }
    }));
    await pause();
  }

  assert.deepEqual(storedFailures(), []);
  assert.equal(badgeText, '');
});

const listedFailures = () => storedFailures().map((f) => [f.requestId, f.url, f.name]);

test('service_worker keeps a failed archive under its own name, not the address of its first file', async () => {
  offscreenResponder = async () => ({ ok: false, error: 'ZIP_FAILED' });
  const items = [{ url: 'https://cdn.example.com/a.jpg', filename: 'a.jpg', ext: 'jpg' }];
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_BATCH_ZIP,
    payload: { items, filename: 'gallery', tabId: FAILURE_TAB, requestId: 'zip_a' }
  }, extensionPage());
  await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_STICKER_PACK,
    payload: { items, packName: 'stickers', presetId: 'gif', tabId: FAILURE_TAB, requestId: 'pack_a' }
  }, extensionPage());

  assert.deepEqual(listedFailures(), [['pack_a', '', 'stickers.zip'], ['zip_a', '', 'gallery.zip']]);
});

test('service_worker forgets only the failures a page says it showed', async () => {
  await withRefusingDownloads('NETWORK_DOWN', async () => {
    await download('dl-1');
    await download('dl-2');
  });
  const seen = (requestIds) => dispatchRuntimeMessage(
    { type: MESSAGE_TYPES.FAILURES_SEEN, tabId: FAILURE_TAB, requestIds }, extensionPage()
  );
  const tooMany = Array.from({ length: LIMITS.MAX_TAB_FAILURES + 1 }, () => 'dl-1');
  for (const invalid of [undefined, [], 'dl-1', ['dl-1', 7], tooMany]) {
    await seen(invalid);
  }
  assert.equal(storedFailures().length, 2);

  await seen(['dl-1']);
  assert.deepEqual(storedFailures().map((f) => f.requestId), ['dl-2']);
  assert.equal(badgeText, BADGE_CONFIG.FAILURE_TEXT);
});

test('service_worker records a failed build before telling about it, even when storage is slow or broken', async () => {
  const { session } = globalThis.chrome.storage;
  const originalSet = session.set;
  const originalSend = globalThis.chrome.runtime.sendMessage;
  const known = [];
  session.set = async (value) => {
    await new Promise((resolve) => setTimeout(resolve, 3));
    return originalSet(value);
  };
  globalThis.chrome.runtime.sendMessage = async (msg) => {
    if (msg.type === MESSAGE_TYPES.DOWNLOAD_FINISHED && !msg.ok) {
      known.push([msg.requestId, storedFailures().filter((f) => f.requestId === msg.requestId).length]);
    }
    return originalSend(msg);
  };
  offscreenResponder = async () => ({ ok: false, error: 'HLS_ERROR' });
  const fail = async (suffix) => {
    await download(`dl-${suffix}`, { url: `https://cdn.example.com/${suffix}.m3u8`, isStream: true });
    await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
      payload: { subtitleUrl: 'https://cdn.example.com/subs.vtt', tabId: FAILURE_TAB, requestId: `sub-${suffix}` }
    }, extensionPage());
  };
  try {
    await fail('slow');
    assert.deepEqual(known, [['dl-slow', 1], ['sub-slow', 1]]);
    assert.equal(storedFailures().length, 2);

    known.length = 0;
    sessionSetFailure = new Error('QUOTA_BYTES');
    await fail('broken');
    assert.deepEqual(known, [['dl-broken', 0], ['sub-broken', 0]]);
  } finally {
    session.set = originalSet;
    globalThis.chrome.runtime.sendMessage = originalSend;
  }
});

test('service_worker keeps no address of a file whose tab may have been private', async () => {
  const originalGet = globalThis.chrome.tabs.get;
  const gone = async () => {
    throw new Error('No tab with id');
  };
  const tracked = () => [...sessionStore.entries()]
    .filter(([key]) => key.startsWith(STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX))
    .map(([, record]) => [record.url, record.name]);
  downloadSearchState = 'in_progress';
  const subtitle = () => dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
    payload: { subtitleUrl: 'https://cdn.example.com/secret.vtt', tabId: FAILURE_TAB }
  }, extensionPage());
  try {
    // Private when the build starts, closed while it runs.
    globalThis.chrome.tabs.get = async (id) => ({ id, incognito: true });
    offscreenResponder = async () => {
      globalThis.chrome.tabs.get = gone;
      return { ok: true, blobUrl: 'blob:chrome-extension://id/1' };
    };
    await subtitle();
    assert.deepEqual(tracked(), [['', '']]);

    // Never readable.
    sessionStore.clear();
    globalThis.chrome.tabs.get = gone;
    await subtitle();
    await download('dl-unread');
    assert.deepEqual(tracked(), [['', ''], ['', '']]);
  } finally {
    globalThis.chrome.tabs.get = originalGet;
  }
});

/** Runs `run` while the page scan answers with the given title and items. */
async function withScannedPage({ pageTitle, items }, run) {
  const originalExecute = globalThis.chrome.scripting.executeScript;
  globalThis.chrome.scripting.executeScript = async () => [{
    result: { pageTitle, pageUrl: 'https://example.com/watch', hasBlobVideo: false, videoElements: [], items }
  }];
  try {
    return await run();
  } finally {
    globalThis.chrome.scripting.executeScript = originalExecute;
  }
}

async function listScannedNames(page) {
  const resp = await withScannedPage(page, () => dispatchRuntimeMessage({
    type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
    tabId: 4210,
    tabUrl: 'https://www.example.com/watch'
  }));
  assert.equal(resp.ok, true);
  return new Map(resp.items.map((item) => [item.url, item.suggestedFilename]));
}

test('service_worker names technical video addresses after the page inside the folder template', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { filenameTemplate: FILENAME_TEMPLATES.HOST_FOLDER });
  const names = await listScannedNames({
    pageTitle: 'Alpes / hiver',
    items: [
      { url: 'https://cdn.example.com/a/master.m3u8', type: 'stream', title: '' },
      { url: 'https://cdn.example.com/a/720.mp4', type: 'video', title: '' },
      { url: 'https://cdn.example.com/a/main.jpg', type: 'image', title: '' },
      { url: 'https://cdn.example.com/a/users%2F12%2Fbeach.jpg', type: 'image', title: '' }
    ]
  });
  assert.equal(names.get('https://cdn.example.com/a/master.m3u8'), 'example.com/Alpes_hiver.m3u8');
  assert.equal(names.get('https://cdn.example.com/a/720.mp4'), 'example.com/Alpes_hiver_720p.mp4');
  assert.equal(names.get('https://cdn.example.com/a/main.jpg'), 'example.com/main.jpg');
  assert.equal(names.get('https://cdn.example.com/a/users%2F12%2Fbeach.jpg'), 'example.com/beach.jpg');
});

test('service_worker cleans the titles it names files after', async () => {
  const names = await listScannedNames({
    pageTitle: '(3) Alpes',
    items: [
      { url: 'https://cdn.example.com/a/master.m3u8', type: 'stream', title: 'Télécharger' },
      { url: 'https://cdn.example.com/a/index.m3u8', type: 'stream', title: '(12) Sommet' }
    ]
  });
  assert.equal(names.get('https://cdn.example.com/a/master.m3u8'), 'Alpes.m3u8');
  assert.equal(names.get('https://cdn.example.com/a/index.m3u8'), 'Sommet.m3u8');

  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}142`, []);
  const siteResp = await dispatchRuntimeMessage(
    {
      type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
      payload: {
        requestId: 'site_counter_req',
        siteId: 'generic',
        title: '(7) My Clip',
        pageUrl: 'https://www.example.com/watch',
        directVideoUrl: 'https://cdn.example.com/media/clip.mp4'
      }
    },
    { tab: { id: 142, url: 'https://www.example.com/watch' } }
  );
  assert.equal(siteResp.ok, true);
  assert.equal(downloads[downloads.length - 1].filename, 'My_Clip.mp4');
});

test('service_worker cleans the title of a tab capture', async () => {
  globalThis.chrome.tabCapture = { getMediaStreamId: async () => 'stream-id' };
  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/cap', outputExtension: 'webm' });
  try {
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.START_TAB_CAPTURE,
      payload: { tabId: 6, tabUrl: 'https://example.com/live', title: '(5) Live show' }
    });
    assert.equal(resp.ok, true);
    assert.equal(downloads[downloads.length - 1].filename, 'Live_show.webm');
  } finally {
    delete globalThis.chrome.tabCapture;
  }
});

test('service_worker names a popup animated export like the download of the same card', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { ...FOLDER_SETTINGS, filenameTemplate: FILENAME_TEMPLATES.HOST_FOLDER });
  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/gif', outputExtension: 'gif' });
  const names = await listScannedNames({
    pageTitle: 'Alpes',
    items: [{ url: 'https://cdn.example.com/a/summit.mp4', type: 'video', title: '' }]
  });
  const [url, suggestedFilename] = [...names][0];
  assert.equal(suggestedFilename, 'example.com/summit.mp4');

  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
    payload: buildAnimatedExportPayload({ url, suggestedFilename, type: 'video' }, {
      presetId: 'gif', fitMode: 'contain', useCompanion: false, referer: '', saveAs: false, tabId: 4210, requestId: 'anim_popup_name'
    })
  });
  assert.equal(resp.ok, true);
  assert.equal(downloads[downloads.length - 1].filename, 'GIF/example.com/summit.gif');
});

const IMAGE_CDN = 'https://img.example.com';

function domImage(url, extra = {}) {
  return { url, type: 'image', source: 'dom', width: 0, height: 0, title: 'Photo', ...extra };
}

function networkImage(url, extra = {}) {
  return { url, type: 'image', source: 'network', ext: 'webp', mimeType: 'image/webp', sizeBytes: 5000, ...extra };
}

/** Runs GET_MEDIA_FOR_TAB over the given scan results, one per frame, and stored network items. */
async function mediaFromFrames(tabId, frames, networkItems = []) {
  const realExecuteScript = globalThis.chrome.scripting.executeScript;
  globalThis.chrome.scripting.executeScript = async () => frames.map((frame, frameId) => ({
    frameId,
    result: { pageTitle: 'Gallery', pageUrl: 'https://example.com/g', videoElements: [], items: [], ...frame }
  }));
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}${tabId}`, networkItems);
  try {
    return await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
      tabId,
      tabUrl: 'https://example.com/g'
    });
  } finally {
    globalThis.chrome.scripting.executeScript = realExecuteScript;
  }
}

test('service_worker drops the network copy of an alternate and lets the card inherit its MIME type', async () => {
  const best = `${IMAGE_CDN}/photo?w=1600`;
  const low = `${IMAGE_CDN}/photo?w=400`;
  const other = `${IMAGE_CDN}/photo?w=800`;
  const resp = await mediaFromFrames(
    301,
    [{ items: [domImage(best, { alternateUrls: [low] })] }, { items: [domImage(best, { alternateUrls: [other] })] }],
    [networkImage(low), networkImage(other)]
  );
  assert.deepEqual(resp.items.map((item) => item.url), [best]);
  assert.equal(resp.items[0].ext, 'webp');
  assert.equal(resp.items[0].mimeType, 'image/webp');
  assert.equal(resp.items[0].sizeBytes || 0, 0);
  assert.equal('alternateUrls' in resp.items[0], false);
});

test('service_worker keeps a network copy that another DOM entry names itself', async () => {
  const best = `${IMAGE_CDN}/k-1600.jpg`;
  const low = `${IMAGE_CDN}/k-400.jpg`;
  const resp = await mediaFromFrames(
    302,
    [{ items: [domImage(best, { alternateUrls: [low] }), domImage(low)] }],
    [networkImage(low)]
  );
  assert.deepEqual(resp.items.map((item) => item.url).sort(), [best, low].sort());
});

test('service_worker names an image of unknown extension from its format parameter, else jpg', async () => {
  const resp = await mediaFromFrames(303, [{
    items: [
      domImage(`${IMAGE_CDN}/photo-1?w=1600`),
      domImage(`${IMAGE_CDN}/photo-2?fm=PNG`),
      domImage(`${IMAGE_CDN}/photo-3?format=jpeg`),
      domImage(`${IMAGE_CDN}/photo-4?fmt=exe`)
    ]
  }]);
  assert.deepEqual(resp.items.map((item) => item.ext), ['', 'png', 'jpg', '']);
  assert.equal(resp.items[0].suggestedFilename, 'photo-1.jpg');
});

test('service_worker drops a network image rejected for its displayed size', async () => {
  const icon = `${IMAGE_CDN}/icon.png`;
  const unseen = `${IMAGE_CDN}/unseen.png`;
  const resp = await mediaFromFrames(
    304,
    [{ rejectedImageUrls: [icon] }],
    [networkImage(icon), networkImage(unseen)]
  );
  assert.deepEqual(resp.items.map((item) => item.url), [unseen]);
});

test('service_worker keeps a rejected image that another frame lists or names as an alternate', async () => {
  const shown = `${IMAGE_CDN}/logo.png`;
  const covered = `${IMAGE_CDN}/logo-small.png`;
  const large = `${IMAGE_CDN}/logo-large.png`;
  const resp = await mediaFromFrames(
    305,
    [
      { rejectedImageUrls: [shown, covered] },
      { items: [domImage(shown), domImage(large, { alternateUrls: [covered] })] }
    ],
    [networkImage(shown), networkImage(covered)]
  );
  assert.deepEqual(resp.items.map((item) => item.url).sort(), [large, shown].sort());
  assert.equal(resp.items.find((item) => item.url === large).mimeType, 'image/webp');
});

test('service_worker gives an image the format its own address names, not the inherited one', async () => {
  const jpg = `${IMAGE_CDN}/p?fm=jpg`;
  const avif = `${IMAGE_CDN}/p?fm=avif`;
  const resp = await mediaFromFrames(
    306,
    [{ items: [domImage(jpg, { alternateUrls: [avif] })] }],
    [networkImage(avif, { ext: 'avif', mimeType: 'image/avif' })]
  );
  assert.deepEqual(resp.items.map((item) => item.url), [jpg]);
  assert.equal(resp.items[0].ext, 'jpg');
  assert.equal(resp.items[0].mimeType || '', '');
});

test('service_worker uses a guessed jpg in the file name only, so a JPG conversion still runs', async () => {
  const resp = await mediaFromFrames(307, [{ items: [domImage(`${IMAGE_CDN}/photo-9?w=1600`)] }]);
  assert.equal(resp.items[0].ext, '');
  assert.equal(resp.items[0].suggestedFilename, 'photo-9.jpg');
});

test('service_worker DOWNLOAD_TWEET_VIDEO numbers the later videos of one post, and only valid positions', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, {});
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}188`, []);
  const cases = [
    [{ videoIndex: 2, videoCount: 3 }, 'creator_888_2.mp4'],
    [{ videoIndex: 1, videoCount: 3 }, 'creator_888.mp4'],
    [{ videoIndex: 2, videoCount: 1 }, 'creator_888.mp4'],
    [{ videoIndex: '2', videoCount: 3 }, 'creator_888.mp4'],
    [{ videoIndex: 2.5, videoCount: 3 }, 'creator_888.mp4'],
    [{ videoIndex: 17, videoCount: 17 }, 'creator_888.mp4']
  ];
  for (const [position, expected] of cases) {
    const resp = await dispatchRuntimeMessage(
      {
        type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
        payload: {
          directSrc: 'https://video.twimg.com/clip.mp4',
          authorHandle: 'creator',
          tweetId: '888',
          ...position
        }
      },
      { tab: { id: 188, url: 'https://x.com/creator/status/888' } }
    );
    assert.equal(resp.ok, true);
    assert.equal(downloads.at(-1).filename, expected, JSON.stringify(position));
  }
});

/** Clicks on a post of tab 189 whose only captured stream is the given one. */
async function clickTweetWithCapture(captured, payload) {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, {});
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}189`, [
    { url: captured, type: 'video', ext: 'mp4', isStream: false }
  ]);
  return dispatchRuntimeMessage(
    { type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO, payload: { authorHandle: 'creator', tweetId: '999', ...payload } },
    { tab: { id: 189, url: 'https://x.com/creator/status/999' } }
  );
}

test('service_worker never saves the captured stream of another video of a post', async () => {
  const shapes = [
    ['https://video.twimg.com/ext_tw_video/111111111111/pu/vid/a.mp4', '111111111111', '222222222222'],
    ['https://video.twimg.com/amplify_video/333333333333/vid/a.mp4', '333333333333', '444444444444'],
    ['https://video.twimg.com/tweet_video/Ab-C_one.mp4', 'Ab-C_one', 'Ab-C_two']
  ];
  for (const [captured, ownId, otherId] of shapes) {
    const refused = await clickTweetWithCapture(captured, { mediaId: otherId });
    assert.equal(refused.error, 'PLAY_FIRST', captured);
    const own = await clickTweetWithCapture(captured, { mediaId: ownId });
    assert.equal(own.ok, true, captured);
    assert.equal(downloads.at(-1).url, captured);
  }
  const [captured] = shapes[0];
  const several = await clickTweetWithCapture(captured, { hasSeveralVideos: true });
  assert.equal(several.error, 'PLAY_FIRST');
  const single = await clickTweetWithCapture(captured, {});
  assert.equal(single.ok, true);
});

test('service_worker names a video of unknown position after its media', async () => {
  const captured = 'https://video.twimg.com/ext_tw_video/222222222222/pu/vid/a.mp4';
  const byId = await clickTweetWithCapture(captured, {
    mediaId: '222222222222', hasSeveralVideos: true, isPositionUnknown: true
  });
  assert.equal(byId.ok, true);
  assert.equal(downloads.at(-1).filename, 'creator_999_222222222222.mp4');
  const byUrl = await clickTweetWithCapture(captured, {
    directSrc: 'https://video.twimg.com/clip-two.mp4', hasSeveralVideos: true, isPositionUnknown: true
  });
  assert.equal(byUrl.ok, true);
  assert.equal(downloads.at(-1).filename, 'creator_999_clip-two.mp4');
});

test('service_worker keeps a download private when the list it starts from was', async () => {
  const originalGet = globalThis.chrome.tabs.get;
  const tracked = () => [...sessionStore.entries()]
    .filter(([key]) => key.startsWith(STORAGE_KEYS.DOWNLOAD_TRACK_PREFIX))
    .map(([, record]) => [record.url, record.name]);
  const history = async () => (await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY })).history;
  await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY });
  downloadSearchState = 'in_progress';
  globalThis.chrome.tabs.get = async (id) => ({ id, incognito: true });
  try {
    const listing = await dispatchRuntimeMessage(
      { type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB, tabId: FAILURE_TAB, tabUrl: 'https://example.com/watch' }
    );
    assert.equal(listing.privateOrigin, true);

    // The tab is closed: only the payload still says where the list came from.
    globalThis.chrome.tabs.get = async () => {
      throw new Error('No tab with id');
    };
    await download('dl-closed', { privateOrigin: true });
    await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
      payload: { subtitleUrl: 'https://cdn.example.com/s.vtt', tabId: FAILURE_TAB, privateOrigin: true }
    }, extensionPage());
    await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.START_BATCH_QUEUE,
      items: [{ url: 'https://cdn.example.com/q.mp4', tabId: FAILURE_TAB, privateOrigin: true }]
    }, extensionPage());
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(await history(), []);
    assert.deepEqual(tracked(), [['', ''], ['', ''], ['', '']]);

    // A payload cannot lower what the sender tab says.
    await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: 'https://cdn.example.com/p.mp4', privateOrigin: false }
    }, { ...extensionPage(), tab: { id: FAILURE_TAB, incognito: true } });
    assert.deepEqual(await history(), []);
  } finally {
    globalThis.chrome.tabs.get = originalGet;
  }
});

test('service_worker never falls back to a normal download when Firefox refuses the private one', async () => {
  const originalDownload = globalThis.chrome.downloads.download;
  const attempts = [];
  globalThis.chrome.downloads.download = async (options) => {
    attempts.push(options.incognito);
    throw new Error('Private browsing access not allowed');
  };
  try {
    await asFirefox(async () => {
      const answer = await download('dl-ff', { privateOrigin: true });
      assert.equal(answer.ok, false);
      assert.equal(answer.error, 'Private browsing access not allowed');
    });
  } finally {
    globalThis.chrome.downloads.download = originalDownload;
  }
  assert.ok(attempts.length > 0 && attempts.every((incognito) => incognito === true), String(attempts));
});

test('service_worker hands the failures of a tab that is now on a restricted page', async () => {
  await withRefusingDownloads('NETWORK_DOWN', () => download('dl-kept'));
  const answer = await dispatchRuntimeMessage(
    { type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB, tabId: FAILURE_TAB, tabUrl: 'chrome://settings' }
  );
  assert.equal(answer.error, 'RESTRICTED_PAGE');
  assert.deepEqual(answer.recentFailures.map((f) => f.requestId), ['dl-kept']);
});

const TITLE_SETTINGS = { filenameTemplate: FILENAME_TEMPLATES.TITLE_FOLDER };
const PAGE_URL = 'https://www.example.com/watch';
const PAGE_TAB = { id: 4310, url: PAGE_URL, title: '(3) Alpes : hiver' };
const CLIP_URL = 'https://cdn.example.com/media/clip.mp4';

async function listWithFrames(frames) {
  const originalExecute = globalThis.chrome.scripting.executeScript;
  globalThis.chrome.scripting.executeScript = async () => frames.map(({ frameId, pageTitle, items = [] }) => ({
    frameId,
    result: { pageTitle, pageUrl: PAGE_URL, hasBlobVideo: false, videoElements: [], items }
  }));
  try {
    const resp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB, tabId: 4310, tabUrl: PAGE_URL });
    assert.equal(resp.ok, true);
    return resp.items.map((item) => item.suggestedFilename);
  } finally {
    globalThis.chrome.scripting.executeScript = originalExecute;
  }
}

const listedImage = { url: 'https://cdn.example.com/a/beach.jpg', type: 'image', title: '' };

test('service_worker names the page folder after the top frame, never after an embedded one', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, TITLE_SETTINGS);
  const frames = [
    { frameId: 7, pageTitle: 'Advert', items: [listedImage] },
    { frameId: 0, pageTitle: '(12+) Alpes' }
  ];
  assert.deepEqual(await listWithFrames(frames), ['Alpes/beach.jpg']);
  assert.deepEqual(await listWithFrames([frames[0], { frameId: 0, pageTitle: '' }]), ['example.com/beach.jpg']);
});

test('service_worker takes the folder of the site and X buttons from the tab title', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, TITLE_SETTINGS);
  const site = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
    payload: { requestId: 'title_site', title: 'A post heading', pageUrl: PAGE_URL, directVideoUrl: CLIP_URL }
  }, { tab: PAGE_TAB });
  assert.equal(site.ok, true);
  assert.equal(lastDownload().filename, 'Alpes_hiver/A_post_heading.mp4');

  const tweet = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO,
    payload: { requestId: 'title_x', directSrc: CLIP_URL, authorHandle: 'ada', tweetId: '99' }
  }, { tab: PAGE_TAB });
  assert.equal(tweet.ok, true);
  assert.equal(lastDownload().filename, 'Alpes_hiver/ada_99.mp4');
});

test('service_worker puts a tab capture in the folder of the title it sends', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, TITLE_SETTINGS);
  globalThis.chrome.tabCapture = { getMediaStreamId: async () => 'stream-title' };
  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/cap', outputExtension: 'webm' });
  try {
    const resp = await dispatchRuntimeMessage({
      type: MESSAGE_TYPES.START_TAB_CAPTURE,
      payload: { tabId: 4310, tabUrl: PAGE_URL, title: '(2) Live show', requestId: 'title_cap' }
    });
    assert.equal(resp.ok, true);
    assert.equal(lastDownload().filename, 'Live_show/Live_show.webm');
  } finally {
    delete globalThis.chrome.tabCapture;
  }
});

test('service_worker keeps the page folder under the type folder, with Save As and on retry from history', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, { ...FOLDER_SETTINGS, ...TITLE_SETTINGS, downloadFolderImage: 'Media/Images' });
  const payload = { url: 'https://cdn.example.com/a/beach.jpg', filename: 'Alpes/beach.jpg', allowFolders: true, saveAs: true };
  const resp = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.DOWNLOAD_MEDIA, payload });
  assert.equal(resp.ok, true);
  assert.equal(lastDownload().filename, 'Media/Images/Alpes/beach.jpg');
  assert.equal(lastDownload().saveAs, true);

  const history = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  const { url, filename } = history.history[0];
  const again = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.DOWNLOAD_MEDIA, payload: { url, filename } });
  assert.equal(again.ok, true);
  assert.equal(lastDownload().filename, 'Media/Images/Alpes/beach.jpg');
});

test('service_worker keeps the page folder on a second attempt and on animated exports', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, TITLE_SETTINGS);
  const run = await runForbiddenDownload(
    { ok: true, blobUrl: 'blob:chrome-extension://id/file' },
    { filename: 'Alpes/clip.mp4' }
  );
  assert.equal(run.resp.ok, true);
  assert.deepEqual(downloads.map((entry) => entry.filename), ['Alpes/clip.mp4', 'Alpes/clip.mp4']);

  offscreenResponder = async () => ({ ok: true, blobUrl: 'blob:chrome-extension://id/gif', outputExtension: 'gif' });
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
    payload: { requestId: 'title_gif', title: 'Loop', pageUrl: PAGE_URL, directVideoUrl: CLIP_URL, animatedPreset: 'gif' }
  }, { tab: PAGE_TAB });
  assert.equal(resp.ok, true);
  assert.equal(lastDownload().filename, 'Alpes_hiver/Loop.gif');
});

test('service_worker names a private window download like any other and records nothing', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, TITLE_SETTINGS);
  const resp = await dispatchRuntimeMessage({
    type: MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO,
    payload: { requestId: 'title_private', title: 'Clip', pageUrl: PAGE_URL, directVideoUrl: CLIP_URL }
  }, { tab: { ...PAGE_TAB, incognito: true } });
  assert.equal(resp.ok, true);
  assert.equal(lastDownload().filename, 'Alpes_hiver/Clip.mp4');
  const history = await dispatchRuntimeMessage({ type: MESSAGE_TYPES.GET_DOWNLOAD_HISTORY });
  assert.equal(history.history.length, 0);
});

test('service_worker ends on the bare file name when the browser refuses every folder', async () => {
  const originalDownload = globalThis.chrome.downloads.download;
  const attempts = [];
  globalThis.chrome.downloads.download = async (opts) => {
    attempts.push(opts.filename);
    if (opts.filename.includes('/')) {
      throw new Error('Invalid filename');
    }
    return originalDownload(opts);
  };
  try {
    const send = () => dispatchRuntimeMessage({
      type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
      payload: { url: CLIP_URL, filename: 'Alpes/clip.mp4' }
    });
    syncStore.set(STORAGE_KEYS.USER_SETTINGS, { ...FOLDER_SETTINGS, ...TITLE_SETTINGS });
    assert.equal((await send()).ok, true);
    assert.deepEqual(attempts, ['Videos/Alpes/clip.mp4', 'Alpes/clip.mp4', 'clip.mp4']);

    attempts.length = 0;
    syncStore.set(STORAGE_KEYS.USER_SETTINGS, TITLE_SETTINGS);
    assert.equal((await send()).ok, true);
    assert.deepEqual(attempts, ['Alpes/clip.mp4', 'clip.mp4']);
  } finally {
    globalThis.chrome.downloads.download = originalDownload;
  }
});

test('service_worker sends the stream saver and the companion the file name without its folder', async () => {
  const title = 'T'.repeat(62);
  const suffixes = ['720p', '1080p', '001', '002'];
  const expected = suffixes.map((suffix) => `${title}_${suffix}.mp4`);
  globalThis.chrome.tabs.create = async (opts) => ({ id: 709, ...opts });
  try {
    for (const template of [
      FILENAME_TEMPLATES.TITLE_FOLDER, FILENAME_TEMPLATES.HOST_FOLDER, FILENAME_TEMPLATES.DATE_FOLDER
    ]) {
      syncStore.set(STORAGE_KEYS.USER_SETTINGS, { filenameTemplate: template });
      nativeMessages.length = 0;
      const saved = [];
      for (const suffix of suffixes) {
        const filename = `${'f'.repeat(60)}/${title}_${suffix}.mp4`;
        const job = await dispatchRuntimeMessage({
          type: MESSAGE_TYPES.OPEN_STREAM_SAVER,
          payload: { url: 'https://cdn.example.com/huge.m3u8', filename }
        });
        saved.push(sessionStore.get(`${STORAGE_KEYS.STREAM_SAVER_JOB_PREFIX}${job.jobId}`).suggestedFilename);
        await dispatchRuntimeMessage({
          type: MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION,
          payload: { url: 'https://vimeo.com/123456', filename }
        });
      }
      assert.deepEqual(saved, expected, template);
      const sent = nativeMessages.filter((entry) => entry.msg.action === 'download').map((entry) => entry.msg.filename);
      // The companion gets a placeholder extension, which the host strips.
      assert.deepEqual(sent, suffixes.map((suffix) => `${title}_${suffix}.bin`), template);
    }
  } finally {
    delete globalThis.chrome.tabs.create;
  }
});

const keptPrivateIds = () => localStore.get(STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS) || [];

test('service_worker keeps the id, and only the id, of a direct download a private window asked for', async () => {
  const originalGet = globalThis.chrome.tabs.get;
  localStore.delete(STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS);
  try {
    const normal = await download('dl-normal');
    assert.equal(normal.ok, true);
    assert.deepEqual(keptPrivateIds(), []);

    const flagged = await download('dl-private', { privateOrigin: true });
    assert.deepEqual(keptPrivateIds(), [flagged.downloadId]);

    globalThis.chrome.tabs.get = async () => { throw new Error('No tab with id'); };
    const unreadable = await download('dl-unreadable');
    assert.deepEqual(keptPrivateIds(), [flagged.downloadId, unreadable.downloadId]);
  } finally {
    globalThis.chrome.tabs.get = originalGet;
  }
});

test('service_worker keeps no more private download ids than the popup reads', async () => {
  const full = Array.from({ length: LIMITS.MAX_DOWNLOADED_SEARCH_RESULTS }, (_, i) => -1 - i);
  localStore.set(STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS, full);
  const answers = await Promise.all(['dl-one', 'dl-two'].map((id) => download(id, { privateOrigin: true })));
  const kept = keptPrivateIds();
  assert.equal(kept.length, LIMITS.MAX_DOWNLOADED_SEARCH_RESULTS);
  assert.deepEqual(kept.slice(-2).sort(), answers.map((answer) => answer.downloadId).sort());
  assert.equal(kept[0], full[2]);
  localStore.delete(STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS);
});

test('service_worker keeps no private download id on Firefox, which marks them itself', async () => {
  localStore.delete(STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS);
  await asFirefox(async () => {
    assert.equal((await download('dl-ff-kept', { privateOrigin: true })).ok, true);
  });
  assert.deepEqual(keptPrivateIds(), []);
});

test('service_worker notes at its start since when private ids are kept, and never writes over it', async () => {
  assert.ok(Number.isFinite(trackedSinceAtStart) && trackedSinceAtStart <= Date.now());
  localStore.set(STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE, 5);
  await startTrackingPrivateDownloads();
  assert.equal(localStore.get(STORAGE_KEYS.PRIVATE_DOWNLOADS_SINCE), 5);
});

test('service_worker drops the private id of an erased download', async () => {
  localStore.set(STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS, [11, 12]);
  downloadErasedHandlers.forEach((handler) => handler(11));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(keptPrivateIds(), [12]);
  localStore.delete(STORAGE_KEYS.PRIVATE_DOWNLOAD_IDS);
});

const FLUSH_TURNS = 20;

/** Lets every pending microtask and immediate run, without any timer. */
async function flushTurns() {
  for (let turn = 0; turn < FLUSH_TURNS; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Holds back every session write of one tab until release() is called.
 * @param {number} tabId
 * @returns {{ release: () => void, restore: () => void }}
 */
function gateTabWrites(tabId) {
  // A download reported complete at once would clear the tab's failures, which goes through the held queue.
  downloadSearchState = 'in_progress';
  const originalSet = globalThis.chrome.storage.session.set;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  globalThis.chrome.storage.session.set = async (entries) => {
    if (Object.keys(entries).some((key) => key.endsWith(`_${tabId}`))) {
      await gate;
    }
    return originalSet(entries);
  };
  return {
    release,
    restore: () => {
      release();
      globalThis.chrome.storage.session.set = originalSet;
    }
  };
}

function captureResponse(tabId, url) {
  headersReceivedHandlers.forEach((handler) => handler({ tabId, url, statusCode: 200, responseHeaders: [] }));
}

const tweetMaster = (mediaId) => `https://video.twimg.com/ext_tw_video/${mediaId}/pu/pl/master.m3u8`;

/** Sends a page button click and tells whether it has been answered yet. */
function clickButton(type, tabId, payload) {
  const click = { response: null };
  click.done = dispatchRuntimeMessage(
    { type, payload },
    { tab: { id: tabId, url: 'https://x.com/creator/status/1' } }
  ).then((response) => {
    click.response = response;
    return response;
  });
  return click;
}

const clickTweet = (tabId, payload) => clickButton(MESSAGE_TYPES.DOWNLOAD_TWEET_VIDEO, tabId, payload);
const clickSite = (tabId, payload) => clickButton(MESSAGE_TYPES.DOWNLOAD_SITE_VIDEO, tabId, payload);
const builtPlaylist = (requestId) => offscreenMessages.find((msg) => msg.requestId === requestId)?.playlistUrl;

test('service_worker X click starts with a master playlist still waiting to be stored', async () => {
  const gate = gateTabWrites(9001);
  try {
    for (let index = 0; index < 5; index += 1) {
      captureResponse(9001, `https://pbs.twimg.com/media/photo${index}.jpg`);
    }
    captureResponse(9001, tweetMaster('5001'));
    const click = clickTweet(9001, { requestId: 'x_pending', mediaId: '5001' });
    await flushTurns();
    assert.equal(click.response?.ok, true);
    assert.equal(builtPlaylist('x_pending'), tweetMaster('5001'));
  } finally {
    gate.restore();
    await flushTurns();
  }
});

test('service_worker X click never takes the pending playlist of another video of the post', async () => {
  const gate = gateTabWrites(9002);
  try {
    captureResponse(9002, tweetMaster('5002'));
    captureResponse(9002, tweetMaster('5003'));
    const own = clickTweet(9002, { requestId: 'x_own', mediaId: '5002', hasSeveralVideos: true });
    await flushTurns();
    assert.equal(builtPlaylist('x_own'), tweetMaster('5002'));

    const absent = clickTweet(9002, { requestId: 'x_absent', mediaId: '5004', hasSeveralVideos: true });
    gate.release();
    assert.equal((await absent.done).error, 'PLAY_FIRST');
    assert.equal((await own.done).ok, true);
    assert.equal(builtPlaylist('x_absent'), undefined);
  } finally {
    gate.restore();
  }
});

test('service_worker site click waits for the captures queued before it', async () => {
  const gate = gateTabWrites(9003);
  try {
    captureResponse(9003, 'https://cdn.example.com/queued/master.m3u8');
    const click = clickSite(9003, { requestId: 'site_queued' });
    await flushTurns();
    assert.equal(click.response, null);
    gate.release();
    assert.equal((await click.done).ok, true);
    assert.equal(builtPlaylist('site_queued'), 'https://cdn.example.com/queued/master.m3u8');
  } finally {
    gate.restore();
  }
});

test('service_worker site click takes the stream captured after a queued clear of the tab', async () => {
  sessionStore.set(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}9004`, [
    { url: 'https://cdn.example.com/old/master.m3u8', type: 'stream', ext: 'm3u8', isStream: true }
  ]);
  const gate = gateTabWrites(9004);
  try {
    beforeRequestHandlers.forEach((handler) => handler({
      tabId: 9004, type: 'main_frame', url: 'https://example.com/next'
    }));
    captureResponse(9004, 'https://cdn.example.com/new/master.m3u8');
    const click = clickSite(9004, { requestId: 'site_cleared' });
    await flushTurns();
    gate.release();
    assert.equal((await click.done).ok, true);
    assert.equal(builtPlaylist('site_cleared'), 'https://cdn.example.com/new/master.m3u8');
  } finally {
    gate.restore();
  }
});

test('service_worker click still works after a queued capture write rejected', async () => {
  let rejected = false;
  sessionSetFailure = (entries) => {
    const fails = !rejected && Object.hasOwn(entries, `${STORAGE_KEYS.TAB_MEDIA_PREFIX}9005`);
    rejected = rejected || fails;
    return fails;
  };
  captureResponse(9005, 'https://cdn.example.com/lost/master.m3u8');
  captureResponse(9005, 'https://cdn.example.com/kept/master.m3u8');
  const resp = await clickSite(9005, { requestId: 'site_rejected' }).done;
  assert.equal(rejected, true);
  assert.equal(resp.ok, true);
  assert.equal(builtPlaylist('site_rejected'), 'https://cdn.example.com/kept/master.m3u8');
});

test('service_worker click answers FETCH_TIMEOUT when a capture write never settles', async (t) => {
  const gate = gateTabWrites(9006);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    captureResponse(9006, 'https://pbs.twimg.com/media/stuck.jpg');
    const site = clickSite(9006, { requestId: 'site_stuck' });
    const tweet = clickTweet(9006, { requestId: 'x_stuck', mediaId: '5006' });
    await flushTurns();
    assert.equal(site.response, null);
    assert.equal(tweet.response, null);
    t.mock.timers.tick(LIMITS.QUEUED_CAPTURE_READ_TIMEOUT_MS);
    await flushTurns();
    assert.equal(site.response?.error, 'FETCH_TIMEOUT');
    assert.equal(tweet.response?.error, 'FETCH_TIMEOUT');
  } finally {
    t.mock.timers.reset();
    gate.restore();
    await flushTurns();
  }
});

/**
 * Runs a site click against a write that never settles, past the bound of the queued read.
 * @param {import('node:test').TestContext} t
 * @param {number} tabId
 * @param {{ before?: () => void, during?: () => void }} steps What happens before and after the click.
 * @returns {Promise<object | null>} The answer to the click.
 */
async function clickSitePastBound(t, tabId, { before, during }) {
  const gate = gateTabWrites(tabId);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    before?.();
    const click = clickSite(tabId, { requestId: `site_late_${tabId}` });
    await flushTurns();
    during?.();
    t.mock.timers.tick(LIMITS.QUEUED_CAPTURE_READ_TIMEOUT_MS);
    await flushTurns();
    return click.response;
  } finally {
    t.mock.timers.reset();
    gate.restore();
    await flushTurns();
  }
}

const navigateTab = (tabId) => beforeRequestHandlers.forEach((handler) => handler({
  tabId, type: 'main_frame', url: 'https://example.com/page-b'
}));

test('service_worker click past the bound never takes a capture of the previous page', async (t) => {
  const response = await clickSitePastBound(t, 9007, {
    before: () => {
      captureResponse(9007, 'https://cdn.example.com/page-a/master.m3u8');
      navigateTab(9007);
    }
  });
  assert.equal(response?.error, 'FETCH_TIMEOUT');
  assert.equal(downloads.length, 0);
});

test('service_worker click past the bound never takes a capture of the next page', async (t) => {
  const response = await clickSitePastBound(t, 9010, {
    before: () => captureResponse(9010, 'https://pbs.twimg.com/media/page-a.jpg'),
    during: () => {
      navigateTab(9010);
      captureResponse(9010, 'https://cdn.example.com/page-b/master.m3u8');
    }
  });
  assert.equal(response?.error, 'FETCH_TIMEOUT');
  assert.equal(downloads.length, 0);
});

test('service_worker click with nothing captured and nothing queued answers PLAY_FIRST at once', async () => {
  const site = clickSite(9008, { requestId: 'site_empty' });
  const tweet = clickTweet(9008, { requestId: 'x_empty', mediaId: '5008' });
  await flushTurns();
  assert.equal(site.response?.error, 'PLAY_FIRST');
  assert.equal(tweet.response?.error, 'PLAY_FIRST');
});

test('service_worker click that its own source decides does not wait for queued captures', async () => {
  const gate = gateTabWrites(9009);
  try {
    captureResponse(9009, 'https://pbs.twimg.com/media/queued.jpg');
    const animated = clickSite(9009, {
      requestId: 'site_animated',
      isAnimatedImage: true,
      directVideoUrl: 'https://cdn.example.com/loop.gif'
    });
    const direct = clickTweet(9009, {
      requestId: 'x_direct',
      mediaId: '5009',
      directSrc: 'https://video.twimg.com/tweet_video/loop.mp4'
    });
    await flushTurns();
    assert.equal(animated.response?.ok, true);
    assert.equal(direct.response?.ok, true);
  } finally {
    gate.restore();
    await flushTurns();
  }
});

test('service_worker X click on a stored MSE capture does not wait for queued captures', async () => {
  sessionStore.set(`${STORAGE_KEYS.TAB_MSE_PREFIX}9011`, [
    { url: 'mse://own', isMse: true, mseId: 'own', frameId: 0, type: 'video', ext: 'mp4', blobUrl: 'blob:https://x.com/own' }
  ]);
  const gate = gateTabWrites(9011);
  try {
    captureResponse(9011, 'https://pbs.twimg.com/media/queued.jpg');
    const click = clickTweet(9011, { requestId: 'x_mse', blobUrl: 'blob:https://x.com/own' });
    await flushTurns();
    assert.equal(click.response?.ok, true);
  } finally {
    gate.restore();
    await flushTurns();
  }
});

test('service_worker forgets a waiting capture once it is stored', async () => {
  captureResponse(9012, tweetMaster('5012'));
  await flushTurns();
  assert.equal(sessionStore.has(`${STORAGE_KEYS.TAB_MEDIA_PREFIX}9012`), true);
  await dispatchRuntimeMessage({ type: MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB, tabId: 9012 });
  const resp = await clickTweet(9012, { requestId: 'x_forgotten', mediaId: '5012' }).done;
  assert.equal(resp.error, 'PLAY_FIRST');
});

test('service_worker site click on a plain video file does not wait for queued captures', async () => {
  const gate = gateTabWrites(9013);
  try {
    captureResponse(9013, 'https://pbs.twimg.com/media/queued.jpg');
    const click = clickSite(9013, { requestId: 'site_file', directVideoUrl: 'https://cdn.example.com/file/clip.mp4' });
    await flushTurns();
    assert.equal(click.response?.ok, true);
    assert.equal(downloads.at(-1)?.url, 'https://cdn.example.com/file/clip.mp4');
  } finally {
    gate.restore();
    await flushTurns();
  }
});

/**
 * The naming event of Chromium, one listener per extension, and a download() that fires it. Only
 * installed by the tests that need it.
 * @param {(opts: object) => void} [refuse] Throws to reject an attempt.
 */
function installNamingEvent(refuse = () => {}) {
  const originalDownload = globalThis.chrome.downloads.download;
  const listeners = [];
  const answers = [];
  globalThis.chrome.downloads.onDeterminingFilename = {
    addListener: (fn) => {
      if (listeners.length > 0) {
        throw new Error('Too many listeners');
      }
      listeners.push(fn);
    },
    removeListener: (fn) => {
      const index = listeners.indexOf(fn);
      if (index >= 0) {
        listeners.splice(index, 1);
      }
    }
  };
  globalThis.chrome.downloads.download = async (opts) => {
    refuse(opts);
    const id = await originalDownload(opts);
    const item = { id, url: new URL(opts.url).href, byExtensionId: globalThis.chrome.runtime.id };
    for (const listener of [...listeners]) {
      listener(item, (suggestion) => answers.push(suggestion));
    }
    return id;
  };
  return {
    listeners,
    answers,
    restore: () => {
      globalThis.chrome.downloads.download = originalDownload;
      delete globalThis.chrome.downloads.onDeterminingFilename;
    }
  };
}

const NAMED_PAYLOAD = { url: 'https://CDN.example.com/media/clip.mp4', filename: 'clip.mp4' };

function downloadNamedClip() {
  return dispatchRuntimeMessage({ type: MESSAGE_TYPES.DOWNLOAD_MEDIA, payload: NAMED_PAYLOAD });
}

test('service_worker answers the naming event with the folder name and stops listening', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  const naming = installNamingEvent();
  try {
    assert.equal((await downloadNamedClip()).ok, true);
    assert.deepEqual(naming.answers, [{ filename: 'Videos/clip.mp4', conflictAction: 'uniquify' }]);
    assert.equal(naming.listeners.length, 0);
  } finally {
    naming.restore();
  }
});

test('service_worker answers the naming event with the name the browser accepted', async () => {
  syncStore.set(STORAGE_KEYS.USER_SETTINGS, FOLDER_SETTINGS);
  const naming = installNamingEvent((opts) => {
    if (opts.filename.includes('/')) {
      throw new Error('Invalid filename');
    }
  });
  try {
    assert.equal((await downloadNamedClip()).ok, true);
    assert.deepEqual(naming.answers, [{ filename: 'clip.mp4', conflictAction: 'uniquify' }]);
    assert.equal(naming.listeners.length, 0);
  } finally {
    naming.restore();
  }
});

test('service_worker stops listening when the browser rejects the download', async () => {
  const naming = installNamingEvent(() => {
    throw new Error('Network unavailable');
  });
  try {
    const resp = await downloadNamedClip();
    assert.equal(resp.ok, false);
    assert.equal(resp.error, 'Network unavailable');
    assert.equal(naming.listeners.length, 0);
  } finally {
    naming.restore();
  }
});

test('service_worker downloads as before when the naming listener is refused', async () => {
  const naming = installNamingEvent();
  globalThis.chrome.downloads.onDeterminingFilename.addListener = () => {
    throw new Error('Too many listeners');
  };
  try {
    assert.equal((await downloadNamedClip()).ok, true);
    assert.equal(downloads.length, 1);
  } finally {
    naming.restore();
  }
});

test('service_worker removes a naming listener left by a stopped worker', async () => {
  const fullChrome = globalThis.chrome;
  const calls = [];
  const silent = { addListener: () => {} };
  // A second worker whose listeners stay away from the one the other tests drive.
  globalThis.chrome = {
    ...fullChrome,
    webRequest: { onHeadersReceived: silent, onBeforeRequest: silent },
    tabs: { ...fullChrome.tabs, onUpdated: silent, onRemoved: silent },
    runtime: { ...fullChrome.runtime, onMessage: silent },
    downloads: {
      ...fullChrome.downloads,
      onChanged: silent,
      onErased: silent,
      onDeterminingFilename: {
        addListener: (fn) => calls.push(['add', fn]),
        removeListener: (fn) => calls.push(['remove', fn])
      }
    }
  };
  try {
    await import('../src/background/service_worker.js?restarted');
    assert.deepEqual(calls.map(([name]) => name), ['add', 'remove']);
    assert.equal(calls[0][1], calls[1][1]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    globalThis.chrome = fullChrome;
  }
});
