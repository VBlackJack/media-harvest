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

/** Host permission patterns the popup checks and requests when site access is missing. */
export const HOST_ACCESS_ORIGINS = Object.freeze(['<all_urls>']);

/** Public repository of the project: the companion files are not part of the packaged extension. */
export const PROJECT_REPOSITORY_URL = 'https://github.com/VBlackJack/media-harvest';

export const MEDIA_TYPES = Object.freeze({
  VIDEO: 'video',
  STREAM: 'stream',
  IMAGE: 'image',
  AUDIO: 'audio',
  SUBTITLE: 'subtitle'
});

export const MEDIA_SOURCES = Object.freeze({
  NETWORK: 'network',
  DOM: 'dom'
});

export const VIDEO_EXTENSIONS = Object.freeze([
  'mp4',
  'webm',
  'm4v',
  'mov',
  'mkv',
  'ogv'
]);

/** Query parameters by which image services name the served format, in order of precedence. */
export const IMAGE_FORMAT_QUERY_PARAMS = Object.freeze(['format', 'fm', 'fmt']);

/** Format names that are saved under another extension. */
export const IMAGE_EXTENSION_ALIASES = Object.freeze({ jpeg: 'jpg' });

/** Extension of an image that names none anywhere. */
export const FALLBACK_IMAGE_EXTENSION = 'jpg';

/** Attributes of an <img> in which script lazy loaders keep the real address. */
export const LAZY_IMAGE_SRC_ATTRIBUTES = Object.freeze(['data-src', 'data-original', 'data-lazy-src']);

/** Same for the candidate list of an <img>. */
export const LAZY_IMAGE_SRCSET_ATTRIBUTES = Object.freeze(['data-srcset', 'data-lazy-srcset']);

/** Same for the candidate list of a <source> inside a <picture>. */
export const LAZY_SOURCE_SRCSET_ATTRIBUTES = Object.freeze(['data-srcset']);

export const STREAM_EXTENSIONS = Object.freeze([
  'm3u8',
  'mpd'
]);

export const IMAGE_EXTENSIONS = Object.freeze([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'avif',
  'svg'
]);

export const AUDIO_EXTENSIONS = Object.freeze([
  'mp3',
  'm4a',
  'aac',
  'ogg',
  'opus',
  'wav',
  'flac'
]);

export const SUBTITLE_EXTENSIONS = Object.freeze([
  'vtt',
  'srt',
  'ttml',
  'ass',
  'ssa'
]);

export const SUBTITLE_MIME_TYPES = Object.freeze([
  'text/vtt',
  'application/x-subrip',
  'text/srt',
  'application/ttml+xml'
]);

export const SEGMENT_EXTENSIONS = Object.freeze([
  'ts',
  'm4s',
  'cmfv',
  'cmfa'
]);

export const STREAM_MIME_TYPES = Object.freeze([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'application/dash+xml'
]);

export const MIME_PREFIX_MAP = Object.freeze({
  'video/': MEDIA_TYPES.VIDEO,
  'image/': MEDIA_TYPES.IMAGE,
  'audio/': MEDIA_TYPES.AUDIO
});

export const MIME_EXTENSION_MAP = Object.freeze({
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'video/ogg': 'ogv',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/flac': 'flac',
  'text/vtt': 'vtt',
  'application/x-subrip': 'srt',
  'text/srt': 'srt',
  'application/ttml+xml': 'ttml',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'application/dash+xml': 'mpd'
});

export const HLS_TAGS = Object.freeze({
  STREAM_INF: '#EXT-X-STREAM-INF:',
  MEDIA: '#EXT-X-MEDIA:',
  MEDIA_SEQUENCE: '#EXT-X-MEDIA-SEQUENCE:',
  DISCONTINUITY_SEQUENCE: '#EXT-X-DISCONTINUITY-SEQUENCE:',
  KEY: '#EXT-X-KEY:',
  SESSION_KEY: '#EXT-X-SESSION-KEY:',
  MAP: '#EXT-X-MAP:',
  PART: '#EXT-X-PART:',
  BYTERANGE: '#EXT-X-BYTERANGE:',
  TARGET_DURATION: '#EXT-X-TARGETDURATION:',
  DISCONTINUITY: '#EXT-X-DISCONTINUITY',
  EXTINF: '#EXTINF:',
  PLAYLIST_TYPE: '#EXT-X-PLAYLIST-TYPE:',
  ENDLIST: '#EXT-X-ENDLIST'
});

export const HLS_ENCRYPTION_METHODS = Object.freeze({
  NONE: 'NONE',
  AES_128: 'AES-128'
});

export const COOKIE_BROWSERS = Object.freeze({
  CHROME: 'chrome',
  EDGE: 'edge',
  FIREFOX: 'firefox'
});

export const COMPANION_DEFAULT_AUDIO_FORMAT = 'mp3';

export const COMPANION_AUDIO_FORMATS = Object.freeze([
  'mp3',
  'm4a',
  'opus',
  'wav'
]);

export const NON_MEDIA_MIME_TYPES = Object.freeze([
  'text/html',
  'application/xhtml+xml',
  'application/json',
  'application/xml',
  'text/xml',
  'text/css',
  'application/javascript',
  'text/javascript'
]);

export const LIMITS = Object.freeze({
  DOWNLOAD_FOLDER_MAX_LENGTH: 64,
  DOWNLOAD_FOLDER_MAX_DEPTH: 3,
  MAX_CAPTURED_PER_TAB: 120,
  /** Items one batch can queue; the popup announces the cut and keeps the rest selected. */
  MAX_BATCH_QUEUE_ITEMS: 500,
  MIN_IMAGE_DIMENSION_PX: 64,
  MIN_IMAGE_DIMENSION_MIN_PX: 0,
  MIN_IMAGE_DIMENSION_MAX_PX: 2000,
  MIN_IMAGE_BYTES: 1024,
  MIN_VIDEO_BYTES: 1024,
  MAX_FILENAME_LENGTH: 96,
  /** Page folder of the title template: short enough to leave the file name its room in a path. */
  MAX_PAGE_FOLDER_LENGTH: 60,
  /** How much of a page title is read to name its folder: a page may give one of any length. */
  MAX_PAGE_TITLE_LENGTH: 512,
  /** Linux file systems refuse a name above 255 bytes; the margin covers a browser suffix such as " (1)". */
  MAX_FILENAME_LEAF_BYTES: 240,
  HLS_FETCH_CONCURRENCY: 4,
  MIN_HLS_CONCURRENCY: 1,
  MAX_HLS_CONCURRENCY: 8,
  INSPECT_CONCURRENCY: 3,
  MAX_HLS_BUFFER_BYTES: 512 * 1024 * 1024,
  /**
   * Live recording on a disk spool: absolute ceiling of the byte cap. It equals MAX_HLS_BUFFER_BYTES until the
   * spool can rotate across committed files: the storage estimate reflects a quota derived from the total disk
   * size, not from the free space, and a write that fails on a full disk discards the recording.
   */
  LIVE_DISK_SPOOL_MAX_BYTES: 512 * 1024 * 1024,
  /** Live recording on a disk spool: share of the free storage quota the cap may use (split across concurrent recordings). */
  LIVE_DISK_SPOOL_QUOTA_SHARE: 0.4,
  /** Tab capture on a disk spool: share of the free storage quota the capture may use (split across active captures). */
  TAB_CAPTURE_DISK_QUOTA_SHARE: 0.8,
  /** Multi-period DASH: excluded periods shorter than this many seconds are not reported to the user. */
  MIN_REPORTED_EXCLUDED_DURATION_SEC: 1,
  MAX_AUDIO_DECODE_INPUT_BYTES: 512 * 1024 * 1024,
  // RIFF/WAV stores the data size in a 32-bit field; the 44-byte header counts against the same limit.
  MAX_WAV_OUTPUT_BYTES: 0xFFFFFFFF - 44,
  DASH_TEMPLATE_MAX_PAD_WIDTH: 20,
  // Live DASH: segments within this many durations of the live edge are not exposed yet.
  DASH_LIVE_EDGE_SEGMENTS: 3,
  // Live DASH: seconds of already-available media exposed before the recording start anchor.
  DASH_LIVE_WINDOW_SEC: 30,
  ANIMATED_MIN_FRAME_DELAY_MS: 20,
  ANIMATED_MIN_DECODE_STEP_MS: 10,
  ANIMATED_DEFAULT_FRAME_DURATION_US: 80000,
  RASTER_RESIZE_MIN_PX: 64,
  RASTER_RESIZE_MAX_PX: 4096,
  STREAM_SAVER_MAX_PENDING_DUAL_PAIRS: 8,
  MAX_CSS_BG_ELEMENTS: 250,
  MAX_SHADOW_SCAN_ROOTS: 250,
  CLEAR_CONFIRM_TIMEOUT_MS: 4000,
  PROGRESS_ANNOUNCE_STEP_PERCENT: 25,
  MAX_TEXT_FETCH_BYTES: 32 * 1024 * 1024,
  MAX_KEY_FETCH_BYTES: 4 * 1024,
  MAX_RASTER_FETCH_BYTES: 64 * 1024 * 1024,
  MAX_SVG_FETCH_BYTES: 8 * 1024 * 1024,
  DEFAULT_LARGE_STREAM_WARNING_MB: 250,
  LARGE_STREAM_WARNING_MIN_MB: 0,
  LARGE_STREAM_WARNING_MAX_MB: 512,
  BATCH_CONFIRM_THRESHOLD: 10,
  FETCH_TIMEOUT_MS: 20000,
  RELOAD_TIMEOUT_MS: 15000,
  BATCH_DOWNLOAD_DELAY_MS: 180,
  COPY_FEEDBACK_MS: 1500,
  PREVIEW_MAX_WIDTH_PX: 240,
  PREVIEW_FRAME_QUALITY: 0.7,
  PREVIEW_HLS_SEGMENTS: 1,
  MEDIA_UPDATE_DEBOUNCE_MS: 250,
  MAX_JSON_LD_NODES: 200,
  MAX_SVG_ITEMS: 80,
  MIN_SVG_DIMENSION_PX: 12,
  DEFAULT_SVG_RASTER_SIZE_PX: 512,
  SVG_RASTER_SIZES: Object.freeze([256, 512, 1024, 2048]),
  QUICK_MIN_IMAGE_PX_OPTIONS: Object.freeze([0, 100, 300, 800]),
  DEFAULT_JPG_QUALITY_PERCENT: 90,
  JPG_QUALITY_MIN_PERCENT: 50,
  JPG_QUALITY_MAX_PERCENT: 100,
  SEGMENT_FETCH_RETRIES: 2,
  SEGMENT_RETRY_DELAY_MS: 250,
  MAX_ZIP_ITEMS: 150,
  MIN_RASTER_DATA_URI_LENGTH: 200,
  TAB_CAPTURE_TIMESLICE_MS: 1000,
  DEFAULT_TAB_CAPTURE_BITRATE_MBPS: 5,
  TAB_CAPTURE_BITRATE_MIN_MBPS: 1,
  TAB_CAPTURE_BITRATE_MAX_MBPS: 16,
  DEFAULT_MAX_IMAGE_RESIZE_PX: 0,
  MAX_IMAGE_RESIZE_MAX_PX: 3840,
  MAX_IMAGE_RESIZE_OPTIONS: Object.freeze([0, 512, 1024, 1920, 2560, 3840]),
  JPEG_EXPORT_QUALITY: 0.92,
  LIVE_RECORD_POLL_MIN_MS: 1500,
  /** Live recording: target duration assumed when the playlist declares none. */
  LIVE_DEFAULT_TARGET_DURATION_SEC: 4,
  /** Live recording: the poll delay is the target duration divided by this (two polls per segment). */
  LIVE_POLL_TARGET_DURATION_DIVISOR: 2,
  LIVE_RECORD_POLL_MAX_MS: 5000,
  LIVE_RECORD_MAX_FAILED_POLLS: 3,
  MSE_ASSEMBLY_TTL_MS: 5 * 60 * 1000,
  DNR_RULE_BASE_ID: 9000,
  DNR_MAX_RULE_OFFSET: 4000,
  /** Upper bound on the request domains of one Referer rule (target, referer and related stream hosts). */
  DNR_MAX_RULE_REQUEST_DOMAINS: 24,
  /** Inspected streams remembered in memory so a later download can scope its Referer rule to their hosts. */
  MAX_INSPECTED_STREAMS: 32,
  /** Related URLs (variants, audio, init and segment samples) remembered per inspected stream. */
  MAX_INSPECTED_STREAM_RELATED_URLS: 64,
  /** How long the offscreen document waits for the Referer rule scope extension acknowledgement before it proceeds. */
  REFERER_SCOPE_EXTEND_TIMEOUT_MS: 2000,
  /** Upper bound on the segment, init and key URLs sent in one Referer scope extension request. */
  MAX_REFERER_SCOPE_EXTEND_URLS: 64,
  /** Upper bound on the distinct period init segments fetched to compare their signatures in one DASH download. */
  MAX_DASH_PERIOD_INIT_FETCHES: 16,
  OFFSCREEN_QUERY_TIMEOUT_MS: 1500,
  /** Event page keep-alive ping period; Firefox idles an event page after 30 s without extension API activity. */
  EVENT_PAGE_KEEPALIVE_INTERVAL_MS: 20000,
  MAX_DISABLED_OVERLAY_HOSTS: 100,
  /** Finished entries kept in the download history. */
  MAX_DOWNLOAD_HISTORY: 15,
  /** Entries of running downloads kept beside them. */
  MAX_RUNNING_DOWNLOAD_HISTORY: 30,
  /** Most recent completed browser downloads the popup reads to mark the files already saved. */
  MAX_DOWNLOADED_SEARCH_RESULTS: 1000,
  /** Recent failed downloads kept per tab until a popup shows them. */
  MAX_TAB_FAILURES: 10,
  /**
   * Session records of followed downloads kept at once; interrupted ones are dropped first, then the
   * oldest. Kept well above MAX_BATCH_QUEUE_ITEMS so that a batch never evicts its own transfers.
   */
  MAX_TRACKED_DOWNLOADS: 1000,
  /** A browser item starting this long after a history entry was written is another download. */
  DOWNLOAD_ID_START_TOLERANCE_MS: 5000,
  /** Longest wait of a page button for captures still being stored: a loaded computer must not hang it. */
  QUEUED_CAPTURE_READ_TIMEOUT_MS: 10000,
  /** Longest wait for the naming event of a started download: above the 15 s the browser itself waits. */
  DOWNLOAD_NAME_WAIT_MS: 20000,
  /** Shortest delay between two progress messages of a single file fetch. */
  FILE_FETCH_PROGRESS_INTERVAL_MS: 500,
  /** Second attempts fetched at once; each one holds a whole file in memory and a host connection. */
  MAX_CONCURRENT_FILE_FETCHES: 2,
  MAX_STICKER_PACK_ITEMS: 200,
  WHATSAPP_PACK_MAX_ITEMS: 30,
  WHATSAPP_TRAY_ICON_PX: 96,
  WHATSAPP_TRAY_ICON_MAX_BYTES: 50 * 1024,
  /** Leading bytes of a live raw spool kept in memory to sniff the container. */
  LIVE_SPOOL_HEAD_SNIFF_BYTES: 16,
  /** Smallest byte cap a live recording may be limited to (internal `maxBufferBytes` field). */
  MIN_LIVE_BUFFER_CAP_BYTES: 1,
  /** How long a staged MSE capture waits for its animated conversion step before it is discarded. */
  MSE_ANIMATED_STAGE_TTL_MS: 2 * 60 * 1000,
  /** How long a cancelled build request id is remembered so a late second step is refused. */
  CANCELLED_BUILD_TOMBSTONE_TTL_MS: 60 * 1000,
  /** Idle time after which offscreen drops the prepared MSE results of a pack whose service worker step died. */
  STICKER_PACK_PREPARED_IDLE_TTL_MS: 10 * 60 * 1000,
  /** Frame duration estimate (seconds) when a WebM block duration cannot be derived from the stream. */
  MSE_ANIMATED_FALLBACK_FRAME_SEC: 1 / 30,
  /** Captured media entries whose URL is longer than this many characters are dropped. */
  MAX_CAPTURED_URL_CHARS: 16384,
  /** Page titles stored with captured entries are truncated to this many characters. */
  MAX_CAPTURED_TITLE_CHARS: 512,
  /** Captured media entries whose Content-Type value is longer than this many characters keep the entry with an empty MIME type. */
  MAX_CAPTURED_MIME_CHARS: 128,
  /** Captured media entries whose file extension is longer than this many characters keep the entry with an empty extension. */
  MAX_CAPTURED_EXT_CHARS: 10,
  /** Approximate budget for the serialized captured entries of one tab in session storage. */
  MAX_CAPTURED_BYTES_PER_TAB: 512 * 1024,
  /** DASH SegmentTimeline: most segments one representation may expand to (the variant is flagged truncated beyond it). */
  MAX_DASH_TIMELINE_SEGMENTS: 10000,
  /** DASH: most segment references one parsed manifest may hold across all variants and audio tracks (variants are flagged truncated beyond it). */
  MAX_DASH_SEGMENT_REFS_PER_MANIFEST: 200000,
  /** DASH: Representations kept per AdaptationSet; extra ones are ignored. */
  MAX_DASH_REPRESENTATIONS_PER_ADAPTATION_SET: 64,
  /** DASH: share of the presentation a rendition's own Periods must cover for it to rank as a main rendition. */
  DASH_MAIN_RENDITION_MIN_COVERAGE: 0.5,
  /** Live recording: most the first segments of the video and audio playlists may be offset by a fetch race, in segments. */
  LIVE_TRACK_SKEW_SEGMENTS: 1,
  /** Live recording: first segments whose durations differ by less than this (seconds) count as equal. */
  LIVE_TRACK_DURATION_TOLERANCE_SEC: 0.05,
  /** Stream Saver: largest 200 body kept in memory when a server ignores Range, so later segments reuse it. */
  SAVER_FULL_BODY_CACHE_MAX_BYTES: 64 * 1024 * 1024,
  /** Stream Saver: byte-range requests on one URL before its full body is worth buffering. */
  SAVER_FULL_BODY_CACHE_MIN_RANGED_USES: 2,
  /** Audio export: most decoded PCM bytes (WAV and Opus paths) before the export is refused. */
  MAX_DECODED_PCM_BYTES: 1024 * 1024 * 1024,
  /** Audio export: sample rate assumed by the Opus estimate (and the WAV one when the context rate is unknown). */
  WAV_ESTIMATE_SAMPLE_RATE: 48000,
  /** Audio export: channel count assumed when estimating the decoded size from a duration hint. */
  WAV_ESTIMATE_CHANNELS: 2,
  /**
   * WAV export: channel count assumed by the pre-decode estimate. One channel, at the sample rate of the
   * audio context, so the estimate never refuses a file whose exact decoded size would fit.
   */
  WAV_PRECHECK_CHANNELS: 1,
  /** DOM scan: most canvases serialized per scan. */
  MAX_SCAN_CANVASES: 8,
  /** DOM scan: most canvas serialization attempts per scan, tainted canvases that throw included. */
  MAX_SCAN_CANVAS_ATTEMPTS: 32,
  /** DOM scan: canvases with more pixels than this are not serialized. */
  MAX_SCAN_CANVAS_PIXELS: 4096 * 4096,
  /** DOM scan: most other declared addresses remembered for one image card. */
  MAX_ALTERNATE_URLS_PER_IMAGE: 16,
  /** DOM scan: most addresses reported as rejected for their displayed size, per frame and in total. */
  MAX_REJECTED_IMAGE_URLS: 500,
  /** Offscreen: MSE captures held at once (assemblies still receiving chunks plus staged animated sources). */
  MAX_CONCURRENT_MSE_ASSEMBLIES: 8,
  /** Animated export: how long one video seek may take before the frame is taken as is. */
  ANIMATED_VIDEO_SEEK_TIMEOUT_MS: 4000,
  /** Animated export: smallest canvas side. */
  ANIMATED_MIN_CANVAS_PX: 16,
  /** Animated export: delay of a single-frame result. */
  ANIMATED_DEFAULT_SINGLE_FRAME_DELAY_MS: 100,
  /** Animated export: most frames sampled from a video. */
  ANIMATED_MAX_EXTRACTED_FRAMES: 120,
  /** Animated export: fraction of a frame step within which a decoded frame counts as the sampled one. */
  ANIMATED_SUBSAMPLE_TOLERANCE_FRAME_RATIO: 0.5,
  /** Animated export: smallest scale factor a fit ladder may apply. */
  ANIMATED_MIN_SCALE_FACTOR: 0.25,
  /** Animated export: shortest clip duration and start margin before the end of the source (seconds). */
  ANIMATED_MIN_DURATION_SEC: 0.1,
  /** Animated export: margin kept before the end of the source when seeking (seconds). */
  ANIMATED_END_SEEK_MARGIN_SEC: 0.01,
  /** Animated encoders: delay used for a frame that carries no valid delay. */
  ANIMATED_FALLBACK_FRAME_DELAY_MS: 80,
  /** Opus export: default encoder bitrate (bits per second). */
  AUDIO_OPUS_DEFAULT_BITRATE_BPS: 128000,
  /** Opus export: PCM frames handed to the encoder per chunk (100 ms at 48 kHz). */
  AUDIO_OPUS_CHUNK_FRAMES: 4800,
  /** Opus export: duration assumed for a packet without one (microseconds). */
  AUDIO_OPUS_FRAME_DURATION_US: 20000,
  /** Track alignment: a fragment or cluster this much before the target start is still dropped (seconds). */
  TRACK_ALIGN_TRIM_TOLERANCE_SEC: 0.05,
  /** Same tolerance expressed in milliseconds (WebM clusters). */
  TRACK_ALIGN_TRIM_TOLERANCE_MS: 50,
  /** Track alignment: start gap between video and audio from which an ABR reset is corrected (seconds). */
  ABR_ALIGN_THRESHOLD_SEC: 0.5,
  /** Same threshold expressed in milliseconds (WebM clusters). */
  ABR_ALIGN_THRESHOLD_MS: 500
});

/** Role tags added to live recording spool file names so each spool of a request is distinguishable. */
export const LIVE_SPOOL_ROLES = Object.freeze({
  VIDEO: 'v',
  AUDIO: 'a',
  OUTPUT: 'out'
});

/** Reason reported when a live recording was stopped and saved by the recorder itself rather than by the user or the end of the stream. */
export const LIVE_RECORD_END_REASONS = Object.freeze({
  SIZE_CAP: 'size_cap',
  FAILED_POLLS: 'failed_polls',
  MULTI_PERIOD: 'multi_period'
});

/**
 * Multi-tenant hosting suffixes: a parent domain equal to, or under, one of these is never added to a
 * DNR requestDomains scope, because it would cover unrelated tenants.
 */
export const DNR_SHARED_DOMAIN_SUFFIXES = Object.freeze([
  'cloudfront.net',
  'amazonaws.com',
  's3.amazonaws.com',
  'akamaized.net',
  'akamaihd.net',
  'azureedge.net',
  'blob.core.windows.net',
  'fastly.net',
  'edgesuite.net',
  'googleusercontent.com',
  'appspot.com',
  'github.io',
  'herokuapp.com',
  'b-cdn.net',
  'cdn77.org'
]);

/** Two-label country-code second-level domains (co.uk, com.au, ...) that are public suffixes. */
export const DNR_CCSLD_PATTERN = /^(co|com|net|org|gov|edu|ac|ne|or|go)\.[a-z]{2}$/;

/** HTTP statuses worth retrying on a segment or manifest fetch. */
export const RETRYABLE_HTTP_STATUSES = Object.freeze([408, 429]);

/** Status of a response that carries only the requested byte range. */
export const HTTP_STATUS_PARTIAL_CONTENT = 206;
export const CONTENT_LENGTH_PATTERN = /^\d+/;
/** Captures the complete size in "bytes first-last/total"; an unknown total ("*") does not match. */
export const CONTENT_RANGE_TOTAL_PATTERN = /^bytes\s+\d+-\d+\/(\d+)$/i;

export const STORAGE_KEYS = Object.freeze({
  TAB_MEDIA_PREFIX: 'tab_media_',
  TAB_ROUTE_PREFIX: 'tab_route_',
  TAB_MSE_PREFIX: 'tab_mse_',
  DOWNLOAD_BLOB_PREFIX: 'download_blob_',
  DNR_DOWNLOAD_PREFIX: 'dnr_download_',
  DNR_SAVER_TAB_PREFIX: 'dnr_saver_tab_',
  STREAM_SAVER_JOB_PREFIX: 'stream_saver_job_',
  USER_SETTINGS: 'user_settings',
  POPUP_UI_STATE: 'popup_ui_state',
  DOWNLOAD_HISTORY: 'download_history',
  /** When the history was last cleared: older downloads are no longer marked on the cards. */
  DOWNLOADED_CLEARED_AT: 'downloaded_cleared_at',
  /**
   * Ids of the browser downloads asked for by a private window: Chromium does not mark them itself.
   * Nothing else about them is kept.
   */
  PRIVATE_DOWNLOAD_IDS: 'private_download_ids',
  /** Since when those ids are kept: an older download of the extension may have been private. */
  PRIVATE_DOWNLOADS_SINCE: 'private_downloads_tracked_since',
  /** Session storage, one key per tracked download. */
  DOWNLOAD_TRACK_PREFIX: 'download_track_',
  /** Session storage, one key per tab: failed downloads no popup has shown yet. */
  TAB_FAILURES_PREFIX: 'tab_failures_',
  STICKER_PACK: 'sticker_pack_items'
});

export const DOM_SCANNER_SCRIPT_PATH = 'src/content/dom_scanner.js';
export const OFFSCREEN_DOCUMENT_PATH = 'src/offscreen/offscreen.html';
export const OFFSCREEN_DOCUMENT_REASONS = Object.freeze(['BLOBS']);
export const OFFSCREEN_DOCUMENT_JUSTIFICATION = 'Assemble non-DRM HLS segments into a downloadable Blob URL.';
/** Context type reported by runtime.getContexts for a Chrome offscreen document. */
export const OFFSCREEN_CONTEXT_TYPE = 'OFFSCREEN_DOCUMENT';
/** Value of the `target` field that routes a runtime message to the offscreen handlers. */
export const OFFSCREEN_MESSAGE_TARGET = 'offscreen';
/** Error code used when the offscreen runtime cannot be reached or loaded. */
export const OFFSCREEN_UNAVAILABLE_ERROR = 'OFFSCREEN_UNAVAILABLE';
/** Firefox background page (MV3 event page hosting the service worker module and the offscreen handlers). */
export const FIREFOX_BACKGROUND_PAGE_PATH = 'src/background/background.html';
/** DOCUMENT: Chrome offscreen document. IN_PROCESS: handlers run inside the background page (Firefox). */
export const OFFSCREEN_TRANSPORT_MODES = Object.freeze({
  DOCUMENT: 'document',
  IN_PROCESS: 'in-process'
});
export const STREAM_SAVER_PATH = 'src/saver/stream_saver.html';

/** Lifecycle of a tracked browser download. */
export const DOWNLOAD_STATES = Object.freeze({
  IN_PROGRESS: 'in_progress',
  COMPLETE: 'complete',
  INTERRUPTED: 'interrupted',
  CANCELLED: 'cancelled',
  UNKNOWN: 'unknown'
});

/** Interrupt reasons of chrome.downloads that mean the download was abandoned, not that it failed. */
export const BROWSER_DOWNLOAD_CANCEL_REASONS = Object.freeze(['USER_CANCELED']);

/** Interrupt reason of a download the server refused, typically by hotlink protection. */
export const BROWSER_DOWNLOAD_FORBIDDEN_REASON = 'SERVER_FORBIDDEN';

/** A file request answered with this content type is a refusal page, not the file. */
export const HTML_MIME_TYPE = 'text/html';

/** Rejection of downloads.download when the user closes the Save As dialog. */
export const USER_CANCELLED_DOWNLOAD_PATTERN = /download cancell?ed/i;

/** Answer to SHOW_DOWNLOAD when the file is no longer there. */
export const DOWNLOAD_FILE_MISSING_ERROR = 'DOWNLOAD_FILE_MISSING';

/** Internal error codes of a browser download that did not complete. */
export const DOWNLOAD_ERROR_CODES = Object.freeze({
  FORBIDDEN: 'DOWNLOAD_FORBIDDEN',
  NETWORK: 'DOWNLOAD_NETWORK_ERROR',
  SERVER: 'DOWNLOAD_SERVER_ERROR',
  DISK: 'DOWNLOAD_DISK_ERROR',
  GENERIC: 'DOWNLOAD_FAILED'
});

/**
 * Runtime message names. Shapes of the download tracking messages:
 * - DOWNLOAD_STATE_CHANGED { downloadId: number, requestId: string, state: DOWNLOAD_STATES value, error: string }
 *   (never a URL or a file name, because of private windows)
 * - SHOW_DOWNLOAD { historyId: string } -> { ok, error? } (the id of a history entry, not a download id)
 * - OFFSCREEN_BUILD_FILE_BLOB { requestId, url }
 */
export const MESSAGE_TYPES = Object.freeze({
  GET_MEDIA_FOR_TAB: 'GET_MEDIA_FOR_TAB',
  CLEAR_MEDIA_FOR_TAB: 'CLEAR_MEDIA_FOR_TAB',
  DOWNLOAD_MEDIA: 'DOWNLOAD_MEDIA',
  DOWNLOAD_TWEET_VIDEO: 'DOWNLOAD_TWEET_VIDEO',
  DOWNLOAD_SITE_VIDEO: 'DOWNLOAD_SITE_VIDEO',
  DOWNLOAD_HLS_SUBTITLE: 'DOWNLOAD_HLS_SUBTITLE',
  CANCEL_DOWNLOAD: 'CANCEL_DOWNLOAD',
  STOP_LIVE_RECORD: 'STOP_LIVE_RECORD',
  INSPECT_HLS: 'INSPECT_HLS',
  MSE_STREAM_UPDATED: 'MSE_STREAM_UPDATED',
  MSE_STREAMS_REMOVED: 'MSE_STREAMS_REMOVED',
  EXPORT_MSE_STREAM: 'EXPORT_MSE_STREAM',
  MSE_LIST_STREAMS: 'MSE_LIST_STREAMS',
  OFFSCREEN_BUILD_HLS_BLOB: 'OFFSCREEN_BUILD_HLS_BLOB',
  OFFSCREEN_RECORD_HLS_LIVE: 'OFFSCREEN_RECORD_HLS_LIVE',
  OFFSCREEN_STOP_LIVE_RECORD: 'OFFSCREEN_STOP_LIVE_RECORD',
  OFFSCREEN_BUILD_SUBTITLE_BLOB: 'OFFSCREEN_BUILD_SUBTITLE_BLOB',
  OFFSCREEN_BUILD_MSE_BLOB: 'OFFSCREEN_BUILD_MSE_BLOB',
  OFFSCREEN_CONVERT_IMAGE: 'OFFSCREEN_CONVERT_IMAGE',
  OFFSCREEN_EXTRACT_SVG_SYMBOL: 'OFFSCREEN_EXTRACT_SVG_SYMBOL',
  OFFSCREEN_DECODE_WAV: 'OFFSCREEN_DECODE_WAV',
  OFFSCREEN_BUILD_ZIP_BLOB: 'OFFSCREEN_BUILD_ZIP_BLOB',
  EXPORT_BATCH_ZIP: 'EXPORT_BATCH_ZIP',
  OPEN_STREAM_SAVER: 'OPEN_STREAM_SAVER',
  START_TAB_CAPTURE: 'START_TAB_CAPTURE',
  STOP_TAB_CAPTURE: 'STOP_TAB_CAPTURE',
  OFFSCREEN_START_TAB_CAPTURE: 'OFFSCREEN_START_TAB_CAPTURE',
  OFFSCREEN_STOP_TAB_CAPTURE: 'OFFSCREEN_STOP_TAB_CAPTURE',
  OFFSCREEN_CANCEL_BUILD: 'OFFSCREEN_CANCEL_BUILD',
  OFFSCREEN_REVOKE_BLOB: 'OFFSCREEN_REVOKE_BLOB',
  OFFSCREEN_GET_ACTIVE_BUILDS: 'OFFSCREEN_GET_ACTIVE_BUILDS',
  OFFSCREEN_EXTEND_REFERER_SCOPE: 'OFFSCREEN_EXTEND_REFERER_SCOPE',
  DOWNLOAD_PROGRESS: 'DOWNLOAD_PROGRESS',
  DOWNLOAD_FINISHED: 'DOWNLOAD_FINISHED',
  GET_ACTIVE_BUILDS: 'GET_ACTIVE_BUILDS',
  MEDIA_UPDATED: 'MEDIA_UPDATED',
  CHECK_COMPANION: 'CHECK_COMPANION',
  DOWNLOAD_WITH_COMPANION: 'DOWNLOAD_WITH_COMPANION',
  CANCEL_COMPANION_DOWNLOAD: 'CANCEL_COMPANION_DOWNLOAD',
  COMPANION_PROGRESS: 'COMPANION_PROGRESS',
  GET_DOWNLOAD_HISTORY: 'GET_DOWNLOAD_HISTORY',
  CLEAR_DOWNLOAD_HISTORY: 'CLEAR_DOWNLOAD_HISTORY',
  START_BATCH_QUEUE: 'START_BATCH_QUEUE',
  CANCEL_BATCH_QUEUE: 'CANCEL_BATCH_QUEUE',
  GET_BATCH_QUEUE_STATE: 'GET_BATCH_QUEUE_STATE',
  BATCH_QUEUE_PROGRESS: 'BATCH_QUEUE_PROGRESS',
  EXPORT_ANIMATED_MEDIA: 'EXPORT_ANIMATED_MEDIA',
  OFFSCREEN_CONVERT_ANIMATED: 'OFFSCREEN_CONVERT_ANIMATED',
  EXPORT_STICKER_PACK: 'EXPORT_STICKER_PACK',
  OFFSCREEN_BUILD_STICKER_PACK: 'OFFSCREEN_BUILD_STICKER_PACK',
  GET_STICKER_PACK: 'GET_STICKER_PACK',
  ADD_TO_STICKER_PACK: 'ADD_TO_STICKER_PACK',
  UPDATE_STICKER_PACK_ITEM: 'UPDATE_STICKER_PACK_ITEM',
  REMOVE_FROM_STICKER_PACK: 'REMOVE_FROM_STICKER_PACK',
  CLEAR_STICKER_PACK: 'CLEAR_STICKER_PACK',
  STICKER_PACK_UPDATED: 'STICKER_PACK_UPDATED',
  DOWNLOAD_STATE_CHANGED: 'DOWNLOAD_STATE_CHANGED',
  FAILURES_SEEN: 'FAILURES_SEEN',
  SHOW_DOWNLOAD: 'SHOW_DOWNLOAD',
  OFFSCREEN_BUILD_FILE_BLOB: 'OFFSCREEN_BUILD_FILE_BLOB'
});

export const ANIMATED_EXPORT_PRESETS = Object.freeze({
  GIF: 'gif',
  WHATSAPP_STICKER: 'whatsapp_sticker',
  SIGNAL_STICKER: 'signal_sticker'
});

export const ANIMATED_FIT_MODES = Object.freeze({
  CONTAIN: 'contain',
  COVER: 'cover'
});

export const ANIMATED_PRESET_SPECS = Object.freeze({
  [ANIMATED_EXPORT_PRESETS.GIF]: Object.freeze({
    id: ANIMATED_EXPORT_PRESETS.GIF,
    ext: 'gif',
    mimeType: 'image/gif',
    maxWidthPx: 480,
    maxHeightPx: 480,
    exactSquare: false,
    paddingPx: 0,
    maxDurationSec: 10,
    maxBytes: 8 * 1024 * 1024,
    defaultFps: 12,
    fpsLadder: Object.freeze([12, 10, 8]),
    qualityLadder: Object.freeze([0.85]),
    scaleLadder: Object.freeze([1, 0.75, 0.6])
  }),
  [ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER]: Object.freeze({
    id: ANIMATED_EXPORT_PRESETS.WHATSAPP_STICKER,
    ext: 'webp',
    mimeType: 'image/webp',
    maxWidthPx: 512,
    maxHeightPx: 512,
    exactSquare: true,
    paddingPx: 0,
    maxDurationSec: 10,
    maxBytes: 500 * 1024,
    defaultFps: 12,
    fpsLadder: Object.freeze([12, 10, 8, 6]),
    qualityLadder: Object.freeze([0.8, 0.65, 0.5, 0.35, 0.22, 0.14]),
    scaleLadder: Object.freeze([1])
  }),
  [ANIMATED_EXPORT_PRESETS.SIGNAL_STICKER]: Object.freeze({
    id: ANIMATED_EXPORT_PRESETS.SIGNAL_STICKER,
    ext: 'png',
    mimeType: 'image/apng',
    maxWidthPx: 512,
    maxHeightPx: 512,
    exactSquare: true,
    paddingPx: 16,
    maxDurationSec: 3,
    maxBytes: 300 * 1024,
    defaultFps: 12,
    fpsLadder: Object.freeze([12, 8, 6, 4]),
    qualityLadder: Object.freeze([1]),
    scaleLadder: Object.freeze([1, 0.75, 0.5625, 0.42, 0.32])
  })
});

export const QUALITY_PREFERENCES = Object.freeze({
  BEST: 'best',
  LOWEST: 'lowest'
});

export const SORT_MODES = Object.freeze({
  DEFAULT: 'default',
  SIZE_DESC: 'size_desc',
  RESOLUTION_DESC: 'resolution_desc',
  DURATION_DESC: 'duration_desc'
});

export const POPUP_VIEW_MODES = Object.freeze({
  LIST: 'list',
  GRID: 'grid'
});

export const IMAGE_CONVERT_FORMATS = Object.freeze({
  ORIGINAL: 'original',
  PNG: 'png',
  JPG: 'jpg'
});

export const ZIP_RENAME_MODES = Object.freeze({
  ORIGINAL: 'original',
  SEQUENTIAL: 'sequential'
});

export const IMAGE_ORIENTATION_FILTERS = Object.freeze({
  ALL: 'all',
  LANDSCAPE: 'landscape',
  PORTRAIT: 'portrait',
  SQUARE: 'square'
});

export const AUDIO_EXPORT_FORMATS = Object.freeze({
  M4A: 'm4a',
  OPUS: 'opus',
  WAV: 'wav'
});

export const FILENAME_TEMPLATES = Object.freeze({
  DEFAULT: 'default',
  HOST_STEM: 'host_stem',
  DATE_STEM: 'date_stem',
  HOST_FOLDER: 'host_folder',
  DATE_FOLDER: 'date_folder',
  TITLE_FOLDER: 'title_folder'
});

export const DOWNLOAD_CATEGORIES = Object.freeze({
  VIDEO: 'video',
  IMAGE: 'image',
  AUDIO: 'audio',
  ANIMATED: 'animated',
  SUBTITLE: 'subtitle'
});

export const DOWNLOAD_FOLDER_SETTING_KEYS = Object.freeze({
  [DOWNLOAD_CATEGORIES.VIDEO]: 'downloadFolderVideo',
  [DOWNLOAD_CATEGORIES.IMAGE]: 'downloadFolderImage',
  [DOWNLOAD_CATEGORIES.AUDIO]: 'downloadFolderAudio',
  [DOWNLOAD_CATEGORIES.ANIMATED]: 'downloadFolderAnimated',
  [DOWNLOAD_CATEGORIES.SUBTITLE]: 'downloadFolderSubtitle'
});

export const DOWNLOAD_FOLDER_ERRORS = Object.freeze({
  ABSOLUTE: 'ABSOLUTE',
  TRAVERSAL: 'TRAVERSAL',
  INVALID_CHARS: 'INVALID_CHARS',
  RESERVED_NAME: 'RESERVED_NAME',
  TOO_DEEP: 'TOO_DEEP',
  TOO_LONG: 'TOO_LONG'
});

export const STREAM_SAVER_PICKER = Object.freeze({
  START_IN: 'downloads',
  ID: 'media-harvest-video'
});

export const DEFAULT_SETTINGS = Object.freeze({
  defaultQuality: QUALITY_PREFERENCES.BEST,
  filenameTemplate: FILENAME_TEMPLATES.DEFAULT,
  minImageDimensionPx: LIMITS.MIN_IMAGE_DIMENSION_PX,
  hlsFetchConcurrency: LIMITS.HLS_FETCH_CONCURRENCY,
  largeStreamWarningMb: LIMITS.DEFAULT_LARGE_STREAM_WARNING_MB,
  jpgQualityPercent: LIMITS.DEFAULT_JPG_QUALITY_PERCENT,
  maxImageResizePx: LIMITS.DEFAULT_MAX_IMAGE_RESIZE_PX,
  audioExportFormat: AUDIO_EXPORT_FORMATS.M4A,
  tabCaptureBitrateMbps: LIMITS.DEFAULT_TAB_CAPTURE_BITRATE_MBPS,
  enableXOverlay: true,
  enableSocialOverlay: true,
  enableGenericVideoOverlay: true,
  enableMseCapture: true,
  enableCompanionCookies: false,
  promptSaveAs: false,
  downloadFolderVideo: '',
  downloadFolderImage: '',
  downloadFolderAudio: '',
  downloadFolderAnimated: '',
  downloadFolderSubtitle: '',
  disabledOverlayHosts: Object.freeze([])
});

export const MSE_CONSTANTS = Object.freeze({
  URL_PREFIX: 'mse://',
  WINDOW_SOURCE: 'media-harvest-mse',
  MAX_MSE_ID_LENGTH: 128,
  // Ids a single MSE_STREAMS_REMOVED message may carry (the bridge tracks at most this many streams).
  // Doubles as the cap on the ids one MSE_LIST_STREAMS answer may carry (bridge and service worker validation).
  MAX_REMOVAL_IDS: 32,
  // How long the service worker waits for one frame to answer an MSE_LIST_STREAMS probe.
  FRAME_PROBE_TIMEOUT_MS: 1000,
  // Default per-stream capture cap in bytes. The classic content scripts keep a local copy (they cannot import).
  DEFAULT_BUFFER_CAP_BYTES: 150 * 1024 * 1024
});

/** Shape of generated request ids: prefix, timestamp, then a short base-36 random suffix (String.slice bounds). */
export const GENERATED_REQUEST_ID = Object.freeze({
  RANDOM_RADIX: 36,
  RANDOM_START: 2,
  RANDOM_END: 8
});

/** Sticker & GIF Pack MSE items: each is staged and converted under `<pack request id><SUB_ID_SEPARATOR><index>`. */
export const STICKER_PACK_MSE = Object.freeze({
  SUB_ID_SEPARATOR: '_mse_'
});

export const NATIVE_HOST = Object.freeze({
  NAME: 'com.mediaharvest.companion',
  // Hosts below MIN_HOST_VERSION are blocked (1.1.0 ignores animated presets and returns the raw video).
  MIN_HOST_VERSION: '1.2.0',
  // Hosts below RECOMMENDED_HOST_VERSION only trigger a warning in Options (1.4.0 never overwrites or skips a file of the same name).
  RECOMMENDED_HOST_VERSION: '1.4.0',
  // How long a successful host status stays valid before the next download pings the host again.
  STATUS_CACHE_TTL_MS: 5 * 60 * 1000,
  ACTION_PING: 'ping',
  ACTION_DOWNLOAD: 'download',
  ACTION_CANCEL: 'cancel',
  EVENT_PROGRESS: 'progress',
  EVENT_DONE: 'done'
});

export const BADGE_CONFIG = Object.freeze({
  BACKGROUND_COLOR: '#0369a1',
  REC_COLOR: '#dc2626',
  REC_TEXT: 'REC',
  FAILURE_COLOR: '#dc2626',
  FAILURE_TEXT: '!'
});

/** Request id prefixes of the buttons injected in pages: the button itself shows a failure. */
export const PAGE_BUTTON_REQUEST_ID_PREFIXES = Object.freeze(['x_', 'site_']);

export const X_INTEGRATION = Object.freeze({
  HOSTNAMES: ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'],
  TWEET_PATH_PATTERN: /^\/([A-Za-z0-9_]+)\/status\/(\d+)/,
  GIF_THUMB_PATTERN: /tweet_video_thumb\/([A-Za-z0-9_-]+)/i,
  TWEET_VIDEO_BASE_URL: 'https://video.twimg.com/tweet_video/',
  // Upper bound accepted for the position a content script reports for a video in its post
  MAX_VIDEOS_PER_POST: 16
});

export const DEFAULT_FILENAMES = Object.freeze({
  BASE: 'media',
  FALLBACK_EXT: 'bin',
  HLS_FMP4_EXT: 'mp4',
  HLS_TS_EXT: 'ts',
  AUDIO_M4A_EXT: 'm4a',
  AUDIO_OPUS_EXT: 'opus',
  AUDIO_WAV_EXT: 'wav',
  AUDIO_MP3_EXT: 'mp3',
  SUBTITLE_EXT: 'vtt',
  SVG_EXT: 'svg',
  ZIP_EXT: 'zip',
  WEBM_EXT: 'webm',
  MKV_EXT: 'mkv',
  GIF_EXT: 'gif',
  WEBP_EXT: 'webp',
  PNG_EXT: 'png',
  WASTICKERS_EXT: 'wastickers',
  STICKER_PACK_BASE: 'sticker-pack',
  STICKER_PACK_INFO: 'pack_info.json',
  WHATSAPP_TRAY_ICON: 'tray_icon.png',
  WASTICKERS_TRAY_ICON: 'tray.png',
  WASTICKERS_TITLE_FILE: 'title.txt',
  WASTICKERS_AUTHOR_FILE: 'author.txt',
  WASTICKERS_DEFAULT_AUTHOR: 'MediaHarvest'
});

export const FILENAME_RULES = Object.freeze({
  /** Shorter URL stems say nothing about the media. */
  MIN_STEM_LENGTH: 3,
  /** Width of a short number placed after the title ("Title_01"). */
  SHORT_NUMBER_PAD: 2,
  HEX_HASH_PATTERN: /^[0-9a-f]{16,}$/i,
  UUID_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  SHORT_NUMBER_PATTERN: /^\d{1,2}$/,
  /** A quality that says so itself ("999p", "1920x1080"); a bare number needs VIDEO_HEIGHTS. */
  EXPLICIT_QUALITY_PATTERN: /^(?:\d{3,4}p|\d{3,4}x\d{3,4})$/i,
  BARE_NUMBER_PATTERN: /^\d{3,4}$/,
  /** Bare numbers read as a quality; any other one ("001", "2024") numbers an episode or a year. */
  VIDEO_HEIGHTS: Object.freeze([
    '144', '240', '270', '288', '360', '404', '432', '480', '486', '540', '576', '720', '900', '1080', '1440',
    '2160', '4320'
  ]),
  /** Title plus its suffix: leaves room for a host or date prefix, and for 3-byte scripts in the byte cap. */
  MAX_TITLE_WITH_SUFFIX_LENGTH: 72,
  /** Unread counter some sites put before the page title; "(500) Days of Summer" is not one. */
  NOTIFICATION_COUNTER_PATTERN: /^\(\d{1,2}\+?\)\s+/,
  /** Unread counters and play markers before a page title, which would give one page several folders. */
  PAGE_TITLE_PREFIX_PATTERN: /^\s*(?:(?:\(\d+\+?\)|\[\d+\+?\])\s+|[\u25B6\u25BA\u23F5]\uFE0F?\s*)+/,
  /** Endings the browser refuses on a folder name; the dot is replaced. */
  BLOCKED_FOLDER_EXTENSION_PATTERN: /\.(lnk|local|scf)$/i,
  /** Endpoint names whose real file name may sit in the query string. */
  ENDPOINT_WORDS: Object.freeze(['image', 'img', 'photo', 'file', 'download', 'media']),
  ENDPOINT_NAME_PARAMS: Object.freeze(['url', 'src', 'file', 'filename']),
  /** Names a player or a packager gives to a video, whatever it shows. */
  GENERIC_VIDEO_WORDS: Object.freeze([
    'master', 'index', 'playlist', 'manifest', 'chunklist', 'chunk', 'media', 'video', 'stream', 'source',
    'output', 'main', 'default', 'videoplayback', 'movie', 'play', 'file', 'prog_index'
  ]),
  CHUNKLIST_VARIANT_PATTERN: /^chunklist_/i,
  /** Link texts that name an action or a format rather than the media (whole text, any case). */
  ACTION_LABELS: Object.freeze([
    'download', 'télécharger', 'play', 'lire', 'watch', 'regarder', 'view', 'voir', 'open', 'ouvrir',
    'save', 'enregistrer', 'link', 'lien', 'here', 'ici', 'click here', 'cliquez ici',
    'sd', 'hd', 'full hd', 'fhd', 'uhd', '4k', 'mp4', 'webm', 'mkv', 'mp3', 'm4a', 'jpg', 'png', 'gif'
  ])
});

export const ZIP_COMPRESSIBLE_EXTENSIONS = Object.freeze([
  'svg',
  'vtt',
  'srt',
  'ttml',
  'ass',
  'ssa',
  'xml',
  'json',
  'txt'
]);

export const LIGHTBOX_BG_MODES = Object.freeze({
  CHECKER: 'checker',
  LIGHT: 'light',
  DARK: 'dark'
});

export const HLS_PLAYLIST_TYPES = Object.freeze({
  VOD: 'VOD',
  EVENT: 'EVENT'
});

export const HLS_SUBTITLE_CONSTANTS = Object.freeze({
  WEBVTT_HEADER: 'WEBVTT'
});

export const UNIT_CONVERSIONS = Object.freeze({
  BYTES_PER_KB: 1024,
  BYTES_PER_MB: 1024 * 1024,
  BYTES_PER_GB: 1024 * 1024 * 1024,
  BITS_PER_KBPS: 1000,
  BITS_PER_MBPS: 1000 * 1000,
  MS_PER_SECOND: 1000,
  SECONDS_PER_MINUTE: 60
});
