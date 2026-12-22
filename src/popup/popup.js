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
  AUDIO_EXPORT_FORMATS,
  COMPANION_DEFAULT_AUDIO_FORMAT,
  DEFAULT_FILENAMES,
  DOWNLOAD_STATES,
  DEFAULT_SETTINGS,
  HOST_ACCESS_ORIGINS,
  IMAGE_CONVERT_FORMATS,
  IMAGE_EXTENSIONS,
  IMAGE_ORIENTATION_FILTERS,
  LIGHTBOX_BG_MODES,
  LIMITS,
  LIVE_RECORD_END_REASONS,
  MEDIA_TYPES,
  MESSAGE_TYPES,
  POPUP_VIEW_MODES,
  SORT_MODES,
  STORAGE_KEYS,
  UNIT_CONVERSIONS,
  ZIP_RENAME_MODES
} from '../config/constants.js';
import { applyTranslations, getUiLanguage, t } from '../shared/i18n.js';
import { isHttpUrl } from '../shared/media_classifier.js';
import { hasIncompleteNote } from '../shared/download_notes.js';
import { isFolderFilenameTemplate, loadSettings, normalizeSettings } from '../shared/settings.js';
import {
  applyStreamMetadata,
  createMediaCard,
  disarmCancelConfirm,
  markInspectionFailed,
  refreshAudioExtractButton,
  refreshMoreButton,
  setProgressBar,
  hideProgressBar,
  setCompanionRunning,
  renderBadges,
  updateCardEntry,
  updateStreamLimitWarning
} from './media_card.js';
import {
  buildAnimatedExportPayload,
  buildStickerPackItem,
  createRovingGroup,
  formatBytes,
  formatDuration,
  isTabCaptureSupported,
  isAriaDisabled,
  isCancelledErrorCode,
  localizeError,
  setAriaDisabled,
  matchesFilter,
  matchesImageQuickFilters,
  matchesSearch,
  runWithConcurrency,
  sortMediaItems
} from './popup_helpers.js';
import {
  closeCardPreview,
  revokeCardPreviewBlob
} from './preview_player.js';
import { handleBatchProgress, applyBatchSnapshot, describeBatchOutcome, isBatchRequestId, runBatchDownloads } from './batch_runner.js';
import { createDownloadOutcomeTracker } from './download_outcome.js';
import { createLightboxController } from './lightbox_controller.js';
import { createHistoryController } from './history_controller.js';
import { createPackController } from './pack_controller.js';
import { readDownloaded, saveClearedAt } from './downloaded_index.js';

/**
 * Resolves popup DOM element references from the active document.
 * @param {Document} doc
 * @returns {object}
 */
export function collectPopupElements(doc) {
  return {
    mediaList: doc.getElementById('mediaList'),
    hintBanner: doc.getElementById('hintBanner'),
    hostAccessBanner: doc.getElementById('hostAccessBanner'),
    hostAccessGrantBtn: doc.getElementById('hostAccessGrantBtn'),
    statusBanner: doc.getElementById('statusBanner'),
    statusAnnouncer: doc.getElementById('statusAnnouncer'),
    cancelZipBtn: doc.getElementById('cancelZipBtn'),
    searchInput: doc.getElementById('searchInput'),
    sortSelect: doc.getElementById('sortSelect'),
    viewModeBtn: doc.getElementById('viewModeBtn'),
    imageFiltersBar: doc.getElementById('imageFiltersBar'),
    minImagePxSelect: doc.getElementById('minImagePxSelect'),
    imageExtFilterSelect: doc.getElementById('imageExtFilterSelect'),
    imageOrientationFilterSelect: doc.getElementById('imageOrientationFilterSelect'),
    imageScaleSelect: doc.getElementById('imageScaleSelect'),
    imageConvertSelect: doc.getElementById('imageConvertSelect'),
    zipRenameSelect: doc.getElementById('zipRenameSelect'),
    selectionBar: doc.getElementById('selectionBar'),
    selectionActions: doc.getElementById('selectionActions'),
    selectionCount: doc.getElementById('selectionCount'),
    selectAllBtn: doc.getElementById('selectAllBtn'),
    clearSelectionBtn: doc.getElementById('clearSelectionBtn'),
    downloadSelectedBtn: doc.getElementById('downloadSelectedBtn'),
    downloadZipBtn: doc.getElementById('downloadZipBtn'),
    imageLightbox: doc.getElementById('imageLightbox'),
    lightboxBackdrop: doc.getElementById('lightboxBackdrop'),
    lightboxTitle: doc.getElementById('lightboxTitle'),
    lightboxMeta: doc.getElementById('lightboxMeta'),
    lightboxStage: doc.getElementById('lightboxStage'),
    lightboxImg: doc.getElementById('lightboxImg'),
    lightboxBgCheckerBtn: doc.getElementById('lightboxBgCheckerBtn'),
    lightboxBgLightBtn: doc.getElementById('lightboxBgLightBtn'),
    lightboxBgDarkBtn: doc.getElementById('lightboxBgDarkBtn'),
    lightboxCopyBtn: doc.getElementById('lightboxCopyBtn'),
    lightboxDownloadBtn: doc.getElementById('lightboxDownloadBtn'),
    lightboxCloseBtn: doc.getElementById('lightboxCloseBtn'),
    lightboxPaletteBar: doc.getElementById('lightboxPaletteBar'),
    lightboxPaletteSwatches: doc.getElementById('lightboxPaletteSwatches'),
    lightboxCurrentColorBtn: doc.getElementById('lightboxCurrentColorBtn'),
    lightboxResetColorsBtn: doc.getElementById('lightboxResetColorsBtn'),
    lightboxStatus: doc.getElementById('lightboxStatus'),
    downloadAllBtn: doc.getElementById('downloadAllBtn'),
    companionPageBtn: doc.getElementById('companionPageBtn'),
    filterBar: doc.getElementById('filterBar'),
    stopBatchBtn: doc.getElementById('stopBatchBtn'),
    batchConfirmBar: doc.getElementById('batchConfirmBar'),
    batchConfirmText: doc.getElementById('batchConfirmText'),
    batchConfirmBtn: doc.getElementById('batchConfirmBtn'),
    batchCancelBtn: doc.getElementById('batchCancelBtn'),
    refreshBtn: doc.getElementById('refreshBtn'),
    reloadTabBtn: doc.getElementById('reloadTabBtn'),
    tabCaptureBtn: doc.getElementById('tabCaptureBtn'),
    tabCaptureLabel: doc.getElementById('tabCaptureLabel'),
    clearBtn: doc.getElementById('clearBtn'),
    packToggleBtn: doc.getElementById('packToggleBtn'),
    packCountBadge: doc.getElementById('packCountBadge'),
    packDrawer: doc.getElementById('packDrawer'),
    packClearBtn: doc.getElementById('packClearBtn'),
    packPresetSelect: doc.getElementById('packPresetSelect'),
    packNameInput: doc.getElementById('packNameInput'),
    packFitSelect: doc.getElementById('packFitSelect'),
    packWastickersLabel: doc.getElementById('packWastickersLabel'),
    packWastickersCheckbox: doc.getElementById('packWastickersCheckbox'),
    packUseCompanionLabel: doc.getElementById('packUseCompanionLabel'),
    packUseCompanionCheckbox: doc.getElementById('packUseCompanionCheckbox'),
    packExportBtn: doc.getElementById('packExportBtn'),
    packList: doc.getElementById('packList'),
    packEmpty: doc.getElementById('packEmpty'),
    historyToggleBtn: doc.getElementById('historyToggleBtn'),
    historyDrawer: doc.getElementById('historyDrawer'),
    historyClearBtn: doc.getElementById('historyClearBtn'),
    historyList: doc.getElementById('historyList'),
    historyEmpty: doc.getElementById('historyEmpty'),
    sidePanelBtn: doc.getElementById('sidePanelBtn'),
    optionsBtn: doc.getElementById('optionsBtn'),
    countAll: doc.getElementById('countAll'),
    countVideos: doc.getElementById('countVideos'),
    countImages: doc.getElementById('countImages'),
    countSvg: doc.getElementById('countSvg'),
    countAudio: doc.getElementById('countAudio'),
    countSubtitles: doc.getElementById('countSubtitles'),
    filterBtns: Array.from(doc.querySelectorAll('.filter-btn'))
  };
}

/** Messages that start a download. */
const DOWNLOAD_MESSAGE_TYPES = new Set([
  MESSAGE_TYPES.DOWNLOAD_MEDIA,
  MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
  MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION,
  MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
  MESSAGE_TYPES.EXPORT_BATCH_ZIP,
  MESSAGE_TYPES.EXPORT_STICKER_PACK,
  MESSAGE_TYPES.OPEN_STREAM_SAVER,
  MESSAGE_TYPES.START_BATCH_QUEUE,
  MESSAGE_TYPES.START_TAB_CAPTURE
]);

/** The creation time inside a request id. */
const REQUEST_TIME_PATTERN = /_(\d+)_/;

/** Requests of the ZIP and sticker pack exports, as this popup names them. */
const ARCHIVE_REQUEST_PREFIXES = ['zip_', 'pack_'];

/** Several late failures of a batch rewrite its summary, and announce it, once. */
const BATCH_SUMMARY_COALESCE_MS = 150;

/**
 * Height of the action popup. A short screen caps it lower: the value must come from the screen,
 * because a cap taken from the popup's own viewport keeps it small once it has shrunk.
 */
const POPUP_MAX_HEIGHT_PX = 560;
const POPUP_MIN_HEIGHT_PX = 320;
/** Tab strip, address and bookmarks bars standing between the screen edge and the popup. */
const BROWSER_CHROME_HEIGHT_PX = 120;

/**
 * How many of the chosen files one press will really queue, as shown to the user.
 * @param {number} count
 * @returns {string}
 */
function queueableCount(count) {
  return String(Math.min(count, LIMITS.MAX_BATCH_QUEUE_ITEMS));
}

/**
 * Last segment of a path, whichever separator it uses.
 * @param {string} path
 * @returns {string}
 */
function leafName(path) {
  return String(path).split(/[\\/]/).pop();
}

/**
 * Creates the popup controller managing tab media state, filtering, sorting, previews, and downloads.
 * @param {object} [deps={}]
 * @returns {object}
 */
export function createPopupController(deps = {}) {
  const doc = deps.documentRef || document;
  const win = deps.windowRef || window;
  const chromeApi = deps.chromeApi || chrome;
  const loadSettingsFn = deps.loadSettingsFn || loadSettings;
  const normalizeSettingsFn = deps.normalizeSettingsFn || normalizeSettings;
  const translateFn = deps.translateFn || t;
  const getLangFn = deps.getUiLanguageFn || getUiLanguage;
  const applyI18nFn = deps.applyTranslationsFn || applyTranslations;
  const searchDebounceMs = typeof deps.searchDebounceMs === 'number' ? deps.searchDebounceMs : 0;
  const renderPageSize = typeof deps.renderPageSize === 'number' && deps.renderPageSize > 0
    ? deps.renderPageSize
    : 40;

  // Nodes reused across renders so keyboard focus survives the debounced re-renders.
  let loadMoreBtn = null;
  let emptyResetBtn = null;
  let emptyReloadBtn = null;
  // Index of the first card to focus after "Load more" revealed new cards, or -1.
  let focusCardIndexAfterRender = -1;

  const state = {
    activeTabId: null,
    activeTabUrl: '',
    activeTabTitle: '',
    filter: 'all',
    searchQuery: '',
    searchDebounceTimer: null,
    renderLimit: renderPageSize,
    activeCompanionUrl: '',
    sortBy: SORT_MODES.DEFAULT,
    viewMode: POPUP_VIEW_MODES.LIST,
    imageConvertFormat: IMAGE_CONVERT_FORMATS.ORIGINAL,
    zipRenameMode: ZIP_RENAME_MODES.ORIGINAL,
    minImagePx: 0,
    imageExtFilter: '',
    imageOrientation: IMAGE_ORIENTATION_FILTERS.ALL,
    imageScalePx: LIMITS.DEFAULT_SVG_RASTER_SIZE_PX,
    activeZipRequestId: '',
    zipCancelRequested: false,
    activeTabCapture: null,
    lightboxEntry: null,
    lightboxBg: LIGHTBOX_BG_MODES.CHECKER,
    lightboxSvgMarkup: '',
    items: [],
    hasBlobVideo: false,
    settings: { ...DEFAULT_SETTINGS },
    hlsMetaByUrl: new Map(),
    cardsByUrl: new Map(),
    refreshDebounceTimer: null,
    loadGeneration: 0,
    lastLoadError: false,
    // Until a load has settled the counts are unknown, so no category is hidden.
    firstLoadSettled: false,
    hasActiveBuildSnapshot: false,
    activeBuildsByUrl: new Map(),
    recentFailures: new Map(),
    knownFailureIds: new Set(),
    // The failure banner on screen, so that a later notice does not take its place.
    failureBanner: null,
    summaryBanner: '',
    // The listed tab is a private one: downloads started from its list stay private.
    listPrivate: false,
    // Addresses saved before, and the history clear that hides the older ones.
    downloaded: new Map(),
    downloadedClearedAt: 0,
    downloadedReadCount: 0,
    downloadedTimer: null,
    requestTabs: new Map(),
    // Until the queue has answered, a running batch may be about to take the banner.
    batchStateKnown: false,
    // Failures received and not shown yet, by tab: the background hands each of them out only once.
    heldFailuresByTab: new Map(),
    shownLoadGeneration: 0,
    localPendingRequestIds: new Set(),
    hydrationQueue: [],
    hydrationScheduled: false,
    selectedUrls: new Set(),
    batchRunning: false,
    batchAbortRequested: false,
    pendingBatchItems: null,
    companionAvailable: false,
    hostAccessGranted: true,
    hostAccessCheckGeneration: 0
  };

  const els = collectPopupElements(doc);
  const headerGroup = createRovingGroup([
    els.refreshBtn,
    els.reloadTabBtn,
    els.tabCaptureBtn,
    els.clearBtn,
    els.packToggleBtn,
    els.historyToggleBtn,
    els.sidePanelBtn,
    els.optionsBtn
  ]);
  const filterGroup = createRovingGroup(els.filterBtns);

  /**
   * Revokes all temporary preview Blob URLs created during popup interaction.
   */
  function revokeAllPreviewBlobs() {
    for (const entry of state.cardsByUrl.values()) {
      revokeCardPreviewBlob(entry);
    }
  }

  /**
   * Displays a status or error message in the popup banner.
   * @param {string} text
   * @param {boolean} [isError=false]
   * @param {{ announce?: boolean, warning?: boolean }} [options={}] announce=false updates the
   *   visible banner only, for high-frequency progress ticks that are announced at milestones
   *   instead; warning=true uses the warning tone for a result that succeeded with a caveat
   */
  function setStatusBanner(text, isError = false, options = {}) {
    if (!text) {
      els.statusBanner.classList.add('hidden');
      els.statusBanner.classList.remove('banner-error');
      els.statusBanner.classList.remove('banner-warning');
      els.statusBanner.textContent = '';
      mirrorStatusToLightbox('', false);
      return;
    }
    els.statusBanner.textContent = text;
    els.statusBanner.classList.remove('hidden');
    els.statusBanner.classList.toggle('banner-error', isError);
    els.statusBanner.classList.toggle('banner-warning', Boolean(options.warning) && !isError);
    if (options.announce !== false) {
      announceStatus(text);
    }
    mirrorStatusToLightbox(text, isError);
  }

  /**
   * Pushes a message to the visually hidden live region read by screen readers.
   * @param {string} text
   */
  function announceStatus(text) {
    if (els.statusAnnouncer) {
      els.statusAnnouncer.textContent = text || '';
    }
  }

  /**
   * The caveat of a download that completed: cut at the segment cap, ended early by the size cap or
   * an unreachable playlist, or missing some segments. Only the most severe one is told: truncated,
   * then end reason, then skipped segments, then excluded stream periods (content left out on
   * purpose, the file is otherwise complete).
   * @param {{ liveEndReason?: string, segmentsTruncated?: boolean, liveSkippedSegments?: number, excludedDurationSec?: number, liveCapBytes?: number }} [result]
   * @returns {string} Empty for a complete file, or for an unknown note.
   */
  function describeDownloadNote(result) {
    if (!hasIncompleteNote(result)) {
      return '';
    }
    const { liveEndReason, segmentsTruncated, liveSkippedSegments, excludedDurationSec, liveCapBytes } = result;
    if (segmentsTruncated === true) {
      return translateFn('popup_status_stream_truncated', [String(LIMITS.MAX_DASH_TIMELINE_SEGMENTS)]);
    }
    if (liveEndReason === LIVE_RECORD_END_REASONS.SIZE_CAP) {
      // The cap a recording ran under can exceed the default when it was spooled to disk.
      const capBytes = Number.isSafeInteger(liveCapBytes) && liveCapBytes > 0 ? liveCapBytes : LIMITS.MAX_HLS_BUFFER_BYTES;
      return translateFn('popup_status_live_truncated_size', [formatBytes(capBytes, translateFn)]);
    }
    if (liveEndReason === LIVE_RECORD_END_REASONS.MULTI_PERIOD) {
      return translateFn('popup_status_live_stopped_multi_period');
    }
    if (liveEndReason === LIVE_RECORD_END_REASONS.FAILED_POLLS) {
      return translateFn('popup_status_live_stopped_unreachable');
    }
    if (Number.isInteger(liveSkippedSegments) && liveSkippedSegments > 0) {
      return translateFn('popup_status_live_segments_skipped', [String(liveSkippedSegments)]);
    }
    return translateFn('popup_status_periods_excluded', [formatDuration(excludedDurationSec) || '0:00']);
  }

  /**
   * Shows the success status of a finished download. A file saved with a caveat is shown as a
   * warning rather than an error.
   * @param {object} [result] See describeDownloadNote.
   * @returns {boolean} Whether a caveat was shown instead of the plain success message.
   */
  function showDownloadSuccessStatus(result) {
    const note = describeDownloadNote(result);
    if (note) {
      setStatusBanner(note, false, { warning: true });
      return true;
    }
    setStatusBanner(translateFn('popup_status_download_started'));
    return false;
  }

  const announcedProgressBuckets = new Map();
  const outcomes = createDownloadOutcomeTracker();
  /** The last batch this popup queued, whose files may still fail after the queue has ended. */
  let currentBatch = null;

  /**
   * Announces a progress message only when it enters a new milestone bucket
   * (every LIMITS.PROGRESS_ANNOUNCE_STEP_PERCENT percent). A non-finite percent
   * (unknown total) announces once per key.
   * @param {string} key
   * @param {number} percent
   * @param {string} text
   */
  function announceProgress(key, percent, text) {
    if (isNewMilestone(key, percent)) {
      announceStatus(text);
    }
  }

  /**
   * Whether a progress value enters a milestone bucket not reached yet under this key.
   * @param {string} key
   * @param {number} percent
   * @returns {boolean}
   */
  function isNewMilestone(key, percent) {
    if (!key) {
      return false;
    }
    const bucket = Number.isFinite(percent)
      ? Math.floor(Math.max(0, Math.min(100, percent)) / LIMITS.PROGRESS_ANNOUNCE_STEP_PERCENT)
      : 0;
    if (announcedProgressBuckets.get(key) === bucket) {
      return false;
    }
    announcedProgressBuckets.set(key, bucket);
    return true;
  }

  /**
   * Forgets the milestone state of a finished progress key.
   * @param {string} key
   */
  function resetProgressAnnouncement(key) {
    announcedProgressBuckets.delete(key);
    announcedProgressBuckets.delete(`lightbox_${key}`);
  }

  /**
   * Computes a completion percentage, or NaN when the total is unknown.
   * @param {number} done
   * @param {number} total
   * @returns {number}
   */
  function progressPercent(done, total) {
    return total > 0 ? ((Number(done) || 0) * 100) / total : Number.NaN;
  }

  /**
   * Moves keyboard focus to a stable control before the element holding it is hidden,
   * so focus is not dropped to the document body.
   * @param {HTMLElement | null} container
   * @param {HTMLElement | null} fallback
   */
  function moveFocusOutOf(container, fallback) {
    if (!container || !fallback || typeof fallback.focus !== 'function') {
      return;
    }
    const active = doc.activeElement;
    if (
      active
      && active !== fallback
      && (active === container || (typeof container.contains === 'function' && container.contains(active)))
    ) {
      fallback.focus();
    }
  }

  let clearConfirmTimer = null;

  /**
   * Disarms the armed "clear detected media" confirmation and cancels its expiry timer.
   * @param {{ clearBanner?: boolean }} [options={}]
   */
  function disarmClearConfirm(options = {}) {
    if (clearConfirmTimer !== null) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
    if (!state.pendingClearConfirm) {
      return;
    }
    state.pendingClearConfirm = false;
    if (els.clearBtn) {
      els.clearBtn.classList.remove('is-active');
    }
    if (options.clearBanner) {
      setStatusBanner('');
    }
  }

  /**
   * The global banner is hidden under the lightbox backdrop, so while the lightbox is open the
   * same message is shown in its own live status line.
   * @param {string} text
   * @param {boolean} isError
   */
  function mirrorStatusToLightbox(text, isError) {
    if (state.lightboxEntry) {
      lightbox.showLightboxStatus(text, isError);
    }
  }

  const lightbox = createLightboxController({
    doc,
    els,
    state,
    translateFn,
    setStatusBanner,
    writeClipboardFn: deps.writeClipboardFn
  });
  const historyCtrl = createHistoryController({
    doc,
    els,
    sendMessage: sendForDrawer,
    translateFn,
    setStatusBanner
  });
  const refreshPackCardButtons = () => {
    for (const entry of state.cardsByUrl.values()) {
      if (!entry.packAddBtn) {
        continue;
      }
      const inPack = packCtrl.hasUrl(entry.item.url);
      entry.packAddBtn.classList.toggle('is-active', inPack);
      entry.packAddBtn.textContent = translateFn(
        inPack ? 'popup_action_in_pack' : 'popup_action_add_to_pack'
      );
    }
  };
  const packCtrl = createPackController({
    doc,
    els,
    sendMessage: sendForDrawer,
    translateFn,
    setStatusBanner,
    onPackChanged: refreshPackCardButtons
  });
  const openLightbox = (entry) => lightbox.openLightbox(entry);
  const closeLightbox = () => lightbox.closeLightbox();
  const applyLightboxBg = (mode) => lightbox.applyLightboxBg(mode);

  /**
   * Hides any open in-DOM batch download confirmation prompt.
   */
  function hideBatchConfirm() {
    state.pendingBatchItems = null;
    if (els.batchConfirmBar) {
      // While a batch starts, updateBatchControls hands the focus to the Stop button instead.
      if (!state.batchRunning) {
        moveFocusOutOf(els.batchConfirmBar, els.searchInput);
      }
      els.batchConfirmBar.classList.add('hidden');
    }
  }

  /** Button that opened the pending batch confirmation, so Cancel and Escape can return to it. */
  let batchConfirmOpener = null;
  /** Set when Confirm was pressed, so the Stop button takes focus once it is visible. */
  let focusStopOnBatchStart = false;

  /**
   * Opens the in-DOM batch confirmation prompt and moves focus to its Confirm button, which
   * announces the labelled group to screen readers.
   * @param {Array<object>} batchItems
   * @param {HTMLElement | null} opener
   */
  function openBatchConfirm(batchItems, opener) {
    state.pendingBatchItems = batchItems;
    batchConfirmOpener = opener || null;
    els.batchConfirmText.textContent = translateFn('popup_confirm_download_all', [queueableCount(batchItems.length)]);
    const visibleNow = getVisibleItems();
    updateBatchControls(visibleNow.filter((item) => !item.isStream), visibleNow);
    if (els.batchConfirmBtn && typeof els.batchConfirmBtn.focus === 'function') {
      els.batchConfirmBtn.focus();
    }
  }

  /**
   * Dismisses the batch confirmation (Cancel or Escape) and returns focus to the button that
   * opened it when that button is visible again, else to the search field.
   */
  function cancelBatchConfirm() {
    const opener = batchConfirmOpener;
    batchConfirmOpener = null;
    hideBatchConfirm();
    renderList();
    const openerUsable = opener
      && typeof opener.focus === 'function'
      && !opener.disabled
      && !opener.classList.contains('hidden')
      && !(opener.closest && opener.closest('.hidden'));
    const target = openerUsable ? opener : els.searchInput;
    if (target && typeof target.focus === 'function') {
      target.focus();
    }
  }

  const VALID_FILTERS = new Set(['all', 'videos', 'images', 'svg', 'audio', 'subtitles']);
  const VALID_SORTS = new Set(Object.values(SORT_MODES));
  const VALID_VIEW_MODES = new Set(Object.values(POPUP_VIEW_MODES));
  const VALID_MIN_IMAGE_PX = new Set(LIMITS.QUICK_MIN_IMAGE_PX_OPTIONS);
  const VALID_SVG_SCALES = new Set(LIMITS.SVG_RASTER_SIZES);
  const QUICK_IMAGE_EXTENSIONS = IMAGE_EXTENSIONS.filter((ext) => ext !== 'jpeg');
  const VALID_IMAGE_EXTS = new Set(['', ...QUICK_IMAGE_EXTENSIONS]);
  const VALID_IMAGE_ORIENTATIONS = new Set(Object.values(IMAGE_ORIENTATION_FILTERS));
  const VALID_ZIP_RENAME_MODES = new Set(Object.values(ZIP_RENAME_MODES));

  /**
   * Populates quick image filter and SVG export resolution selectors from shared constants.
   */
  function populateImageFilterOptions() {
    if (els.minImagePxSelect && els.minImagePxSelect.options && els.minImagePxSelect.options.length === 0) {
      for (const px of LIMITS.QUICK_MIN_IMAGE_PX_OPTIONS) {
        const opt = doc.createElement('option');
        opt.value = String(px);
        opt.textContent = px === 0
          ? translateFn('popup_image_min_px_all')
          : translateFn('popup_image_min_px_value', [String(px)]);
        els.minImagePxSelect.appendChild(opt);
      }
    }
    if (els.imageExtFilterSelect && els.imageExtFilterSelect.options && els.imageExtFilterSelect.options.length === 0) {
      const allOpt = doc.createElement('option');
      allOpt.value = '';
      allOpt.textContent = translateFn('popup_image_ext_all');
      els.imageExtFilterSelect.appendChild(allOpt);
      for (const ext of QUICK_IMAGE_EXTENSIONS) {
        const opt = doc.createElement('option');
        opt.value = ext;
        opt.textContent = ext.toUpperCase();
        els.imageExtFilterSelect.appendChild(opt);
      }
    }
    if (els.imageScaleSelect && els.imageScaleSelect.options && els.imageScaleSelect.options.length === 0) {
      for (const sizePx of LIMITS.SVG_RASTER_SIZES) {
        const opt = doc.createElement('option');
        opt.value = String(sizePx);
        opt.textContent = translateFn('popup_svg_scale_value', [String(sizePx)]);
        els.imageScaleSelect.appendChild(opt);
      }
    }
    if (
      els.imageOrientationFilterSelect
      && els.imageOrientationFilterSelect.options
      && els.imageOrientationFilterSelect.options.length === 0
    ) {
      const orientationOptions = [
        [IMAGE_ORIENTATION_FILTERS.ALL, 'popup_filter_orientation_all'],
        [IMAGE_ORIENTATION_FILTERS.LANDSCAPE, 'popup_filter_orientation_landscape'],
        [IMAGE_ORIENTATION_FILTERS.PORTRAIT, 'popup_filter_orientation_portrait'],
        [IMAGE_ORIENTATION_FILTERS.SQUARE, 'popup_filter_orientation_square']
      ];
      for (const [value, key] of orientationOptions) {
        const opt = doc.createElement('option');
        opt.value = value;
        opt.textContent = translateFn(key);
        els.imageOrientationFilterSelect.appendChild(opt);
      }
    }
  }

  /**
   * Shows and synchronizes quick image filters bar when viewing images or SVG tabs.
   */
  function applyImageFiltersUi() {
    const showImageFilters = state.filter === 'images' || state.filter === 'svg';
    if (els.imageFiltersBar) {
      els.imageFiltersBar.classList.toggle('hidden', !showImageFilters);
    }
    if (els.minImagePxSelect) {
      els.minImagePxSelect.value = String(state.minImagePx || 0);
    }
    if (els.imageExtFilterSelect) {
      els.imageExtFilterSelect.value = state.imageExtFilter || '';
    }
    if (els.imageOrientationFilterSelect) {
      els.imageOrientationFilterSelect.value = state.imageOrientation || IMAGE_ORIENTATION_FILTERS.ALL;
    }
    if (els.imageScaleSelect) {
      els.imageScaleSelect.value = String(state.imageScalePx || LIMITS.DEFAULT_SVG_RASTER_SIZE_PX);
    }
  }

  /**
   * Restores persisted filter category, sort order, and view mode from local extension storage.
   */
  async function restorePopupUiState() {
    if (!chromeApi.storage || !chromeApi.storage.local) {
      return;
    }
    try {
      const stored = await chromeApi.storage.local.get(STORAGE_KEYS.POPUP_UI_STATE);
      const saved = stored && stored[STORAGE_KEYS.POPUP_UI_STATE];
      if (!saved || typeof saved !== 'object') {
        return;
      }
      if (typeof saved.filter === 'string' && VALID_FILTERS.has(saved.filter)) {
        state.filter = saved.filter;
      }
      if (typeof saved.sortBy === 'string' && VALID_SORTS.has(saved.sortBy)) {
        state.sortBy = saved.sortBy;
      }
      if (typeof saved.viewMode === 'string' && VALID_VIEW_MODES.has(saved.viewMode)) {
        state.viewMode = saved.viewMode;
      }
      if (Number.isFinite(saved.minImagePx) && VALID_MIN_IMAGE_PX.has(saved.minImagePx)) {
        state.minImagePx = saved.minImagePx;
      }
      if (typeof saved.imageExtFilter === 'string' && VALID_IMAGE_EXTS.has(saved.imageExtFilter)) {
        state.imageExtFilter = saved.imageExtFilter;
      }
      if (typeof saved.imageOrientation === 'string' && VALID_IMAGE_ORIENTATIONS.has(saved.imageOrientation)) {
        state.imageOrientation = saved.imageOrientation;
      }
      if (Number.isFinite(saved.imageScalePx) && VALID_SVG_SCALES.has(saved.imageScalePx)) {
        state.imageScalePx = saved.imageScalePx;
      }
      if (typeof saved.zipRenameMode === 'string' && VALID_ZIP_RENAME_MODES.has(saved.zipRenameMode)) {
        state.zipRenameMode = saved.zipRenameMode;
      }
      applyActiveFilterUi();
      applyViewModeUi();
      applyImageFiltersUi();
      if (els.sortSelect) {
        els.sortSelect.value = state.sortBy;
      }
      if (els.zipRenameSelect) {
        els.zipRenameSelect.value = state.zipRenameMode;
      }
    } catch {
      // Ignore storage read failures and retain default view state
    }
  }

  /**
   * Saves the active filter category, sort order, and view mode to local extension storage.
   */
  function persistPopupUiState() {
    if (!chromeApi.storage || !chromeApi.storage.local) {
      return;
    }
    try {
      const result = chromeApi.storage.local.set({
        [STORAGE_KEYS.POPUP_UI_STATE]: {
          filter: state.filter,
          sortBy: state.sortBy,
          viewMode: state.viewMode,
          minImagePx: state.minImagePx,
          imageExtFilter: state.imageExtFilter,
          imageOrientation: state.imageOrientation,
          imageScalePx: state.imageScalePx,
          zipRenameMode: state.zipRenameMode
        }
      });
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    } catch {
      // Non-fatal if local storage is unavailable
    }
  }

  /**
   * Synchronizes filter pill active styles and aria-pressed state with state.filter.
   */
  function applyActiveFilterUi() {
    for (const btn of els.filterBtns) {
      const isActive = (btn.dataset.filter || 'all') === state.filter;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    }
    updateFilterVisibility();
  }

  /**
   * Hides the category pills that would open an empty list, keeping "all" and the active one.
   * A pill that disappears under the focus hands it to "all".
   */
  function updateFilterVisibility() {
    const counters = {
      videos: els.countVideos,
      images: els.countImages,
      svg: els.countSvg,
      audio: els.countAudio,
      subtitles: els.countSubtitles
    };
    const allBtn = els.filterBtns.find((btn) => btn.dataset.filter === 'all') || null;
    if (els.filterBar) {
      // A lone "All 0" pill stretched over the row reads as a primary button.
      const nothingDetected = state.firstLoadSettled && state.items.length === 0;
      if (nothingDetected) {
        moveFocusOutOf(els.filterBar, els.searchInput);
      }
      els.filterBar.classList.toggle('hidden', nothingDetected);
    }
    for (const btn of els.filterBtns) {
      const filter = btn.dataset.filter || 'all';
      const counter = counters[filter];
      const empty = state.firstLoadSettled
        && filter !== state.filter
        && Boolean(counter)
        && counter.textContent === '0';
      if (empty) {
        moveFocusOutOf(btn, allBtn);
      }
      btn.classList.toggle('hidden', empty);
    }
    filterGroup.sync(els.filterBtns.find((btn) => (btn.dataset.filter || 'all') === state.filter));
  }

  /**
   * Synchronizes media list layout (list or gallery grid) and toggle button labels.
   */
  function applyViewModeUi() {
    const isGrid = state.viewMode === POPUP_VIEW_MODES.GRID;
    if (els.mediaList && els.mediaList.classList) {
      els.mediaList.classList.toggle('is-grid', isGrid);
    }
    if (els.viewModeBtn) {
      els.viewModeBtn.classList.toggle('is-active', isGrid);
      const key = isGrid ? 'popup_action_view_list' : 'popup_action_view_grid';
      els.viewModeBtn.title = translateFn(key);
      els.viewModeBtn.setAttribute('aria-label', translateFn(key));
    }
  }

  /**
   * Returns true if an item can be targeted by checkbox selection and batch download.
   * @param {object} item
   * @returns {boolean}
   */
  function isItemSelectable(item) {
    return Boolean(item && item.url && !item.isBlocked);
  }

  /**
   * Shows the ZIP cancel button only while a ZIP export is in progress.
   */
  function updateZipCancelUi() {
    if (!els.cancelZipBtn) {
      return;
    }
    const active = Boolean(state.activeZipRequestId);
    if (!active) {
      // Return focus to the control that started the export when it is usable, else to search.
      const zipBtn = els.downloadZipBtn;
      const zipBtnUsable = Boolean(
        zipBtn
        && !zipBtn.disabled
        && !zipBtn.classList.contains('hidden')
        && !(els.selectionBar && els.selectionBar.classList.contains('hidden'))
      );
      moveFocusOutOf(els.cancelZipBtn, zipBtnUsable ? zipBtn : els.searchInput);
      els.cancelZipBtn.disabled = false;
    }
    els.cancelZipBtn.classList.toggle('hidden', !active);
  }

  /**
   * Requests cancellation of the ZIP export in progress.
   */
  function cancelActiveZip() {
    const requestId = state.activeZipRequestId;
    if (!requestId) {
      return;
    }
    state.zipCancelRequested = true;
    if (els.cancelZipBtn) {
      els.cancelZipBtn.disabled = true;
    }
    Promise.resolve(send({
      type: MESSAGE_TYPES.CANCEL_DOWNLOAD,
      requestId
    })).catch(() => {});
  }

  /**
   * Updates multi-select bar labels and button states from current selection and visible items.
   * @param {Array<object>} visible
   */
  function updateSelectionControls(visible) {
    renderSelectionControls(visible);
    // Runs last so the ZIP button already reflects its enabled state when focus returns to it.
    updateZipCancelUi();
  }

  /**
   * Shows or hides the controls that act on a selection, moving the focus off any that disappears.
   * @param {boolean} visible
   * @param {HTMLElement | null} fallback
   */
  function toggleSelectionActions(visible, fallback) {
    const controls = [
      els.selectionCount,
      els.clearSelectionBtn,
      els.zipRenameSelect,
      els.downloadSelectedBtn,
      els.downloadZipBtn
    ].filter(Boolean);
    if (!visible) {
      for (const control of controls) {
        moveFocusOutOf(control, fallback);
      }
      moveFocusOutOf(els.selectionActions, fallback);
    }
    for (const control of controls) {
      control.classList.toggle('hidden', !visible);
    }
    if (els.selectionActions) {
      els.selectionActions.classList.toggle('hidden', !visible);
    }
  }

  /**
   * Renders the selection bar and its buttons.
   * @param {Array<object>} visible
   */
  function renderSelectionControls(visible) {
    if (els.imageConvertSelect) {
      const hasImages = visible.some((item) => item.type === MEDIA_TYPES.IMAGE);
      els.imageConvertSelect.classList.toggle('hidden', !hasImages);
      els.imageConvertSelect.disabled = Boolean(state.batchRunning);
    }
    if (!els.selectionBar || !els.selectAllBtn || !els.downloadSelectedBtn) {
      return;
    }
    const selectableVisible = visible.filter(isItemSelectable);
    if (state.batchRunning || state.pendingBatchItems || selectableVisible.length === 0) {
      moveFocusOutOf(els.selectionBar, els.searchInput);
      toggleSelectionActions(false, els.searchInput);
      els.selectionBar.classList.add('hidden');
      return;
    }

    els.selectionBar.classList.remove('hidden');
    const allVisibleSelected = selectableVisible.every((item) => state.selectedUrls.has(item.url));
    els.selectAllBtn.textContent = translateFn(
      allVisibleSelected ? 'popup_action_deselect_all' : 'popup_action_select_all'
    );

    const selectedTargets = state.items.filter(
      (item) => isItemSelectable(item) && state.selectedUrls.has(item.url)
    );
    els.downloadSelectedBtn.textContent = translateFn(
      'popup_action_download_selected',
      [queueableCount(selectedTargets.length)]
    );
    els.downloadSelectedBtn.disabled = selectedTargets.length === 0 || Boolean(state.activeZipRequestId);
    if (els.downloadZipBtn) {
      const selectedZipTargets = selectedTargets.filter((item) => !item.isStream && !item.isMse);
      els.downloadZipBtn.textContent = translateFn(
        'popup_action_download_zip',
        [String(selectedZipTargets.length)]
      );
      els.downloadZipBtn.disabled = selectedZipTargets.length === 0 || Boolean(state.activeZipRequestId);
    }
    if (els.selectionCount) {
      els.selectionCount.textContent = selectedTargets.length === 1
        ? translateFn('popup_selection_count_one')
        : translateFn('popup_selection_count_other', [String(selectedTargets.length)]);
    }
    toggleSelectionActions(state.selectedUrls.size > 0, els.selectAllBtn);
    if (els.zipRenameSelect) {
      const hasZipSelectable = selectableVisible.some((item) => !item.isStream && !item.isMse);
      if (!hasZipSelectable) {
        els.zipRenameSelect.classList.add('hidden');
      }
      els.zipRenameSelect.disabled = Boolean(state.batchRunning || state.activeZipRequestId);
      els.zipRenameSelect.value = state.zipRenameMode || ZIP_RENAME_MODES.ORIGINAL;
    }
  }

  /**
   * Updates batch action controls to match pending/running/idle state.
   * @param {Array<object>} directVisible
   * @param {Array<object>} visible
   */
  function updateBatchControls(directVisible, visible = directVisible) {
    updateSelectionControls(visible);
    if (state.batchRunning) {
      els.stopBatchBtn.classList.remove('hidden');
      moveFocusOutOf(els.downloadAllBtn, els.stopBatchBtn);
      moveFocusOutOf(els.batchConfirmBar, els.stopBatchBtn);
      els.downloadAllBtn.classList.add('hidden');
      els.batchConfirmBar.classList.add('hidden');
      if (focusStopOnBatchStart) {
        focusStopOnBatchStart = false;
        if (typeof els.stopBatchBtn.focus === 'function') {
          els.stopBatchBtn.focus();
        }
      }
      return;
    }
    moveFocusOutOf(els.stopBatchBtn, els.searchInput);
    els.stopBatchBtn.classList.add('hidden');
    setAriaDisabled(els.stopBatchBtn, false);

    if (state.pendingBatchItems) {
      els.downloadAllBtn.classList.add('hidden');
      els.batchConfirmBar.classList.remove('hidden');
      return;
    }

    if (directVisible.length > 1) {
      els.downloadAllBtn.textContent = translateFn('popup_action_download_all', [queueableCount(directVisible.length)]);
      els.downloadAllBtn.title = visible.length > directVisible.length
        ? translateFn('popup_action_download_all_title')
        : '';
      els.downloadAllBtn.classList.remove('hidden');
    } else {
      els.downloadAllBtn.classList.add('hidden');
    }
  }

  /**
   * Updates category pill counters from the current item list.
   */
  function updateCounts() {
    els.countAll.textContent = String(state.items.length);
    els.countVideos.textContent = String(
      state.items.filter((i) => i.type === MEDIA_TYPES.VIDEO || i.type === MEDIA_TYPES.STREAM).length
    );
    els.countImages.textContent = String(
      state.items.filter((i) => i.type === MEDIA_TYPES.IMAGE).length
    );
    if (els.countSvg) {
      els.countSvg.textContent = String(
        state.items.filter((i) => (i.ext || '').toLowerCase() === DEFAULT_FILENAMES.SVG_EXT).length
      );
    }
    els.countAudio.textContent = String(
      state.items.filter((i) => i.type === MEDIA_TYPES.AUDIO).length
    );
    if (els.countSubtitles) {
      els.countSubtitles.textContent = String(
        state.items.filter((i) => i.type === MEDIA_TYPES.SUBTITLE).length
      );
    }
    updateFilterVisibility();
  }

  /**
   * Filters and sorts the current media list based on active category, search query, and sort mode.
   * @returns {Array<object>}
   */
  function getVisibleItems() {
    const useQuickImageFilters = state.filter === 'images' || state.filter === 'svg';
    const filtered = state.items.filter(
      (item) => matchesFilter(item, state.filter)
        && matchesSearch(item, state.searchQuery)
        && (!useQuickImageFilters || matchesImageQuickFilters(item, {
          minImagePx: state.minImagePx,
          imageExt: state.imageExtFilter,
          orientation: state.imageOrientation
        }))
    );
    return sortMediaItems(filtered, state.sortBy, state.hlsMetaByUrl);
  }

  /**
   * Formats segment download or muxing progress text.
   * @param {number} done
   * @param {number} total
   * @param {{ isLiveRecord?: boolean, bytes?: number, isHls?: boolean }} [opts={}]
   * @returns {string}
   */
  function formatProgressText(done, total, opts = {}) {
    if (total > 0 && done >= total) {
      return translateFn('popup_status_hls_muxing');
    }
    if (opts.isLiveRecord) {
      const sizeLabel = formatBytes(opts.bytes || 0) || translateFn('popup_size_zero_kb');
      return translateFn('popup_status_live_recording', [String(done || 0), sizeLabel]);
    }
    if (total > 0) {
      return translateFn('popup_status_hls_segments', [String(done), String(total)]);
    }
    return translateFn(opts.isHls ? 'popup_status_hls_preparing' : 'popup_status_preparing');
  }

  /**
   * Returns true when an item is an HLS playlist, so HLS specific wording can be used.
   * @param {object} item
   * @returns {boolean}
   */
  function isHlsItem(item) {
    if (!item) {
      return false;
    }
    return (item.ext || '').toLowerCase() === 'm3u8' || /\.m3u8(?:$|[?#])/i.test(item.url || '');
  }

  /**
   * Attaches an active background stream build state onto a rendered media card.
   * @param {object} entry
   * @param {{ requestId: string, done?: number, total?: number, isLiveRecord?: boolean, bytes?: number }} build
   */
  function applyActiveBuildState(entry, build) {
    if (!entry || !build || !build.requestId) {
      return;
    }
    state.recentFailures.delete(entry.item.url);
    entry.activeRequestId = build.requestId;
    entry.showingCapWarning = false;
    entry.showingOutcome = false;
    entry.downloadBtn.disabled = true;
    // Every running build can be cancelled, including the second attempt of an image or a file.
    if (entry.cancelBtn) {
      setAriaDisabled(entry.cancelBtn, false);
      entry.cancelBtn.classList.remove('hidden');
    }
    if (entry.stopRecordBtn) {
      const showStop = Boolean(build.isLiveRecord) && !(build.total > 0 && (build.done || 0) >= build.total);
      setAriaDisabled(entry.stopRecordBtn, !showStop);
      entry.stopRecordBtn.classList.toggle('hidden', !showStop);
    }
    entry.progressEl.className = 'progress-line';
    entry.progressEl.textContent = formatProgressText(build.done || 0, build.total || 0, {
      isLiveRecord: Boolean(build.isLiveRecord),
      bytes: build.bytes || 0,
      isHls: isHlsItem(entry.item)
    });
    entry.progressEl.classList.remove('hidden');
    setProgressBar(entry, build.isLiveRecord ? Number.NaN : progressPercent(build.done, build.total));
    announceProgress(build.requestId, progressPercent(build.done, build.total), entry.progressEl.textContent);
    mirrorCardToLightbox(entry, { key: build.requestId, percent: progressPercent(build.done, build.total) });
  }

  /**
   * Names the finished file in the banner. The browser knows the name it really saved (a stream or
   * a conversion changes the extension); the suggested name is the fallback.
   * @param {{ name: string, downloadId: number }} record
   * @returns {Promise<void> | void}
   */
  function announceDownloaded(record) {
    const show = (name) => setStatusBanner(translateFn('popup_status_download_done', [leafName(name)]));
    if (!chromeApi.downloads || typeof chromeApi.downloads.search !== 'function') {
      show(record.name);
      return undefined;
    }
    return Promise.resolve(chromeApi.downloads.search({ id: record.downloadId }))
      .then((found) => show((Array.isArray(found) && found[0] && found[0].filename) || record.name))
      .catch(() => show(record.name));
  }

  /**
   * Forgets the build that progress messages attached to a card, once its download has ended:
   * left in place, the next list refresh would take the card for a vanished build and clear it.
   * @param {object} entry
   */
  function endCardBuild(entry) {
    entry.activeRequestId = '';
    state.activeBuildsByUrl.delete(entry.item.url);
    for (const button of [entry.stopRecordBtn, entry.cancelBtn]) {
      if (button) {
        moveFocusOutOf(button, entry.downloadBtn);
        button.classList.add('hidden');
        setAriaDisabled(button, false);
      }
    }
    if (entry.cancelBtn) {
      disarmCancelConfirm(entry, cardContext);
    }
  }

  /**
   * Shows on a card what the browser says about the download it started.
   * @param {object} entry
   * @param {{ state: string, error: string, name: string, hasNote: boolean, batch?: object }} record
   *   A batch file changes its card only: the batch speaks once for all of them.
   */
  function renderDownloadOutcome(entry, record) {
    const { progressEl, downloadBtn } = entry;
    const silent = Boolean(record.batch || record.silent);
    hideProgressBar(entry);
    if (record.state !== DOWNLOAD_STATES.IN_PROGRESS && entry.activeRequestId
      && entry.activeRequestId === entry.trackedRequestId) {
      endCardBuild(entry);
    }
    // A paused download or a missed message must not block the button; a running build still does.
    if (!entry.activeRequestId) {
      downloadBtn.disabled = false;
    }
    progressEl.classList.remove('hidden');
    entry.showingCapWarning = false;
    entry.showingOutcome = record.state !== DOWNLOAD_STATES.CANCELLED && record.state !== DOWNLOAD_STATES.UNKNOWN;
    entry.outcomeOver = record.state === DOWNLOAD_STATES.COMPLETE;
    if (record.state === DOWNLOAD_STATES.COMPLETE) {
      state.recentFailures.delete(entry.item.url);
    }
    const saving = record.state === DOWNLOAD_STATES.IN_PROGRESS || record.state === DOWNLOAD_STATES.COMPLETE;
    if (saving && record.note) {
      // The banner speaks for the whole batch, so the card carries the caveat of its file.
      progressEl.className = 'progress-line is-warning';
      progressEl.textContent = record.note;
    } else if (record.state === DOWNLOAD_STATES.IN_PROGRESS) {
      progressEl.className = 'progress-line';
      progressEl.textContent = translateFn('popup_card_state_in_progress');
    } else if (record.state === DOWNLOAD_STATES.COMPLETE) {
      progressEl.className = 'progress-line is-done';
      progressEl.textContent = translateFn('popup_card_state_done');
    } else if (record.state === DOWNLOAD_STATES.INTERRUPTED) {
      progressEl.className = 'error-line';
      progressEl.textContent = localizeError(record.error, translateFn);
    } else {
      progressEl.classList.add('hidden');
      progressEl.textContent = '';
      if (record.state === DOWNLOAD_STATES.CANCELLED && !silent) {
        setStatusBanner(translateFn('popup_status_download_cancelled'));
      }
    }
    // A caveat of a single download is already in the banner, which the lightbox repeats.
    if (!record.hasNote) {
      mirrorCardToLightbox(entry);
    }
    // A truncated or partial file keeps its warning.
    if (record.state === DOWNLOAD_STATES.COMPLETE && !record.hasNote && !silent) {
      announceDownloaded(record);
    }
  }

  /**
   * Records a DOWNLOAD_STATE_CHANGED message against the card that started the download.
   * @param {{ requestId?: string, state: string, error?: string }} message
   */
  function handleDownloadStateChanged(message) {
    const { requestId } = message;
    if (!requestId) {
      return;
    }
    // A resumed download may fail again under the same id: that failure is a new one.
    if (message.state === DOWNLOAD_STATES.IN_PROGRESS) {
      state.knownFailureIds.delete(requestId);
    }
    const record = outcomes.get(requestId);
    if (!record) {
      // The answer to the download request is still on its way.
      if (state.localPendingRequestIds.has(requestId)) {
        outcomes.hold(message);
      } else if (message.state !== DOWNLOAD_STATES.IN_PROGRESS) {
        settleUnrecordedDownload(message);
      }
      return;
    }
    const error = message.error || '';
    if (record.state === message.state && record.error === error) {
      return;
    }
    record.state = message.state;
    record.error = error;
    if (typeof message.downloadId === 'number') {
      record.downloadId = message.downloadId;
    }
    if (record.batch) {
      const { failures } = record.batch;
      let changed = false;
      if (record.state === DOWNLOAD_STATES.INTERRUPTED) {
        changed = !failures.has(requestId);
        failures.set(requestId, record.error);
      } else {
        changed = failures.delete(requestId);
      }
      // A file that merely completes leaves the summary as it is: rewriting it would announce it again.
      if (changed && record.batch === currentBatch && currentBatch.summary) {
        scheduleSummaryRewrite(currentBatch);
      }
    }
    showTrackedOutcome(requestId, record);
  }

  /**
   * Ends a download this popup did not start itself (it was reopened meanwhile), known only through
   * the build its progress messages described.
   * @param {{ requestId: string, state: string, error?: string, downloadId?: number }} message
   */
  function settleUnrecordedDownload(message) {
    const { requestId } = message;
    let buildUrl = '';
    for (const [url, build] of state.activeBuildsByUrl) {
      if (build.requestId === requestId) {
        buildUrl = url;
        state.activeBuildsByUrl.delete(url);
      }
    }
    const entry = findCardEntryForBuild(requestId, buildUrl);
    const url = entry ? entry.item.url : buildUrl;
    // Nothing on screen ever mentioned this request: what the background kept of it is read again.
    if (!url) {
      if (message.state === DOWNLOAD_STATES.INTERRUPTED) {
        scheduleMediaRefresh();
      }
      return;
    }
    const item = entry ? entry.item : state.items.find((candidate) => candidate.url === url);
    const record = {
      url,
      name: (item && item.suggestedFilename) || '',
      hasNote: false,
      downloadId: message.downloadId,
      state: message.state,
      error: message.error || '',
      // A running batch speaks for its own files.
      silent: state.batchRunning && isBatchRequestId(requestId)
    };
    outcomes.track(requestId, record);
    resetProgressAnnouncement(requestId);
    if (entry) {
      entry.activeRequestId = requestId;
      entry.trackedRequestId = requestId;
      showTrackedOutcome(requestId, record);
      return;
    }
    if (record.silent) {
      return;
    }
    if (record.state === DOWNLOAD_STATES.INTERRUPTED) {
      reportFailure({ requestId, name: record.name, error: record.error });
    } else if (record.state === DOWNLOAD_STATES.CANCELLED) {
      setStatusBanner(translateFn('popup_status_download_cancelled'));
    } else if (record.state === DOWNLOAD_STATES.COMPLETE && record.name) {
      announceDownloaded(record);
    }
  }

  /**
   * Says in the banner that a file failed, naming it when its name is known.
   * @param {{ name: string, error: string }} record
   */
  function showFailureBanner(record) {
    const reason = localizeError(record.error, translateFn);
    setFailureBanner(record.name
      ? translateFn('popup_status_download_failed_named', [leafName(record.name), reason])
      : reason);
  }

  /**
   * Writes a failure in the banner and remembers it, for the notices that may follow.
   * @param {string} failureText
   * @param {string} [before] What the banner keeps saying ahead of it.
   */
  function setFailureBanner(failureText, before = '') {
    const banner = before ? `${before} ${failureText}` : failureText;
    state.failureBanner = { text: failureText, banner };
    setStatusBanner(banner, true);
  }

  /**
   * Writes a notice that follows a list load: a failure the load just showed stays next to it.
   * @param {string} text
   */
  function setNoticeBanner(text) {
    const shown = state.failureBanner;
    if (shown && els.statusBanner.textContent === shown.banner) {
      setFailureBanner(shown.text, text);
    } else {
      setStatusBanner(text);
    }
  }

  /**
   * Tells the background which failures the user has been shown, so that only those are forgotten.
   * @param {string[]} requestIds
   */
  function markFailuresSeen(requestIds) {
    // A popup page left in a background tab shows nothing to anyone.
    if (doc.visibilityState === 'hidden') {
      return;
    }
    const fresh = requestIds.filter((requestId) => requestId && !state.knownFailureIds.has(requestId));
    if (fresh.length === 0) {
      return;
    }
    for (const requestId of fresh) {
      state.knownFailureIds.add(requestId);
    }
    const byTab = new Map();
    for (const requestId of fresh) {
      const tabId = state.requestTabs.get(requestId) ?? state.activeTabId;
      byTab.set(tabId, [...(byTab.get(tabId) || []), requestId]);
    }
    for (const [tabId, ids] of byTab) {
      if (typeof tabId !== 'number') {
        continue;
      }
      // The background refuses a longer list.
      for (let start = 0; start < ids.length; start += LIMITS.MAX_TAB_FAILURES) {
        Promise.resolve(send({
          type: MESSAGE_TYPES.FAILURES_SEEN,
          tabId,
          requestIds: ids.slice(start, start + LIMITS.MAX_TAB_FAILURES)
        })).catch(() => {});
      }
    }
  }

  /**
   * Whether the card of a file is on screen to carry its status.
   * @param {object | null | undefined} entry
   * @returns {boolean}
   */
  function isCardShown(entry) {
    return Boolean(entry) && !entry.card.classList.contains('hidden');
  }

  /**
   * Whether a request built one file out of several: no card stands for it.
   * @param {string | undefined} requestId
   * @returns {boolean}
   */
  function isArchiveRequestId(requestId) {
    return ARCHIVE_REQUEST_PREFIXES.some((prefix) => String(requestId).startsWith(prefix));
  }

  /**
   * Shows a failure of a single request where the user can see it, and only then marks it seen: on
   * its card when that is on screen, else in the banner, under the file name when it has one.
   * @param {{ requestId: string, entry?: object | null, name?: string, error: string }} failure
   */
  function reportFailure({ requestId, entry, name, error }) {
    if (!isCardShown(entry)) {
      showFailureBanner({ name, error });
    }
    markFailuresSeen([requestId]);
  }

  /**
   * Sends a message to the background. A request that starts a download remembers its tab, and says
   * so when the list it starts from came from a private window.
   * @param {{ type: string, payload?: object, items?: object[] }} message
   * @returns {Promise<any>}
   */
  function send(message) {
    if (!DOWNLOAD_MESSAGE_TYPES.has(message.type)) {
      return chromeApi.runtime.sendMessage(message);
    }
    const marked = (request) => {
      rememberRequestTab(request.requestId, typeof request.tabId === 'number' ? request.tabId : state.activeTabId);
      return state.listPrivate ? { ...request, privateOrigin: true } : request;
    };
    return chromeApi.runtime.sendMessage({
      ...message,
      ...(message.payload ? { payload: marked(message.payload) } : {}),
      ...(message.items ? { items: message.items.map(marked) } : {})
    });
  }

  /**
   * Notes the tab a request belongs to: its failure is kept there, whatever tab is shown by then.
   * @param {string | undefined} requestId
   * @param {number | null | undefined} tabId
   */
  function rememberRequestTab(requestId, tabId) {
    if (requestId && typeof tabId === 'number') {
      state.requestTabs.set(requestId, tabId);
    }
  }

  /**
   * Passes a request of a drawer to the background. The drawer says itself why it failed.
   * @param {{ type: string, payload?: { requestId?: string, url?: string } }} message
   * @returns {Promise<object>}
   */
  async function sendForDrawer(message) {
    const response = await send(message);
    if (message.type === MESSAGE_TYPES.CLEAR_DOWNLOAD_HISTORY && response?.ok !== false) {
      state.downloadedClearedAt = Date.now();
      saveClearedAt(chromeApi, state.downloadedClearedAt);
      renderDownloadedMarks();
    }
    const { requestId, url } = message.payload || {};
    if (response && !response.ok && requestId && !isCancelledErrorCode(response.error)) {
      markFailuresSeen([requestId]);
    } else if (response && response.ok && message.type === MESSAGE_TYPES.DOWNLOAD_MEDIA) {
      forgetRecentFailure(url);
    }
    return response;
  }

  /**
   * Drops the kept failure of a file that a newer attempt has taken over.
   * @param {string} url
   */
  function forgetRecentFailure(url) {
    if (!state.recentFailures.delete(url)) {
      return;
    }
    const entry = state.cardsByUrl.get(url);
    if (entry && entry.showsRecentFailure) {
      entry.showsRecentFailure = false;
      if (!entry.activeRequestId && !entry.trackedRequestId) {
        entry.showingOutcome = false;
        entry.progressEl.classList.add('hidden');
        entry.progressEl.textContent = '';
        updateStreamLimitWarning(entry, cardContext);
      }
    }
  }

  /**
   * Whether the card's own attempt has the last word over a kept failure: it is still running, it is
   * the failed one, or it started later. Request ids carry the time they were made.
   * @param {object} entry
   * @param {{ requestId: string }} failure
   * @returns {boolean}
   */
  function isOutdatedByCard(entry, failure) {
    if (entry.activeRequestId) {
      return true;
    }
    const own = entry.trackedRequestId;
    if (!own) {
      return false;
    }
    const record = outcomes.get(own);
    if (own === failure.requestId || (record && (record.state === null || record.state === DOWNLOAD_STATES.IN_PROGRESS))) {
      return true;
    }
    const startedAt = (requestId) => Number((REQUEST_TIME_PATTERN.exec(requestId) || [])[1]);
    return startedAt(own) >= startedAt(failure.requestId);
  }

  /**
   * Writes on a card the failure that happened while no popup was open to show it.
   * @param {object} entry
   */
  function showRecentFailure(entry) {
    const failure = state.recentFailures.get(entry.item.url);
    if (!failure || isOutdatedByCard(entry, failure)) {
      return;
    }
    // Another tab listing the same file keeps its card: the failure is not its own.
    if (failure.tabId !== state.activeTabId) {
      if (entry.showsRecentFailure) {
        entry.showsRecentFailure = false;
        entry.showingOutcome = false;
        entry.progressEl.classList.add('hidden');
        entry.progressEl.textContent = '';
        updateStreamLimitWarning(entry, cardContext);
      }
      return;
    }
    // An earlier, finished attempt of this card no longer has the last word.
    entry.trackedRequestId = '';
    entry.showsRecentFailure = true;
    entry.showingCapWarning = false;
    entry.showingOutcome = true;
    entry.outcomeOver = false;
    entry.progressEl.className = 'error-line';
    entry.progressEl.textContent = localizeError(failure.error, translateFn);
    entry.progressEl.classList.remove('hidden');
  }

  /**
   * Keeps the failures of an answer until they are on screen, whatever becomes of the load that
   * asked for them. The background still has them: an answer repeats what was not acknowledged.
   * @param {number} tabId
   * @param {Array<object> | undefined} failures Newest first.
   */
  function holdRecentFailures(tabId, failures) {
    if (!Array.isArray(failures) || failures.length === 0) {
      return;
    }
    const byId = new Map([...failures, ...(state.heldFailuresByTab.get(tabId) || [])]
      .filter((failure) => failure && !state.knownFailureIds.has(failure.requestId))
      .map((failure) => [failure.requestId, failure]));
    for (const requestId of byId.keys()) {
      rememberRequestTab(requestId, tabId);
    }
    state.heldFailuresByTab.delete(tabId);
    state.heldFailuresByTab.set(tabId, [...byId.values()].slice(0, LIMITS.MAX_TAB_FAILURES));
    if (state.heldFailuresByTab.size > LIMITS.MAX_TAB_FAILURES) {
      state.heldFailuresByTab.delete(state.heldFailuresByTab.keys().next().value);
    }
  }

  /**
   * Shows the failures held for the displayed tab, once its list is up to date: on their card when
   * it is on screen, otherwise in one banner naming the latest of them. Only what was shown is
   * acknowledged; a banner that a batch or a capture has to keep waits for its end.
   * @param {{ append?: boolean }} [options={}] append keeps the banner text that ends a batch or capture
   */
  function presentRecentFailures({ append = false } = {}) {
    const tabId = state.activeTabId;
    if (state.shownLoadGeneration !== state.loadGeneration || !state.heldFailuresByTab.has(tabId)) {
      return;
    }
    const failures = state.heldFailuresByTab.get(tabId)
      .filter((failure) => !state.knownFailureIds.has(failure.requestId));
    // Oldest first, so that the latest failure of a file is the one that stays.
    for (const failure of [...failures].reverse()) {
      if (failure.url && state.items.some((item) => item.url === failure.url)) {
        state.recentFailures.set(failure.url, { ...failure, tabId });
      }
    }
    for (const entry of state.cardsByUrl.values()) {
      showRecentFailure(entry);
    }
    const shown = [];
    const offCard = [];
    for (const failure of failures) {
      const entry = failure.url ? state.cardsByUrl.get(failure.url) : null;
      // A newer attempt on that card has taken over: its own status is what there is to see.
      if (entry && (isOutdatedByCard(entry, failure) || isCardShown(entry))) {
        shown.push(failure);
      } else {
        offCard.push(failure);
      }
    }
    const busy = !state.batchStateKnown || state.batchRunning || Boolean(state.activeTabCapture);
    if (offCard.length > 0 && !busy) {
      showKeptFailuresBanner(offCard, append);
      shown.push(...offCard);
    }
    // A hidden page keeps them all, and shows them again once it is looked at.
    if (doc.visibilityState === 'hidden') {
      return;
    }
    state.heldFailuresByTab.set(tabId, failures.filter((failure) => !shown.includes(failure)));
    markFailuresSeen(shown.map((failure) => failure.requestId));
  }

  /**
   * Says in one banner that downloads failed, naming the latest of them when it has a name.
   * @param {Array<{ name: string }>} failures Newest first, at least one.
   * @param {boolean} append
   */
  function showKeptFailuresBanner(failures, append) {
    const { name } = failures[0];
    const plural = failures.length === 1 ? 'one' : 'other';
    const args = failures.length === 1 ? [] : [String(failures.length)];
    const text = name
      ? translateFn(`popup_status_recent_failures_named_${plural}`, [...args, leafName(name)])
      : translateFn(`popup_status_recent_failures_${plural}`, args);
    const current = els.statusBanner.textContent;
    const summary = current !== '' && current === state.summaryBanner;
    let before = append || summary ? current : '';
    // Told again to a page looked at only now: the failure part is rewritten, not doubled.
    const shown = state.failureBanner;
    if (shown && before === shown.banner) {
      before = before.slice(0, -shown.text.length).trim();
    }
    setFailureBanner(text, before);
    if (summary) {
      state.summaryBanner = els.statusBanner.textContent;
      // A late rewrite of the summary still recognizes its own banner.
      if (currentBatch && current === currentBatch.bannerText) {
        currentBatch.bannerText = state.summaryBanner;
      }
    }
  }

  /**
   * Repeats a card's status line inside the lightbox, which hides the card while open on it.
   * @param {object} entry
   * @param {{ key: string, percent: number }} [progress] Set for a progress tick.
   */
  function mirrorCardToLightbox(entry, progress) {
    const { progressEl } = entry;
    if (state.lightboxEntry !== entry || progressEl.classList.contains('hidden')) {
      return;
    }
    const shown = els.lightboxStatus ? els.lightboxStatus.textContent : '';
    if (shown === progressEl.textContent) {
      return;
    }
    // A live region: progress is written at the same milestones as it is announced.
    if (progress && !isNewMilestone(`lightbox_${progress.key}`, progress.percent) && shown) {
      return;
    }
    lightbox.showLightboxStatus(progressEl.textContent, progressEl.classList.contains('error-line'));
  }

  /**
   * Renders a record on its card, when that card still follows this request.
   * @param {string} requestId
   * @param {object} record
   */
  function showTrackedOutcome(requestId, record) {
    const entry = state.cardsByUrl.get(record.url);
    const followed = Boolean(entry) && entry.trackedRequestId === requestId;
    if (followed) {
      renderDownloadOutcome(entry, record);
    }
    // A failure must be seen: without a card on screen to carry it, the banner does.
    const unseen = !followed || state.lightboxEntry || entry.card.classList.contains('hidden');
    // A batch speaks for its files only while its progress or its summary is what the banner shows.
    const { batch } = record;
    const alone = !record.silent && (!batch || batch !== currentBatch
      || Boolean(batch.summary && els.statusBanner.textContent !== batch.bannerText));
    if (record.state !== DOWNLOAD_STATES.INTERRUPTED) {
      return;
    }
    if (alone && unseen) {
      showFailureBanner(record);
      markFailuresSeen([requestId]);
      return;
    }
    if (followed && isCardShown(entry)) {
      markFailuresSeen([requestId]);
    }
    // A batch file may have no card at all.
    if (!record.batch && entry) {
      if (els.statusBanner && els.statusBanner.textContent === translateFn('popup_status_download_started')) {
        setStatusBanner('');
      }
      announceStatus(entry.progressEl.textContent);
    }
  }

  /**
   * Follows a download the browser accepted until its real end.
   * @param {object} entry
   * @param {string} requestId
   * @param {{ name: string, hasNote: boolean, downloadId: number }} details
   */
  function trackDownload(entry, requestId, { name, hasNote, downloadId }) {
    const record = { url: entry.item.url, name, hasNote, downloadId, state: DOWNLOAD_STATES.IN_PROGRESS, error: '' };
    const early = outcomes.track(requestId, record);
    entry.trackedRequestId = requestId;
    renderDownloadOutcome(entry, record);
    if (early) {
      handleDownloadStateChanged(early);
    }
  }

  /**
   * Clears active category filter and search query back to all detected items.
   */
  function resetFilters() {
    state.filter = 'all';
    state.searchQuery = '';
    state.minImagePx = 0;
    state.imageExtFilter = '';
    state.imageOrientation = IMAGE_ORIENTATION_FILTERS.ALL;
    if (els.searchInput) {
      els.searchInput.value = '';
    }
    applyActiveFilterUi();
    applyImageFiltersUi();
    persistPopupUiState();
    // The render below removes the focused Reset button.
    const allBtn = els.filterBtns.find((btn) => btn.dataset.filter === 'all');
    if (allBtn && typeof allBtn.focus === 'function') {
      allBtn.focus();
    }
    hideBatchConfirm();
    renderList();
  }

  /**
   * Triggers a download request via the background service worker.
   * @param {object} entry
   * @param {string | undefined} selectedPlaylistUrl
   * @param {string} [selectedAudioUrl='']
   * @param {{ audioOnly?: boolean, convertTo?: string, filenameOverride?: string, recordLive?: boolean }} [options={}]
   */
  async function triggerDownload(entry, selectedPlaylistUrl, selectedAudioUrl = '', options = {}) {
    const { item, downloadBtn, cancelBtn, stopRecordBtn, progressEl } = entry;
    const convertTo = typeof options.convertTo === 'string' ? options.convertTo : '';
    const rasterSizePx = convertTo
      ? (Number(state.imageScalePx) || LIMITS.DEFAULT_SVG_RASTER_SIZE_PX)
      : 0;
    const recordLive = Boolean(options.recordLive || (item.canRecordLive && !options.audioOnly && !convertTo));
    const isAudioWavExtract = Boolean(options.audioOnly && !item.isStream && !item.isMse);
    const isSvgSymbolExtract = Boolean(item.svgSymbolId && !convertTo && !item.isStream);
    const isOffscreenBuild = Boolean(
      item.isStream || item.isMse || convertTo || isAudioWavExtract || isSvgSymbolExtract
    );
    const requestId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    entry.activeRequestId = requestId;
    entry.trackedRequestId = '';
    entry.showingCapWarning = false;
    entry.showingOutcome = false;
    state.localPendingRequestIds.add(requestId);
    state.recentFailures.delete(item.url);
    setStatusBanner('');
    downloadBtn.disabled = true;
    if (entry.audioExtractBtn) {
      entry.audioExtractBtn.disabled = true;
    }
    if (recordLive && stopRecordBtn) {
      setAriaDisabled(stopRecordBtn, false);
      stopRecordBtn.classList.remove('hidden');
    }
    if (isOffscreenBuild && cancelBtn) {
      setAriaDisabled(cancelBtn, false);
      cancelBtn.classList.remove('hidden');
    }
    progressEl.className = 'progress-line';
    progressEl.textContent = isOffscreenBuild
      ? (recordLive
        ? formatProgressText(0, 0, { isLiveRecord: true, bytes: 0 })
        : translateFn(isHlsItem(item) ? 'popup_status_hls_preparing' : 'popup_status_preparing'))
      : '';
    progressEl.classList.toggle('hidden', !isOffscreenBuild);
    hideProgressBar(entry);
    if (isOffscreenBuild) {
      setProgressBar(entry, Number.NaN);
      announceProgress(requestId, 0, progressEl.textContent);
      mirrorCardToLightbox(entry);
    }

    let failed = false;
    let accepted = null;
    try {
      const effectiveUrl = entry.recoloredSvgUrl || item.url;
      const response = await send({
        type: MESSAGE_TYPES.DOWNLOAD_MEDIA,
        payload: {
          url: effectiveUrl,
          playlistUrl: selectedPlaylistUrl || effectiveUrl,
          audioUrl: selectedAudioUrl || '',
          audioOnly: Boolean(options.audioOnly),
          recordLive,
          convertTo,
          rasterSizePx,
          svgSymbolId: entry.recoloredSvgUrl ? '' : (item.svgSymbolId || ''),
          width: item.width || 0,
          height: item.height || 0,
          isStream: Boolean(item.isStream),
          isMse: Boolean(item.isMse),
          mseId: item.mseId || '',
          frameId: typeof item.frameId === 'number' ? item.frameId : undefined,
          ext: item.ext || '',
          mediaType: item.type || '',
          referer: item.referer || state.activeTabUrl || '',
          tabId: typeof state.activeTabId === 'number' ? state.activeTabId : -1,
          filename: options.filenameOverride || item.suggestedFilename,
          allowFolders: isFolderFilenameTemplate(state.settings.filenameTemplate),
          saveAs: Boolean(state.settings.promptSaveAs),
          requestId
        }
      });

      if (!response || !response.ok) {
        throw new Error((response && response.error) || 'DOWNLOAD_FAILED');
      }
      const hasNote = showDownloadSuccessStatus(response);
      if (isOffscreenBuild) {
        progressEl.classList.add('hidden');
      }
      if (typeof response.downloadId === 'number') {
        const target = options.filenameOverride || item.suggestedFilename || DEFAULT_FILENAMES.BASE;
        accepted = { name: target, hasNote, downloadId: response.downloadId };
      }
    } catch (err) {
      failed = true;
      entry.showingOutcome = true;
      entry.outcomeOver = Boolean(err) && err.message === 'DOWNLOAD_CANCELLED';
      if (err && err.message === 'DOWNLOAD_CANCELLED') {
        progressEl.className = 'progress-line';
        progressEl.textContent = localizeError(err.message, translateFn);
        progressEl.classList.remove('hidden');
        setStatusBanner(translateFn('popup_status_download_cancelled'));
      } else {
        progressEl.className = 'error-line';
        progressEl.textContent = localizeError(err.message, translateFn);
        progressEl.classList.remove('hidden');
        announceStatus(progressEl.textContent);
        reportFailure({ requestId, entry, name: item.suggestedFilename, error: err.message });
      }
      mirrorCardToLightbox(entry);
    } finally {
      state.localPendingRequestIds.delete(requestId);
      resetProgressAnnouncement(requestId);
      hideProgressBar(entry);
      if (entry.activeRequestId === requestId) {
        entry.activeRequestId = '';
      }
      downloadBtn.disabled = false;
      moveFocusOutOf(cancelBtn, downloadBtn);
      moveFocusOutOf(stopRecordBtn, downloadBtn);
      if (stopRecordBtn) {
        stopRecordBtn.classList.add('hidden');
        setAriaDisabled(stopRecordBtn, false);
      }
      if (cancelBtn) {
        disarmCancelConfirm(entry, cardContext);
        cancelBtn.classList.add('hidden');
        setAriaDisabled(cancelBtn, false);
      }
      downloadBtn.disabled = false;
      if (entry.audioExtractBtn) {
        entry.audioExtractBtn.disabled = false;
      }
      if (accepted) {
        trackDownload(entry, requestId, accepted);
      } else if (!failed) {
        updateStreamLimitWarning(entry, cardContext);
      }
    }
  }

  /**
   * Enqueues a stream card entry for bounded manifest inspection.
   * @param {object} entry
   */
  function enqueueStreamHydration(entry) {
    if (entry.hlsHydrated) {
      return;
    }
    entry.hlsHydrated = true;
    state.hydrationQueue.push(entry);
    if (!state.hydrationScheduled) {
      state.hydrationScheduled = true;
      queueMicrotask(flushHydrationQueue);
    }
  }

  /**
   * Triggers a download for an HLS subtitle track from a stream card.
   * @param {object} entry
   * @param {string} subtitleUrl
   */
  async function triggerSubtitleDownload(entry, subtitleUrl, subtitleFormat = 'vtt') {
    if (!subtitleUrl) {
      return;
    }
    const fmt = subtitleFormat === 'srt' ? 'srt' : 'vtt';
    const baseName = (entry.item.suggestedFilename || DEFAULT_FILENAMES.BASE).replace(/\.[^./\\]+$/, '');
    const stem = `${baseName}_subtitles`;
    if (entry.subtitleBtn) {
      entry.subtitleBtn.disabled = true;
    }
    if (entry.subtitleSrtBtn) {
      entry.subtitleSrtBtn.disabled = true;
    }
    // A direct subtitle file (VTT to SRT) involves no HLS playlist: keep the status neutral.
    const isDirectSubtitle = entry.item.type === MEDIA_TYPES.SUBTITLE && !entry.item.isStream;
    setStatusBanner(translateFn(isDirectSubtitle ? 'popup_status_preparing' : 'popup_status_hls_preparing'));
    const requestId = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const response = await sendForDrawer({
        type: MESSAGE_TYPES.DOWNLOAD_HLS_SUBTITLE,
        payload: {
          requestId,
          subtitleUrl,
          subtitleFormat: fmt,
          filename: stem,
          // Protected playlists only answer to the page that embeds them.
          referer: entry.item.referer || state.activeTabUrl || '',
          tabId: typeof state.activeTabId === 'number' ? state.activeTabId : -1,
          allowFolders: isFolderFilenameTemplate(state.settings.filenameTemplate),
          saveAs: Boolean(state.settings.promptSaveAs)
        }
      });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || 'DOWNLOAD_FAILED');
      }
      setStatusBanner(translateFn('popup_status_download_started'));
    } catch (err) {
      setStatusBanner(localizeError(err && err.message, translateFn), true);
    } finally {
      if (entry.subtitleBtn) {
        entry.subtitleBtn.disabled = false;
      }
      if (entry.subtitleSrtBtn) {
        entry.subtitleSrtBtn.disabled = false;
      }
    }
  }

  /**
   * Sends a target URL or page URL to the local Native Messaging companion (yt-dlp/ffmpeg).
   * @param {object | null} entry
   * @param {string} targetUrl
   * @param {{ audioOnly?: boolean, audioFormat?: string }} [options={}]
   */
  async function triggerCompanionDownload(entry, targetUrl, options = {}) {
    const resolvedUrl = targetUrl || state.activeTabUrl;
    if (!resolvedUrl) {
      return;
    }
    if (state.activeCompanionUrl && state.activeCompanionUrl === resolvedUrl) {
      send({
        type: MESSAGE_TYPES.CANCEL_COMPANION_DOWNLOAD,
        url: resolvedUrl
      }).catch(() => {});
      return;
    }
    state.activeCompanionUrl = resolvedUrl;
    setCompanionRunning(entry, true);
    const prevCardCompanionLabel = entry && entry.companionBtn ? entry.companionBtn.textContent : '';
    const prevPageCompanionLabel = els.companionPageBtn && !entry ? els.companionPageBtn.textContent : '';
    if (entry && entry.companionBtn) {
      entry.companionBtn.textContent = translateFn('popup_action_cancel');
    }
    if (entry && entry.audioExtractBtn) {
      entry.audioExtractBtn.disabled = true;
    }
    if (els.companionPageBtn && !entry) {
      els.companionPageBtn.textContent = translateFn('popup_action_cancel');
    }
    resetProgressAnnouncement('companion');
    setStatusBanner(translateFn('popup_status_companion_started'));
    try {
      const baseFilename = entry && entry.item ? entry.item.suggestedFilename : '';
      // The suggested name ends with a MIME-derived extension (possibly unknown, e.g. x-wav): always send the stem.
      const baseStem = baseFilename ? baseFilename.replace(/\.[^./\\]+$/, '') : '';
      const targetFilename = options.audioOnly && baseStem ? `${baseStem}_audio` : baseStem;
      const response = await send({
        type: MESSAGE_TYPES.DOWNLOAD_WITH_COMPANION,
        payload: {
          url: resolvedUrl,
          referer: state.activeTabUrl || '',
          filename: targetFilename,
          quality: state.settings.defaultQuality,
          audioOnly: Boolean(options.audioOnly),
          audioFormat: typeof options.audioFormat === 'string' ? options.audioFormat : COMPANION_DEFAULT_AUDIO_FORMAT
        }
      });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || 'COMPANION_FAILED');
      }
      // Hosts below 1.4.0 do not report the file.
      setStatusBanner(response.outputFile
        ? translateFn('popup_status_download_done', [leafName(response.outputFile)])
        : translateFn('popup_status_companion_done'));
    } catch (err) {
      const code = err && err.message;
      setStatusBanner(localizeError(code, translateFn), !isCancelledErrorCode(code));
    } finally {
      if (state.activeCompanionUrl === resolvedUrl) {
        state.activeCompanionUrl = '';
      }
      setCompanionRunning(entry, false);
      if (entry && entry.companionBtn) {
        entry.companionBtn.disabled = false;
        entry.companionBtn.textContent = prevCardCompanionLabel;
      }
      if (entry && entry.audioExtractBtn) {
        entry.audioExtractBtn.disabled = false;
      }
      if (els.companionPageBtn && !entry) {
        els.companionPageBtn.disabled = false;
        els.companionPageBtn.textContent = prevPageCompanionLabel;
      }
    }
  }

  /**
   * Extracts audio only from a video or stream card via browser offscreen track or companion MP3.
   * @param {object} entry
   * @param {string} selectedPlaylistUrl
   * @param {string} selectedAudioUrl
   * @param {boolean} useCompanion
   */
  async function triggerAudioExtraction(entry, selectedPlaylistUrl, selectedAudioUrl, useCompanion) {
    const baseStem = (entry.item.suggestedFilename || DEFAULT_FILENAMES.BASE).replace(/\.[^./\\]+$/, '');
    if (useCompanion) {
      return triggerCompanionDownload(entry, selectedPlaylistUrl || entry.item.url, {
        audioOnly: true,
        audioFormat: DEFAULT_FILENAMES.AUDIO_MP3_EXT
      });
    }
    let audioExt = DEFAULT_FILENAMES.AUDIO_M4A_EXT;
    if (state.settings.audioExportFormat === AUDIO_EXPORT_FORMATS.WAV) {
      audioExt = DEFAULT_FILENAMES.AUDIO_WAV_EXT;
    } else if (state.settings.audioExportFormat === AUDIO_EXPORT_FORMATS.OPUS) {
      audioExt = DEFAULT_FILENAMES.AUDIO_OPUS_EXT;
    }
    return triggerDownload(entry, selectedPlaylistUrl, selectedAudioUrl, {
      audioOnly: true,
      filenameOverride: `${baseStem}_audio.${audioExt}`
    });
  }

  /**
   * Whether this browser can write straight to disk (File System Access save picker).
   * @returns {boolean}
   */
  function canStreamToDisk() {
    return Boolean(win) && typeof win.showSaveFilePicker === 'function';
  }

  /**
   * Launches the dedicated direct disk stream saver tab for streams over 512 MB.
   * @param {object} entry
   * @param {string} selectedPlaylistUrl
   * @param {string} selectedAudioUrl
   */
  async function triggerOpenStreamSaver(entry, selectedPlaylistUrl, selectedAudioUrl) {
    if (!entry || !entry.item) {
      return;
    }
    if (!canStreamToDisk()) {
      const maxMb = String(Math.round(LIMITS.MAX_HLS_BUFFER_BYTES / UNIT_CONVERSIONS.BYTES_PER_MB));
      setStatusBanner(translateFn('popup_error_stream_saver_unsupported', [maxMb]), true);
      return;
    }
    try {
      const response = await send({
        type: MESSAGE_TYPES.OPEN_STREAM_SAVER,
        payload: {
          url: entry.item.url,
          playlistUrl: selectedPlaylistUrl || entry.item.url,
          audioUrl: selectedAudioUrl || '',
          isStream: Boolean(entry.item.isStream),
          referer: entry.item.referer || state.activeTabUrl || '',
          filename: entry.item.suggestedFilename
        }
      });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || 'DOWNLOAD_FAILED');
      }
    } catch (err) {
      setStatusBanner(localizeError(err && err.message, translateFn), true);
    }
  }

  /**
   * Triggers on-the-fly image or SVG raster conversion and download via the offscreen canvas worker.
   * @param {object} entry
   * @param {string} targetFormat
   */
  async function triggerImageConversion(entry, targetFormat) {
    const baseStem = (entry.item.suggestedFilename || DEFAULT_FILENAMES.BASE).replace(/\.[^./\\]+$/, '');
    return triggerDownload(entry, entry.item.url, '', {
      convertTo: targetFormat,
      filenameOverride: `${baseStem}.${targetFormat}`
    });
  }

  /**
   * Refreshes availability of the optional yt-dlp/ffmpeg Native Messaging companion.
   */
  async function refreshCompanionAvailability() {
    if (!chromeApi.runtime || typeof chromeApi.runtime.sendMessage !== 'function') {
      return;
    }
    try {
      const status = await send({ type: MESSAGE_TYPES.CHECK_COMPANION });
      state.companionAvailable = Boolean(status && status.ok && status.available);
      // A host below the minimum version rejects downloads, so the pack export must not default to it.
      packCtrl.setCompanionAvailable(Boolean(
        state.companionAvailable && status && status.ffmpegAvailable && status.outdated !== true
      ));
    } catch {
      state.companionAvailable = false;
      packCtrl.setCompanionAvailable(false);
    }
    if (els.companionPageBtn) {
      els.companionPageBtn.classList.toggle('hidden', !state.companionAvailable);
    }
    for (const entry of state.cardsByUrl.values()) {
      if (entry.companionBtn) {
        entry.companionBtn.classList.toggle('hidden', !state.companionAvailable);
      }
      refreshAudioExtractButton(entry, cardContext);
      refreshMoreButton(entry);
    }
  }

  async function triggerAnimatedExport(entry, presetId = ANIMATED_EXPORT_PRESETS.GIF) {
    if (!entry || !entry.item || !entry.item.url) {
      return;
    }
    const triggerBtn = entry.gifExportBtn;
    if (entry.activeAnimatedRequestId) {
      const cancelId = entry.activeAnimatedRequestId;
      send({
        type: entry.activeAnimatedUseCompanion
          ? MESSAGE_TYPES.CANCEL_COMPANION_DOWNLOAD
          : MESSAGE_TYPES.CANCEL_DOWNLOAD,
        requestId: cancelId,
        url: entry.item.url
      }).catch(() => {});
      return;
    }
    const requestId = `anim_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const { fitMode, useCompanion } = packCtrl.getExportOptions();
    const payload = buildAnimatedExportPayload(entry.item, {
      presetId,
      fitMode,
      useCompanion,
      referer: entry.item.referer || state.activeTabUrl || '',
      saveAs: Boolean(state.settings.promptSaveAs),
      tabId: state.activeTabId,
      requestId
    });
    entry.activeAnimatedRequestId = requestId;
    // The built payload decides the route: an MSE capture never goes through the companion,
    // so its cancel must target the background build, not a companion download.
    entry.activeAnimatedUseCompanion = Boolean(payload.useCompanion);
    const prevLabel = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.textContent = translateFn('popup_action_cancel');
    }
    setStatusBanner(translateFn('popup_status_converting_animated'));
    try {
      const response = await sendForDrawer({
        type: MESSAGE_TYPES.EXPORT_ANIMATED_MEDIA,
        payload
      });
      if (!response || !response.ok) {
        const code = response && response.error;
        setStatusBanner(localizeError(code, translateFn), !isCancelledErrorCode(code));
        return;
      }
      setStatusBanner(translateFn('popup_status_download_started'));
    } catch (err) {
      const code = err && err.message;
      setStatusBanner(localizeError(code, translateFn), !isCancelledErrorCode(code));
    } finally {
      entry.activeAnimatedRequestId = '';
      entry.activeAnimatedUseCompanion = false;
      if (triggerBtn && prevLabel) {
        triggerBtn.textContent = prevLabel;
      }
    }
  }

  /**
   * When a card's file was last saved, or 0 when it must not say so: a private list never does.
   * @param {string} url
   * @returns {number}
   */
  function getDownloadedAt(url) {
    const time = state.listPrivate ? 0 : state.downloaded.get(url) || 0;
    return time > state.downloadedClearedAt ? time : 0;
  }

  function renderDownloadedMarks() {
    for (const entry of state.cardsByUrl.values()) {
      renderBadges(entry.badgesEl, entry.item, entry, cardContext);
    }
  }

  /**
   * Reads what was already downloaded and marks the cards. The list never waits for it.
   * @returns {Promise<void>}
   */
  async function refreshDownloadedMarks() {
    if (state.listPrivate) {
      return;
    }
    state.downloadedReadCount += 1;
    const read = state.downloadedReadCount;
    const { index, clearedAt } = await readDownloaded(chromeApi);
    if (read !== state.downloadedReadCount) {
      return;
    }
    state.downloaded = index;
    state.downloadedClearedAt = Math.max(clearedAt, state.downloadedClearedAt);
    renderDownloadedMarks();
  }

  const cardContext = {
    documentRef: doc,
    getDownloadedAt,
    formatDate: (time) => new Date(time).toLocaleDateString(getLangFn()),
    translateFn,
    hlsMetaByUrl: state.hlsMetaByUrl,
    getSettings: () => state.settings,
    isCompanionAvailable: () => state.companionAvailable,
    canStreamToDisk: () => canStreamToDisk(),
    onCompanionDownload: (entry, targetUrl) => triggerCompanionDownload(entry, targetUrl),
    onExtractAudio: triggerAudioExtraction,
    onSaveLargeStream: triggerOpenStreamSaver,
    onConvertImage: triggerImageConversion,
    onExportAnimated: triggerAnimatedExport,
    onAddToPack: (entry) => packCtrl.addItem(buildStickerPackItem(entry.item, {
      referer: entry.item.referer || state.activeTabUrl || '',
      pageTitle: state.activeTabTitle || '',
      tabId: typeof state.activeTabId === 'number' ? state.activeTabId : -1
    })),
    isInPack: (url) => packCtrl.hasUrl(url),
    onOpenLightbox: (entry) => openLightbox(entry),
    isSelected: (url) => state.selectedUrls.has(url),
    onSelectionChange: (entry, checked) => {
      if (checked && isItemSelectable(entry.item)) {
        state.selectedUrls.add(entry.item.url);
      } else {
        state.selectedUrls.delete(entry.item.url);
      }
      const visibleNow = getVisibleItems();
      updateBatchControls(visibleNow.filter((item) => !item.isStream), visibleNow);
    },
    onDownload: triggerDownload,
    onDownloadSubtitle: triggerSubtitleDownload,
    onCancel: (requestId) => {
      send({
        type: MESSAGE_TYPES.CANCEL_DOWNLOAD,
        requestId
      }).catch(() => {});
    },
    onStopRecord: (requestId) => {
      send({
        type: MESSAGE_TYPES.STOP_LIVE_RECORD,
        requestId
      }).catch(() => {});
    },
    onStatus: setStatusBanner,
    isStatusShowing: (text) => Boolean(els.statusBanner) && els.statusBanner.textContent === text,
    onHydrateRequest: enqueueStreamHydration
  };

  /**
   * Inspects a single stream entry's manifest and updates card variants/status.
   * @param {object} entry
   */
  async function inspectStreamEntry(entry) {
    if (!entry.card.isConnected) {
      entry.hlsHydrated = false;
      return;
    }

    let meta = state.hlsMetaByUrl.get(entry.item.url);
    if (!meta) {
      try {
        const response = await send({
          type: MESSAGE_TYPES.INSPECT_HLS,
          url: entry.item.url,
          referer: entry.item.referer || state.activeTabUrl || ''
        });
        if (!response || !response.ok) {
          entry.hlsHydrated = false;
          markInspectionFailed(entry, (response && response.error) || 'INVALID_DASH_MANIFEST', cardContext);
          return;
        }
        meta = response;
        state.hlsMetaByUrl.set(entry.item.url, meta);
      } catch (err) {
        entry.hlsHydrated = false;
        markInspectionFailed(entry, (err && err.message) || '', cardContext);
        return;
      }
    }

    if (entry.card.isConnected) {
      applyStreamMetadata(entry, meta, cardContext);
      if (state.sortBy !== SORT_MODES.DEFAULT) {
        renderList();
      }
    }
  }

  /**
   * Drains queued stream metadata inspection requests using bounded concurrency.
   */
  async function flushHydrationQueue() {
    state.hydrationScheduled = false;
    if (state.hydrationQueue.length === 0) {
      return;
    }
    const batch = state.hydrationQueue.splice(0);
    await runWithConcurrency(batch, LIMITS.INSPECT_CONCURRENCY, inspectStreamEntry);
    if (state.hydrationQueue.length > 0 && !state.hydrationScheduled) {
      state.hydrationScheduled = true;
      queueMicrotask(flushHydrationQueue);
    }
  }

  /**
   * Builds the empty state shortcut to the header "Reload tab" action.
   * @returns {HTMLButtonElement}
   */
  function createEmptyReloadButton() {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-secondary btn-compact empty-reload-btn';
    button.textContent = translateFn('popup_action_reload_tab');
    button.title = translateFn('popup_action_reload_tab_title');
    button.addEventListener('click', () => {
      // The header button is disabled while a reload is already under way.
      if (!els.reloadTabBtn.disabled) {
        return reloadActiveTabAndCapture();
      }
      return undefined;
    });
    return button;
  }

  /**
   * Updates banners and reconciles the media card list without destroying active card state.
   */
  function renderList() {
    const activeUrls = new Set(state.items.map((item) => item.url));
    for (const url of Array.from(state.selectedUrls)) {
      if (!activeUrls.has(url)) {
        state.selectedUrls.delete(url);
      }
    }

    const visible = getVisibleItems();
    const directVisible = visible.filter((item) => !item.isStream);
    updateBatchControls(directVisible, visible);

    const hasCapturedStream = state.items.some(
      (i) => i.type === MEDIA_TYPES.STREAM || i.type === MEDIA_TYPES.VIDEO
    );
    if (state.hasBlobVideo && !hasCapturedStream) {
      els.hintBanner.textContent = translateFn('popup_hint_blob_detected');
      els.hintBanner.classList.remove('hidden');
    } else {
      els.hintBanner.classList.add('hidden');
    }

    for (const [url, entry] of state.cardsByUrl.entries()) {
      if (!activeUrls.has(url)) {
        closeCardPreview(entry);
        entry.card.remove();
        state.cardsByUrl.delete(url);
      }
    }

    const existingEmpty = els.mediaList.querySelector('.empty-state');
    if (visible.length === 0) {
      if (loadMoreBtn) {
        loadMoreBtn.remove();
        loadMoreBtn = null;
      }
      for (const entry of state.cardsByUrl.values()) {
        closeCardPreview(entry);
        entry.card.classList.add('hidden');
      }
      if (state.lastLoadError) {
        if (existingEmpty) {
          existingEmpty.remove();
        }
        return;
      }
      const hasQuickImageFilters = (state.filter === 'images' || state.filter === 'svg')
        && (
          state.minImagePx > 0 ||
          state.imageExtFilter !== '' ||
          state.imageOrientation !== IMAGE_ORIENTATION_FILTERS.ALL
        );
      const isFilteredEmpty = state.items.length > 0
        && (state.filter !== 'all' || state.searchQuery.trim() !== '' || hasQuickImageFilters);
      const empty = existingEmpty || doc.createElement('div');
      empty.className = 'empty-state';
      const emptyMsgText = translateFn(isFilteredEmpty ? 'popup_status_filter_empty' : 'popup_status_empty');
      if (isFilteredEmpty) {
        if (emptyResetBtn && emptyResetBtn.parentNode === empty) {
          // Same nodes as the previous render: update the text in place so a focused button keeps focus.
          empty.children[0].textContent = emptyMsgText;
          emptyResetBtn.textContent = translateFn('popup_action_reset_filters');
        } else {
          const emptyMsg = doc.createElement('span');
          emptyMsg.textContent = emptyMsgText;
          emptyResetBtn = doc.createElement('button');
          emptyResetBtn.type = 'button';
          emptyResetBtn.className = 'btn btn-secondary btn-compact empty-reset-btn';
          emptyResetBtn.textContent = translateFn('popup_action_reset_filters');
          emptyResetBtn.addEventListener('click', resetFilters);
          empty.replaceChildren(emptyMsg, emptyResetBtn);
        }
      } else {
        emptyResetBtn = null;
        // Reloading cannot help on a browser page, which the extension never reads.
        const canReload = isHttpUrl(state.activeTabUrl);
        if (canReload && emptyReloadBtn && emptyReloadBtn.parentNode === empty) {
          empty.children[0].textContent = emptyMsgText;
        } else {
          const emptyMsg = doc.createElement('span');
          emptyMsg.textContent = emptyMsgText;
          const emptyHint = doc.createElement('span');
          emptyHint.className = 'empty-state-hint';
          emptyHint.textContent = translateFn('popup_status_empty_hint');
          emptyReloadBtn = canReload ? createEmptyReloadButton() : null;
          empty.replaceChildren(...[emptyMsg, emptyHint, emptyReloadBtn].filter(Boolean));
        }
      }
      if (!existingEmpty) {
        els.mediaList.appendChild(empty);
      }
      return;
    }

    if (existingEmpty) {
      moveFocusOutOf(emptyReloadBtn, els.searchInput);
      emptyReloadBtn = null;
      existingEmpty.remove();
    }

    const renderedSlice = visible.length > state.renderLimit
      ? visible.slice(0, state.renderLimit)
      : visible;
    const visibleUrls = new Set(renderedSlice.map((item) => item.url));
    for (const [url, entry] of state.cardsByUrl.entries()) {
      if (!visibleUrls.has(url)) {
        closeCardPreview(entry);
        entry.card.classList.add('hidden');
      }
    }

    const orderedEntries = renderedSlice.map((item) => {
      let entry = state.cardsByUrl.get(item.url);
      if (entry) {
        updateCardEntry(entry, item, cardContext);
      } else {
        entry = createMediaCard(item, cardContext);
        state.cardsByUrl.set(item.url, entry);
      }
      const pendingBuild = state.activeBuildsByUrl.get(item.url);
      if (pendingBuild && !entry.activeRequestId) {
        applyActiveBuildState(entry, pendingBuild);
      } else if (
        state.hasActiveBuildSnapshot &&
        !pendingBuild &&
        entry.activeRequestId &&
        !state.localPendingRequestIds.has(entry.activeRequestId)
      ) {
        entry.activeRequestId = '';
        entry.downloadBtn.disabled = false;
        if (entry.cancelBtn) {
          disarmCancelConfirm(entry, cardContext);
          entry.cancelBtn.classList.add('hidden');
          setAriaDisabled(entry.cancelBtn, false);
        }
        entry.progressEl.classList.add('hidden');
        hideProgressBar(entry);
      }
      showRecentFailure(entry);
      entry.card.classList.remove('hidden');
      return entry;
    });

    // New cards go before the persistent "Load more" button so it stays last without being moved.
    const loadMoreTail = loadMoreBtn && loadMoreBtn.parentNode === els.mediaList ? loadMoreBtn : null;
    const hasConnected = orderedEntries.some((entry) => entry.card.isConnected);
    if (!hasConnected && typeof doc.createDocumentFragment === 'function') {
      const fragment = doc.createDocumentFragment();
      for (const entry of orderedEntries) {
        fragment.appendChild(entry.card);
      }
      els.mediaList.insertBefore(fragment, loadMoreTail);
    } else {
      for (let i = 0; i < orderedEntries.length; i += 1) {
        const entry = orderedEntries[i];
        if (!entry.card.isConnected) {
          let anchor = null;
          for (let j = i + 1; j < orderedEntries.length; j += 1) {
            if (orderedEntries[j].card.isConnected) {
              anchor = orderedEntries[j].card;
              break;
            }
          }
          els.mediaList.insertBefore(entry.card, anchor || loadMoreTail);
        } else if (state.sortBy !== SORT_MODES.DEFAULT) {
          const anchor = i + 1 < orderedEntries.length && orderedEntries[i + 1].card.isConnected
            ? orderedEntries[i + 1].card
            : loadMoreTail;
          if (entry.card.nextSibling !== anchor) {
            els.mediaList.insertBefore(entry.card, anchor);
          }
        }
      }
    }
    if (visible.length > renderedSlice.length) {
      const remaining = visible.length - renderedSlice.length;
      if (!loadMoreBtn) {
        loadMoreBtn = doc.createElement('button');
        loadMoreBtn.type = 'button';
        loadMoreBtn.className = 'btn btn-secondary btn-compact load-more-btn';
        loadMoreBtn.addEventListener('click', () => {
          focusCardIndexAfterRender = Math.min(
            state.renderLimit,
            Math.max(0, getVisibleItems().length - 1)
          );
          state.renderLimit += renderPageSize;
          renderList();
        });
      }
      loadMoreBtn.textContent = translateFn(
        remaining === 1 ? 'popup_action_load_more_one' : 'popup_action_load_more_other',
        [String(remaining)]
      );
      // Only move the button when it is not already last: moving a focused node drops its focus.
      if (loadMoreBtn.parentNode !== els.mediaList || loadMoreBtn.nextSibling !== null) {
        els.mediaList.appendChild(loadMoreBtn);
      }
    } else if (loadMoreBtn) {
      loadMoreBtn.remove();
      loadMoreBtn = null;
    }
    if (focusCardIndexAfterRender >= 0) {
      const target = orderedEntries[focusCardIndexAfterRender];
      focusCardIndexAfterRender = -1;
      const focusable = target && typeof target.card.querySelector === 'function'
        ? target.card.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
        : null;
      if (focusable && typeof focusable.focus === 'function') {
        focusable.focus();
      }
    }
  }

  /**
   * Loads media items for the currently active Chrome tab.
   * @param {{ showLoading?: boolean }} [options]
   */
  async function loadActiveTabMedia({ showLoading = true } = {}) {
    state.loadGeneration += 1;
    const generation = state.loadGeneration;
    hideBatchConfirm();

    els.refreshBtn.classList.add('is-spinning');
    setAriaDisabled(els.refreshBtn, true);
    if (showLoading) {
      setStatusBanner(translateFn('popup_status_loading'));
    }

    let unscannable = false;
    try {
      const [tab] = await chromeApi.tabs.query({ active: true, currentWindow: true });
      if (generation !== state.loadGeneration) {
        return;
      }
      if (!tab || typeof tab.id !== 'number') {
        throw new Error('NO_ACTIVE_TAB');
      }

      state.activeTabId = tab.id;
      state.activeTabUrl = tab.url || '';
      state.activeTabTitle = tab.title || '';

      const response = await send({
        type: MESSAGE_TYPES.GET_MEDIA_FOR_TAB,
        tabId: tab.id,
        tabUrl: state.activeTabUrl
      });
      // Before any way out: a later answer for another tab would not carry these.
      holdRecentFailures(tab.id, response && response.recentFailures);
      if (generation !== state.loadGeneration) {
        presentRecentFailures();
        return;
      }

      if (!response || !response.ok) {
        unscannable = Boolean(response && response.recentFailures);
        throw new Error((response && response.error) || 'NO_ACTIVE_TAB');
      }

      state.items = response.items || [];
      state.listPrivate = response.privateOrigin === true;
      state.hasBlobVideo = Boolean(response.hasBlobVideo);
      state.lastLoadError = false;
      state.hasActiveBuildSnapshot = false;
      state.activeBuildsByUrl.clear();
      let recoveredTabCapture = null;
      try {
        const buildsResp = await send({
          type: MESSAGE_TYPES.GET_ACTIVE_BUILDS
        });
        if (generation !== state.loadGeneration) {
          return;
        }
        if (buildsResp && buildsResp.ok && Array.isArray(buildsResp.builds)) {
          state.hasActiveBuildSnapshot = true;
          for (const build of buildsResp.builds) {
            if (build) {
              rememberRequestTab(build.requestId, build.tabId);
            }
            if (build && build.isTabCapture && build.requestId) {
              recoveredTabCapture = {
                requestId: build.requestId,
                done: build.done || 0,
                bytes: build.bytes || 0
              };
            } else if (build && build.url && build.requestId) {
              state.activeBuildsByUrl.set(build.url, build);
            }
          }
        }
      } catch {
        // Active build sync is best-effort
      }
      if (recoveredTabCapture) {
        state.activeTabCapture = recoveredTabCapture;
        updateTabCaptureUi();
        setStatusBanner(formatTabCaptureStatus(recoveredTabCapture.done, recoveredTabCapture.bytes));
      } else {
        if (state.activeTabCapture && state.hasActiveBuildSnapshot && !state.localPendingRequestIds.has(state.activeTabCapture.requestId)) {
          state.activeTabCapture = null;
          updateTabCaptureUi();
        }
        if (showLoading) {
          setStatusBanner('');
        }
      }
      state.firstLoadSettled = true;
      updateCounts();
      renderList();
      refreshDownloadedMarks();
      state.shownLoadGeneration = generation;
      presentRecentFailures();
    } catch (err) {
      if (generation !== state.loadGeneration) {
        return;
      }
      state.items = [];
      state.lastLoadError = true;
      state.firstLoadSettled = true;
      updateCounts();
      renderList();
      setStatusBanner(localizeError(err.message, translateFn), true);
      // The answer of a page that cannot be scanned still carries its failures.
      if (unscannable) {
        state.shownLoadGeneration = generation;
        presentRecentFailures({ append: true });
      }
    } finally {
      if (generation === state.loadGeneration) {
        els.refreshBtn.classList.remove('is-spinning');
        setAriaDisabled(els.refreshBtn, false);
      }
    }
  }

  /**
   * Re-checks whether the extension holds the host permission and updates the banner.
   * Never rejects: a missing API or a failing check counts as granted (banner hidden).
   * On a missing-to-granted transition it reloads the media list and reports the grant.
   * @returns {Promise<boolean>} true when host access is available
   */
  async function refreshHostAccess() {
    let granted = true;
    state.hostAccessCheckGeneration += 1;
    const generation = state.hostAccessCheckGeneration;
    try {
      const permissionsApi = chromeApi.permissions;
      if (permissionsApi && typeof permissionsApi.contains === 'function') {
        granted = Boolean(await permissionsApi.contains({ origins: [...HOST_ACCESS_ORIGINS] }));
      }
    } catch {
      granted = true;
    }

    // A newer check started while this one was pending: its result wins
    if (generation !== state.hostAccessCheckGeneration) {
      return state.hostAccessGranted;
    }

    const wasGranted = state.hostAccessGranted;
    state.hostAccessGranted = granted;
    if (els.hostAccessBanner) {
      els.hostAccessBanner.classList.toggle('hidden', granted);
    }

    if (!granted && wasGranted) {
      announceStatus(translateFn('popup_host_access_message'));
    } else if (granted && !wasGranted) {
      try {
        await loadActiveTabMedia({ showLoading: false });
        if (!state.lastLoadError) {
          setNoticeBanner(translateFn('popup_status_host_access_granted'));
        }
      } catch {
        // The reload is best-effort; the permission state is already applied
      }
    }
    return granted;
  }

  /**
   * Asks the browser for the host permission. Must stay non-async up to the request call so
   * the user gesture is still valid; the popup may be closed by the browser prompt afterwards.
   * @returns {Promise<void>|undefined}
   */
  function requestHostAccess() {
    const permissionsApi = chromeApi.permissions;
    if (!permissionsApi || typeof permissionsApi.request !== 'function') {
      return undefined;
    }
    if (els.hostAccessGrantBtn) {
      els.hostAccessGrantBtn.disabled = true;
    }
    let pending;
    try {
      pending = permissionsApi.request({ origins: [...HOST_ACCESS_ORIGINS] });
    } catch (err) {
      pending = Promise.reject(err);
    }
    return Promise.resolve(pending)
      .then(async (granted) => {
        if (granted) {
          const ok = await refreshHostAccess();
          if (ok && els.reloadTabBtn && typeof els.reloadTabBtn.focus === 'function') {
            els.reloadTabBtn.focus();
          }
        } else {
          setStatusBanner(translateFn('popup_status_host_access_denied'), true);
        }
      })
      .catch(() => {
        setStatusBanner(translateFn('popup_status_host_access_error'), true);
      })
      .finally(() => {
        if (els.hostAccessGrantBtn) {
          els.hostAccessGrantBtn.disabled = false;
          const bannerHidden = els.hostAccessBanner
            && els.hostAccessBanner.classList.contains('hidden');
          if (!bannerHidden && typeof els.hostAccessGrantBtn.focus === 'function') {
            els.hostAccessGrantBtn.focus();
          }
        }
      });
  }

  /**
   * Clears captured streams and reloads the active tab so streams are captured cleanly.
   */
  async function reloadActiveTabAndCapture() {
    if (typeof state.activeTabId !== 'number') {
      await loadActiveTabMedia();
      return;
    }

    const targetTabId = state.activeTabId;
    els.reloadTabBtn.disabled = true;
    headerGroup.sync();
    setStatusBanner(translateFn('popup_status_reloading_tab'));

    try {
      const clearResp = await send({
        type: MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB,
        tabId: targetTabId
      });
      if (!clearResp || !clearResp.ok) {
        throw new Error((clearResp && clearResp.error) || 'CLEAR_FAILED');
      }
    } catch (err) {
      els.reloadTabBtn.disabled = false;
      setStatusBanner(localizeError(err.message, translateFn), true);
      return;
    }

    let settled = false;
    let timeoutId = null;

    const cleanup = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      chromeApi.tabs.onUpdated.removeListener(onTabUpdated);
      chromeApi.tabs.onRemoved.removeListener(onTabRemoved);
      els.reloadTabBtn.disabled = false;
    };

    const onTabUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === targetTabId && changeInfo.status === 'complete') {
        cleanup();
        loadActiveTabMedia({ showLoading: false });
      }
    };

    const onTabRemoved = (removedTabId) => {
      if (removedTabId === targetTabId) {
        cleanup();
      }
    };

    timeoutId = setTimeout(() => {
      cleanup();
      loadActiveTabMedia({ showLoading: false });
    }, LIMITS.RELOAD_TIMEOUT_MS);

    chromeApi.tabs.onUpdated.addListener(onTabUpdated);
    chromeApi.tabs.onRemoved.addListener(onTabRemoved);
    try {
      await chromeApi.tabs.reload(targetTabId);
    } catch (err) {
      cleanup();
      setStatusBanner(localizeError(err.message, translateFn), true);
    }
  }

  /**
   * Queues a batch of direct and stream downloads in the background.
   * @param {Array<object>} batchItems
   */
  async function executeBatchDownloads(batchItems) {
    return runBatchDownloads({
      batchItems,
      state,
      chromeApi: { runtime: { sendMessage: send } },
      translateFn,
      setStatusBanner: setBatchBanner,
      hideBatchConfirm,
      renderList,
      isFolderFilenameTemplate,
      registerItems: registerBatchItems,
      onSummary: publishBatchSummary
    });
  }

  /**
   * Dependencies shared by the two ways the queue state reaches the popup.
   * @param {object} snapshot
   * @returns {object}
   */
  function batchSnapshotDeps(snapshot) {
    return { snapshot, state, translateFn, setStatusBanner: setBatchBanner, renderList, onSummary: publishBatchSummary };
  }

  /**
   * Prepares to follow each file of a batch. Nothing is shown until the queue reaches it.
   * @param {Array<{ url: string, filename?: string, requestId: string }>} payloads
   */
  function registerBatchItems(payloads) {
    currentBatch = {
      activeRequestId: '',
      startedCount: 0,
      failedCount: 0,
      cancelledCount: 0,
      partialCount: 0,
      failures: new Map(),
      failedIds: new Set(),
      summary: null,
      bannerText: '',
      rewriteTimer: null
    };
    for (const { url, filename, requestId } of payloads) {
      outcomes.track(requestId, {
        url,
        name: filename || DEFAULT_FILENAMES.BASE,
        hasNote: false,
        downloadId: null,
        state: null,
        error: '',
        batch: currentBatch
      });
      const entry = state.cardsByUrl.get(url);
      state.recentFailures.delete(url);
      if (entry) {
        entry.trackedRequestId = requestId;
        if (entry.showingOutcome) {
          entry.showingOutcome = false;
          entry.progressEl.classList.add('hidden');
          entry.progressEl.textContent = '';
        }
      }
    }
  }

  /**
   * Reads from the queue counters what became of the file it just finished handing to the browser:
   * a download that stays in progress announces nothing by itself.
   * @param {{ activeRequestId?: string, startedCount?: number, failedCount?: number, cancelledCount?: number,
   *   partialCount?: number, lastError?: string }} snapshot
   */
  function followBatchQueue(snapshot) {
    const batch = currentBatch;
    if (!batch || batch.summary) {
      return;
    }
    const finishedId = batch.activeRequestId;
    if (finishedId && snapshot.activeRequestId !== finishedId) {
      const record = outcomes.get(finishedId);
      if (record && record.state === null) {
        if (snapshot.startedCount > batch.startedCount) {
          record.state = DOWNLOAD_STATES.IN_PROGRESS;
          showTrackedOutcome(finishedId, record);
        } else if (snapshot.failedCount > batch.failedCount && !isCancelledErrorCode(snapshot.lastError)) {
          // Already counted by the queue, so it is not added to the late failures.
          record.state = DOWNLOAD_STATES.INTERRUPTED;
          record.error = snapshot.lastError;
          batch.failedIds.add(finishedId);
          showTrackedOutcome(finishedId, record);
        } else if (snapshot.cancelledCount > batch.cancelledCount) {
          record.state = DOWNLOAD_STATES.CANCELLED;
          showTrackedOutcome(finishedId, record);
        }
      }
    }
    batch.activeRequestId = snapshot.activeRequestId || '';
    batch.startedCount = snapshot.startedCount || 0;
    batch.failedCount = snapshot.failedCount || 0;
    batch.cancelledCount = snapshot.cancelledCount || 0;
    batch.partialCount = snapshot.partialCount || 0;
  }

  /**
   * Writes the summary of a batch, moving the files refused after they started to the failures.
   * @param {object} summary
   */
  function publishBatchSummary(summary) {
    const late = currentBatch ? Array.from(currentBatch.failures.values()) : [];
    // A summary that counts failures has shown them, whether or not their files have a card.
    if (currentBatch && (late.length > 0 || (!summary.aborted && summary.failedCount > 0))) {
      markFailuresSeen([...currentBatch.failedIds, ...currentBatch.failures.keys()]);
    }
    if (late.length === 0) {
      setStatusBanner(...describeBatchOutcome(summary, translateFn));
    } else {
      // An older background worker also counts the file Stop cancelled, which did not fail.
      const cancelled = summary.aborted && isCancelledErrorCode(summary.lastError) ? 1 : 0;
      const adjusted = {
        ...summary,
        aborted: false,
        startedCount: Math.max(0, summary.startedCount - late.length),
        // A file refused late is not also announced as incomplete beyond what is left.
        partialCount: Math.min(summary.partialCount || 0, Math.max(0, summary.startedCount - late.length)),
        failedCount: summary.failedCount - cancelled + late.length,
        lastError: late.at(-1)
      };
      if (summary.aborted) {
        const partial = translateFn('popup_status_batch_partial', [
          String(adjusted.startedCount),
          String(adjusted.failedCount),
          localizeError(adjusted.lastError, translateFn)
        ]);
        setStatusBanner(`${translateFn('popup_status_batch_stopped')} ${partial}`, true);
      } else {
        setStatusBanner(...describeBatchOutcome(adjusted, translateFn));
      }
    }
    state.summaryBanner = els.statusBanner.textContent;
    const batch = currentBatch;
    if (batch) {
      batch.summary = summary;
      batch.bannerText = els.statusBanner.textContent;
    }
    // The queue is released right after this returns: what it held back can be told then.
    queueMicrotask(() => presentRecentFailures({ append: true }));
  }

  /**
   * Rewrites the summary once for a burst of late state changes, unless something replaced it.
   * @param {object} batch
   */
  function scheduleSummaryRewrite(batch) {
    if (batch.rewriteTimer !== null) {
      return;
    }
    batch.rewriteTimer = setTimeout(() => {
      batch.rewriteTimer = null;
      if (batch === currentBatch && els.statusBanner.textContent === batch.bannerText) {
        publishBatchSummary(batch.summary);
      }
    }, BATCH_SUMMARY_COALESCE_MS);
  }

  /**
   * Fits the popup to a screen too short for its normal height, so that only the list scrolls.
   */
  function applyScreenHeightCap() {
    const available = Number(win.screen && win.screen.availHeight);
    const style = doc.documentElement && doc.documentElement.style;
    if (!(available > 0) || !style || typeof style.setProperty !== 'function') {
      return;
    }
    const fitting = Math.max(POPUP_MIN_HEIGHT_PX, available - BROWSER_CHROME_HEIGHT_PX);
    if (fitting < POPUP_MAX_HEIGHT_PX) {
      style.setProperty('--popup-max-height', `${fitting}px`);
    }
  }

  /**
   * Marks the document when it is rendered in the side panel: an extension view that is neither the
   * action popup nor a tab. The button that opens the panel would close it from there.
   * @returns {Promise<void>}
   */
  async function markSidePanel() {
    const root = doc.documentElement;
    const views = chromeApi.extension && chromeApi.extension.getViews;
    if (!root || !root.classList || typeof views !== 'function'
      || !chromeApi.tabs || typeof chromeApi.tabs.getCurrent !== 'function') {
      return;
    }
    try {
      if (chromeApi.extension.getViews({ type: 'popup' }).includes(win)) {
        return;
      }
      if (!(await chromeApi.tabs.getCurrent())) {
        root.classList.add('is-side-panel');
      }
    } catch {
      // Unknown surface: the media queries still apply
    }
  }

  /**
   * Applies the answer to a cancel request. A queue that no longer runs (its worker died) releases
   * the controls; its counters are then empty, so the last ones seen are used.
   * @param {object} response
   */
  function applyCancelAnswer(response) {
    if (!response || !response.ok || state.batchStartPending) {
      return;
    }
    const lost = !response.running && !response.total && currentBatch;
    applyBatchSnapshot(batchSnapshotDeps(lost
      ? {
        ...response,
        startedCount: currentBatch.startedCount,
        failedCount: currentBatch.failedCount,
        cancelledCount: currentBatch.cancelledCount,
        partialCount: currentBatch.partialCount
      }
      : response));
  }

  /**
   * The queue reports twice per file: an unchanged text is not rewritten, so it is not read again.
   * @param {string} text
   * @param {boolean} [isError]
   * @param {object} [options]
   */
  function setBatchBanner(text, isError, options) {
    if (!text || els.statusBanner.textContent !== text) {
      setStatusBanner(text, isError, options);
    }
  }

  /**
   * Picks up a batch still running in the background after the popup was closed.
   * @returns {Promise<void>}
   */
  async function restoreBatchState() {
    try {
      const response = await send({ type: MESSAGE_TYPES.GET_BATCH_QUEUE_STATE });
      if (response && response.ok && response.running) {
        applyBatchSnapshot(batchSnapshotDeps(response));
      }
    } catch {
      // Without an answer there is no batch to follow
    }
  }

  /**
   * Bundles selected direct media and images into a single downloadable ZIP archive.
   * @param {Array<object>} selectedItems
   */
  async function executeBatchZip(selectedItems) {
    const zipCandidates = (selectedItems || []).filter((item) => item && !item.isStream && !item.isMse);
    if (state.batchRunning || state.activeZipRequestId || zipCandidates.length === 0) {
      return null;
    }
    const requestId = `zip_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    state.activeZipRequestId = requestId;
    state.zipCancelRequested = false;
    state.localPendingRequestIds.add(requestId);
    const visibleNow = getVisibleItems();
    updateSelectionControls(visibleNow);
    const zipStartText = translateFn('popup_status_zip_preparing', ['0', String(zipCandidates.length)]);
    setStatusBanner(zipStartText);
    announceProgress(requestId, 0, zipStartText);

    const requestedConvert = state.imageConvertFormat;
    const rasterSizePx = Number(state.imageScalePx) || LIMITS.DEFAULT_SVG_RASTER_SIZE_PX;
    const zipItems = zipCandidates.map((item) => {
      const ext = (item.ext || '').toLowerCase();
      const convertTo = (
        item.type === MEDIA_TYPES.IMAGE
        && (requestedConvert === IMAGE_CONVERT_FORMATS.PNG || requestedConvert === IMAGE_CONVERT_FORMATS.JPG)
        && ext !== requestedConvert
        && !(requestedConvert === IMAGE_CONVERT_FORMATS.JPG && ext === 'jpeg')
      )
        ? requestedConvert
        : '';
      const cardEntry = state.cardsByUrl.get(item.url);
      const recolored = (cardEntry && cardEntry.recoloredSvgUrl) || '';
      return {
        url: recolored || item.url,
        filename: item.suggestedFilename || '',
        ext: item.ext || '',
        type: item.type || '',
        width: item.width || 0,
        height: item.height || 0,
        symbolId: recolored ? '' : (item.svgSymbolId || ''),
        convertTo,
        rasterSizePx: convertTo ? rasterSizePx : 0
      };
    });

    try {
      const response = await send({
        type: MESSAGE_TYPES.EXPORT_BATCH_ZIP,
        payload: {
          items: zipItems,
          filename: DEFAULT_FILENAMES.BASE,
          referer: state.activeTabUrl || '',
          tabId: typeof state.activeTabId === 'number' ? state.activeTabId : -1,
          allowFolders: isFolderFilenameTemplate(state.settings.filenameTemplate),
          renameMode: state.zipRenameMode || ZIP_RENAME_MODES.ORIGINAL,
          saveAs: Boolean(state.settings.promptSaveAs),
          requestId
        }
      });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || 'DOWNLOAD_FAILED');
      }
      setStatusBanner(translateFn('popup_status_download_started'));
      return response;
    } catch (err) {
      if (state.zipCancelRequested || (err && err.message === 'DOWNLOAD_CANCELLED')) {
        setStatusBanner(translateFn('popup_status_download_cancelled'));
      } else {
        setStatusBanner(localizeError(err && err.message, translateFn), true);
        markFailuresSeen([requestId]);
      }
      return null;
    } finally {
      state.localPendingRequestIds.delete(requestId);
      resetProgressAnnouncement(requestId);
      if (state.activeZipRequestId === requestId) {
        state.activeZipRequestId = '';
        state.zipCancelRequested = false;
      }
      updateSelectionControls(getVisibleItems());
    }
  }

  /**
   * Formats live elapsed recording duration and byte readout for tab capture.
   * @param {number} doneSec
   * @param {number} bytes
   * @returns {string}
   */
  function formatTabCaptureStatus(doneSec, bytes) {
    const durationText = formatDuration(doneSec) || '0:00';
    const sizeText = formatBytes(bytes) || translateFn('popup_size_zero_kb');
    return translateFn('popup_status_tab_capture_active', [durationText, sizeText]);
  }

  /**
   * Synchronizes the topbar tab capture toggle button state and label.
   */
  function updateTabCaptureUi() {
    const isRecording = Boolean(state.activeTabCapture);
    if (els.tabCaptureBtn) {
      els.tabCaptureBtn.classList.toggle('is-recording', isRecording);
    }
    if (els.tabCaptureBtn) {
      els.tabCaptureBtn.title = translateFn(
        isRecording ? 'popup_action_stop_capture_title' : 'popup_action_capture_tab_title'
      );
    }
    const label = translateFn(isRecording ? 'popup_action_stop_capture' : 'popup_action_capture_tab');
    if (els.tabCaptureBtn) {
      // The label is only visible while recording: the accessible name must follow it.
      els.tabCaptureBtn.setAttribute('aria-label', label);
    }
    if (els.tabCaptureLabel) {
      els.tabCaptureLabel.textContent = label;
    }
  }

  /**
   * Starts or stops an active browser tab MediaRecorder capture session.
   */
  async function toggleTabCapture() {
    if (state.activeTabCapture) {
      if (els.tabCaptureBtn) {
        els.tabCaptureBtn.disabled = true;
      }
      try {
        const stopResp = await send({
          type: MESSAGE_TYPES.STOP_TAB_CAPTURE,
          requestId: state.activeTabCapture.requestId
        });
        if (!stopResp || !stopResp.ok) {
          throw new Error((stopResp && stopResp.error) || 'TAB_CAPTURE_FAILED');
        }
      } catch (err) {
        setStatusBanner(localizeError(err && err.message, translateFn), true);
      } finally {
        if (els.tabCaptureBtn) {
          els.tabCaptureBtn.disabled = false;
        }
      }
      return null;
    }

    if (typeof state.activeTabId !== 'number') {
      setStatusBanner(localizeError('NO_ACTIVE_TAB', translateFn), true);
      return null;
    }

    const requestId = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    state.activeTabCapture = { requestId, done: 0, bytes: 0 };
    state.localPendingRequestIds.add(requestId);
    updateTabCaptureUi();
    setStatusBanner(formatTabCaptureStatus(0, 0));

    try {
      const response = await send({
        type: MESSAGE_TYPES.START_TAB_CAPTURE,
        payload: {
          tabId: state.activeTabId,
          tabUrl: state.activeTabUrl,
          title: state.activeTabTitle || '',
          saveAs: Boolean(state.settings.promptSaveAs),
          requestId
        }
      });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || 'TAB_CAPTURE_FAILED');
      }
      setStatusBanner(translateFn('popup_status_download_started'));
      return response;
    } catch (err) {
      if (err && err.message === 'DOWNLOAD_CANCELLED') {
        setStatusBanner(translateFn('popup_status_download_cancelled'));
      } else {
        setStatusBanner(localizeError(err && err.message, translateFn), true);
        markFailuresSeen([requestId]);
      }
      return null;
    } finally {
      state.localPendingRequestIds.delete(requestId);
      if (state.activeTabCapture && state.activeTabCapture.requestId === requestId) {
        state.activeTabCapture = null;
        updateTabCaptureUi();
        presentRecentFailures({ append: true });
      }
    }
  }

  /**
   * Resolves a rendered card entry by active requestId or fallback media URL.
   * @param {string | undefined} requestId
   * @param {string | undefined} url
   * @returns {object | null}
   */
  function findCardEntryForBuild(requestId, url) {
    if (requestId) {
      for (const candidate of state.cardsByUrl.values()) {
        if (candidate.activeRequestId === requestId) {
          return candidate;
        }
      }
    }
    return url ? (state.cardsByUrl.get(url) || null) : null;
  }

  /**
   * Processes incoming runtime messages for download progress or tab media updates.
   * @param {object} message
   */
  function handleRuntimeMessage(message) {
    if (!message) {
      return;
    }

    if (message.type === MESSAGE_TYPES.DOWNLOAD_PROGRESS) {
      if (message.requestId && message.requestId === state.activeZipRequestId) {
        const zipText = translateFn('popup_status_zip_preparing', [
          String(message.done || 0),
          String(message.total || 0)
        ]);
        setStatusBanner(zipText, false, { announce: false });
        announceProgress(message.requestId, progressPercent(message.done, message.total), zipText);
        return;
      }
      if (
        message.isTabCapture
        || (state.activeTabCapture && message.requestId === state.activeTabCapture.requestId)
      ) {
        state.activeTabCapture = {
          requestId: message.requestId || (state.activeTabCapture && state.activeTabCapture.requestId) || '',
          done: message.done || 0,
          bytes: Number.isFinite(message.bytes) ? message.bytes : 0
        };
        updateTabCaptureUi();
        const captureText = formatTabCaptureStatus(state.activeTabCapture.done, state.activeTabCapture.bytes);
        setStatusBanner(captureText, false, { announce: false });
        announceProgress(`capture_${state.activeTabCapture.requestId}`, Number.NaN, captureText);
        return;
      }
      const progressOpts = {
        isLiveRecord: Boolean(message.isLiveRecord),
        bytes: Number.isFinite(message.bytes) ? message.bytes : 0
      };
      // A recoloured SVG is downloaded from another address than the one its card is known by.
      const tracked = outcomes.get(message.requestId);
      const buildUrl = tracked ? tracked.url : message.url;
      if (buildUrl && message.requestId) {
        state.activeBuildsByUrl.set(buildUrl, {
          requestId: message.requestId,
          url: buildUrl,
          done: message.done || 0,
          total: message.total || 0,
          isLiveRecord: progressOpts.isLiveRecord,
          bytes: progressOpts.bytes
        });
      }
      const entry = findCardEntryForBuild(message.requestId, buildUrl);
      if (!entry) {
        return;
      }
      if (!entry.activeRequestId && message.requestId) {
        applyActiveBuildState(entry, {
          requestId: message.requestId,
          done: message.done,
          total: message.total,
          isLiveRecord: progressOpts.isLiveRecord,
          bytes: progressOpts.bytes
        });
        return;
      }
      entry.progressEl.className = 'progress-line';
      entry.progressEl.textContent = formatProgressText(message.done || 0, message.total || 0, {
        ...progressOpts,
        isHls: isHlsItem(entry.item)
      });
      entry.progressEl.classList.remove('hidden');
      setProgressBar(entry, progressOpts.isLiveRecord ? Number.NaN : progressPercent(message.done, message.total));
      announceProgress(
        message.requestId || entry.activeRequestId,
        progressPercent(message.done, message.total),
        entry.progressEl.textContent
      );
      mirrorCardToLightbox(entry, {
        key: message.requestId || entry.activeRequestId,
        percent: progressPercent(message.done, message.total)
      });
      return;
    }

    if (message.type === MESSAGE_TYPES.BATCH_QUEUE_PROGRESS) {
      // A queue this popup did not start is about to be adopted: the last batch's failures are not its own.
      if (message.running && !state.batchRunning) {
        currentBatch = null;
      }
      followBatchQueue(message);
      handleBatchProgress(batchSnapshotDeps(message));
      return;
    }

    if (message.type === MESSAGE_TYPES.DOWNLOAD_STATE_CHANGED) {
      handleDownloadStateChanged(message);
      historyCtrl.scheduleRefresh();
      // The message names no file: what is saved is read again, once for a burst of completions.
      if (message.state === DOWNLOAD_STATES.COMPLETE) {
        clearTimeout(state.downloadedTimer);
        state.downloadedTimer = setTimeout(refreshDownloadedMarks, LIMITS.MEDIA_UPDATE_DEBOUNCE_MS);
      }
      return;
    }

    if (message.type === MESSAGE_TYPES.STICKER_PACK_UPDATED) {
      packCtrl.renderPackItems(message.items || []);
      return;
    }

    if (message.type === MESSAGE_TYPES.DOWNLOAD_FINISHED) {
      if (els.historyDrawer && !els.historyDrawer.classList.contains('hidden')) {
        historyCtrl.refreshHistory();
      }
      if (message.url) {
        state.activeBuildsByUrl.delete(message.url);
      }
      if (message.requestId && state.localPendingRequestIds.has(message.requestId)) {
        return;
      }
      // A second attempt of a refused file also reports here: its outcome is already followed.
      const tracked = outcomes.get(message.requestId);
      if (tracked) {
        state.activeBuildsByUrl.delete(tracked.url);
      }
      const fromBatch = isBatchRequestId(message.requestId);
      if (fromBatch && message.ok && tracked && hasIncompleteNote(message)) {
        tracked.hasNote = true;
        tracked.note = describeDownloadNote(message);
      }
      if (message.ok && tracked && !tracked.batch) {
        // Progress of the second attempt attached a build to the card again, and nothing else ends it.
        const followed = state.cardsByUrl.get(tracked.url);
        if (followed && followed.activeRequestId === message.requestId) {
          endCardBuild(followed);
          resetProgressAnnouncement(message.requestId);
          renderDownloadOutcome(followed, tracked);
        }
        return;
      }
      if (state.activeTabCapture && message.requestId === state.activeTabCapture.requestId) {
        state.activeTabCapture = null;
        updateTabCaptureUi();
        if (message.ok) {
          setStatusBanner(translateFn('popup_status_download_started'));
        } else if (message.error === 'DOWNLOAD_CANCELLED') {
          setStatusBanner(translateFn('popup_status_download_cancelled'));
        } else {
          setStatusBanner(localizeError(message.error, translateFn), true);
          markFailuresSeen([message.requestId]);
        }
        presentRecentFailures({ append: true });
        return;
      }
      const finishedUrl = tracked ? tracked.url : message.url;
      if (message.ok && finishedUrl && !isArchiveRequestId(message.requestId)) {
        forgetRecentFailure(finishedUrl);
      }
      const entry = findCardEntryForBuild(message.requestId, finishedUrl);
      const archive = isArchiveRequestId(message.requestId);
      const failed = !message.ok && message.error !== 'DOWNLOAD_CANCELLED';
      const item = entry ? entry.item : state.items.find((candidate) => candidate.url === finishedUrl);
      // Every popup hears this: only one that knows the file, or its archive, has something to say.
      const own = archive ? Boolean(entry) : Boolean(entry || item || tracked);
      if (failed && !own) {
        scheduleMediaRefresh();
      }
      // A running batch speaks for its files: a failure without a card waits for its summary.
      if (failed && own && (isCardShown(entry) || !(fromBatch && state.batchRunning))) {
        reportFailure({
          requestId: message.requestId,
          // The card of an archive only carried its progress: the banner tells the failure.
          entry: archive ? null : entry,
          name: archive ? '' : ((tracked && tracked.name) || (item && item.suggestedFilename) || ''),
          error: message.error
        });
      }
      if (!entry) {
        return;
      }
      if (entry.activeRequestId === message.requestId) {
        entry.activeRequestId = '';
      }
      resetProgressAnnouncement(message.requestId);
      hideProgressBar(entry);
      entry.downloadBtn.disabled = false;
      moveFocusOutOf(entry.stopRecordBtn, entry.downloadBtn);
      moveFocusOutOf(entry.cancelBtn, entry.downloadBtn);
      if (entry.stopRecordBtn) {
        entry.stopRecordBtn.classList.add('hidden');
        setAriaDisabled(entry.stopRecordBtn, false);
      }
      if (entry.cancelBtn) {
        disarmCancelConfirm(entry, cardContext);
        entry.cancelBtn.classList.add('hidden');
        setAriaDisabled(entry.cancelBtn, false);
      }
      if (message.ok && tracked && tracked.state) {
        renderDownloadOutcome(entry, tracked);
      } else if (message.ok) {
        entry.progressEl.classList.add('hidden');
        entry.showingOutcome = false;
        if (!fromBatch) {
          showDownloadSuccessStatus(message);
        }
        updateStreamLimitWarning(entry, cardContext);
        if (tracked && tracked.note) {
          entry.showingCapWarning = false;
          entry.showingOutcome = true;
          entry.outcomeOver = true;
          entry.progressEl.className = 'progress-line is-warning';
          entry.progressEl.textContent = tracked.note;
          entry.progressEl.classList.remove('hidden');
        }
      } else if (message.error === 'DOWNLOAD_CANCELLED') {
        entry.showingCapWarning = false;
        entry.showingOutcome = true;
        entry.outcomeOver = true;
        entry.progressEl.className = 'progress-line';
        entry.progressEl.textContent = localizeError(message.error, translateFn);
        entry.progressEl.classList.remove('hidden');
        if (!fromBatch) {
          setStatusBanner(translateFn('popup_status_download_cancelled'));
        }
      } else if (archive) {
        // The card only carried the progress of the archive; its failure is not the file's.
        entry.progressEl.classList.add('hidden');
      } else {
        entry.showingCapWarning = false;
        entry.showingOutcome = true;
        entry.outcomeOver = false;
        entry.progressEl.className = 'error-line';
        entry.progressEl.textContent = localizeError(message.error, translateFn);
        entry.progressEl.classList.remove('hidden');
        announceStatus(entry.progressEl.textContent);
      }
      mirrorCardToLightbox(entry);
      return;
    }

    if (message.type === MESSAGE_TYPES.COMPANION_PROGRESS) {
      const pct = Number.isFinite(message.percent) ? Math.max(0, Math.min(100, Math.round(message.percent))) : 0;
      const companionText = translateFn('popup_status_companion_progress', [String(pct)]);
      setStatusBanner(companionText, false, { announce: false });
      announceProgress('companion', pct, companionText);
      return;
    }

    if (message.type === MESSAGE_TYPES.MEDIA_UPDATED && message.tabId === state.activeTabId) {
      scheduleMediaRefresh();
    }
  }

  /**
   * Reads the tab again shortly, once for a burst of reasons. Cards already there are kept, and the
   * failures the background still holds come with the list.
   */
  function scheduleMediaRefresh() {
    clearTimeout(state.refreshDebounceTimer);
    state.refreshDebounceTimer = setTimeout(() => {
      loadActiveTabMedia({ showLoading: false });
    }, LIMITS.MEDIA_UPDATE_DEBOUNCE_MS);
  }

  /**
   * Closes one of the drawers, keeping focus, the toggle state and its armed confirmation in step.
   * @param {HTMLElement | null} drawer
   * @param {HTMLElement | null} toggle
   * @param {{ resetClearConfirm?: Function }} controller
   * @returns {boolean} false when the drawer was not open
   */
  function closeDrawer(drawer, toggle, controller) {
    if (!drawer || drawer.classList.contains('hidden')) {
      return false;
    }
    moveFocusOutOf(drawer, toggle);
    drawer.classList.add('hidden');
    if (toggle) {
      toggle.setAttribute('aria-expanded', 'false');
      toggle.classList.remove('is-active');
    }
    if (typeof controller.resetClearConfirm === 'function') {
      controller.resetClearConfirm();
    }
    return true;
  }

  const closePackDrawer = () => closeDrawer(els.packDrawer, els.packToggleBtn, packCtrl);
  const closeHistoryDrawer = () => closeDrawer(els.historyDrawer, els.historyToggleBtn, historyCtrl);

  /**
   * Handles global keyboard navigation: Escape closes previews, dismisses batch confirmations,
   * or clears/blurs the search input; Slash focuses the search bar.
   * @param {KeyboardEvent} event
   */
  function handleGlobalKeyDown(event) {
    if (!event) {
      return;
    }
    if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      els.imageLightbox &&
      !els.imageLightbox.classList.contains('hidden') &&
      state.lightboxEntry
    ) {
      const imageEntries = getVisibleItems()
        .filter((item) => item.type === MEDIA_TYPES.IMAGE)
        .map((item) => state.cardsByUrl.get(item.url))
        .filter(Boolean);
      const currentIdx = imageEntries.indexOf(state.lightboxEntry);
      if (imageEntries.length > 1 && currentIdx >= 0) {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const nextEntry = imageEntries[(currentIdx + delta + imageEntries.length) % imageEntries.length];
        openLightbox(nextEntry);
      }
      return;
    }

    if (event.key === 'Escape') {
      if (els.imageLightbox && !els.imageLightbox.classList.contains('hidden')) {
        closeLightbox();
        return;
      }
      if (closePackDrawer() || closeHistoryDrawer()) {
        return;
      }
      if (state.pendingClearConfirm) {
        disarmClearConfirm({ clearBanner: true });
        return;
      }
      let disarmedCancel = false;
      for (const entry of state.cardsByUrl.values()) {
        if (entry.cancelArmed) {
          disarmCancelConfirm(entry, cardContext, { clearBanner: true });
          disarmedCancel = true;
        }
      }
      if (disarmedCancel) {
        return;
      }
      let hadActivePreview = false;
      for (const entry of state.cardsByUrl.values()) {
        if (entry.previewBox && !entry.previewBox.classList.contains('hidden')) {
          closeCardPreview(entry);
          hadActivePreview = true;
        }
      }
      if (hadActivePreview) {
        return;
      }
      if (state.pendingBatchItems) {
        cancelBatchConfirm();
        return;
      }
      if (els.searchInput && doc.activeElement === els.searchInput) {
        if (els.searchInput.value) {
          // Escape clears only the search text; category and quick filters stay as they are.
          els.searchInput.value = '';
          state.searchQuery = '';
          state.renderLimit = renderPageSize;
          clearTimeout(state.searchDebounceTimer);
          state.searchDebounceTimer = null;
          hideBatchConfirm();
          renderList();
        } else if (typeof els.searchInput.blur === 'function') {
          els.searchInput.blur();
        }
      }
      return;
    }

    if (event.key === '/') {
      const activeTag = doc.activeElement && doc.activeElement.tagName;
      const isInput = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT';
      if (!isInput && els.searchInput) {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        if (typeof els.searchInput.focus === 'function') {
          els.searchInput.focus();
        }
        if (typeof els.searchInput.select === 'function') {
          els.searchInput.select();
        }
      }
    }
  }

  /**
   * Initializes DOM listeners, Chrome message hooks, translations, and initial tab load.
   * @returns {Promise<void>}
   */
  async function init() {
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', () => {
        presentRecentFailures();
        // What failed while the page was hidden was never acknowledged.
        if (doc.visibilityState !== 'hidden') {
          scheduleMediaRefresh();
        }
      });
    }
    doc.documentElement.lang = getLangFn();
    applyI18nFn(doc);

    if (chromeApi.runtime && chromeApi.runtime.onMessage) {
      chromeApi.runtime.onMessage.addListener(handleRuntimeMessage);
    }

    for (const btn of els.filterBtns) {
      btn.addEventListener('click', () => {
        state.filter = btn.dataset.filter || 'all';
        hideBatchConfirm();
        applyActiveFilterUi();
        applyImageFiltersUi();
        persistPopupUiState();
        renderList();
      });
    }

    if (els.minImagePxSelect) {
      els.minImagePxSelect.addEventListener('change', () => {
        const parsed = Number(els.minImagePxSelect.value);
        state.minImagePx = VALID_MIN_IMAGE_PX.has(parsed) ? parsed : 0;
        hideBatchConfirm();
        persistPopupUiState();
        renderList();
      });
    }

    if (els.imageExtFilterSelect) {
      els.imageExtFilterSelect.addEventListener('change', () => {
        const val = (els.imageExtFilterSelect.value || '').toLowerCase();
        state.imageExtFilter = VALID_IMAGE_EXTS.has(val) ? val : '';
        hideBatchConfirm();
        persistPopupUiState();
        renderList();
      });
    }

    if (els.imageOrientationFilterSelect) {
      els.imageOrientationFilterSelect.addEventListener('change', () => {
        const val = (els.imageOrientationFilterSelect.value || '').toLowerCase();
        state.imageOrientation = VALID_IMAGE_ORIENTATIONS.has(val)
          ? val
          : IMAGE_ORIENTATION_FILTERS.ALL;
        hideBatchConfirm();
        persistPopupUiState();
        renderList();
      });
    }

    if (els.imageScaleSelect) {
      els.imageScaleSelect.addEventListener('change', () => {
        const parsed = Number(els.imageScaleSelect.value);
        state.imageScalePx = VALID_SVG_SCALES.has(parsed)
          ? parsed
          : LIMITS.DEFAULT_SVG_RASTER_SIZE_PX;
        persistPopupUiState();
      });
    }

    lightbox.bindLightboxEvents((entry) => triggerDownload(entry, entry.recoloredSvgUrl || entry.item.url, ''));

    if (els.searchInput) {
      els.searchInput.addEventListener('input', () => {
        state.searchQuery = els.searchInput.value || '';
        state.renderLimit = renderPageSize;
        hideBatchConfirm();
        if (searchDebounceMs > 0) {
          clearTimeout(state.searchDebounceTimer);
          state.searchDebounceTimer = setTimeout(() => {
            state.searchDebounceTimer = null;
            renderList();
          }, searchDebounceMs);
        } else {
          renderList();
        }
      });
    }

    if (els.sortSelect) {
      els.sortSelect.addEventListener('change', () => {
        state.sortBy = els.sortSelect.value || SORT_MODES.DEFAULT;
        hideBatchConfirm();
        persistPopupUiState();
        renderList();
      });
    }

    if (els.viewModeBtn) {
      els.viewModeBtn.addEventListener('click', () => {
        state.viewMode = state.viewMode === POPUP_VIEW_MODES.GRID
          ? POPUP_VIEW_MODES.LIST
          : POPUP_VIEW_MODES.GRID;
        applyViewModeUi();
        persistPopupUiState();
      });
    }

    if (els.imageConvertSelect) {
      els.imageConvertSelect.addEventListener('change', () => {
        const val = els.imageConvertSelect.value;
        state.imageConvertFormat = (
          val === IMAGE_CONVERT_FORMATS.PNG || val === IMAGE_CONVERT_FORMATS.JPG
        )
          ? val
          : IMAGE_CONVERT_FORMATS.ORIGINAL;
      });
    }

    if (els.zipRenameSelect) {
      els.zipRenameSelect.addEventListener('change', () => {
        const val = els.zipRenameSelect.value;
        state.zipRenameMode = VALID_ZIP_RENAME_MODES.has(val) ? val : ZIP_RENAME_MODES.ORIGINAL;
        persistPopupUiState();
      });
    }

    els.refreshBtn.addEventListener('click', () => {
      if (isAriaDisabled(els.refreshBtn)) {
        return;
      }
      loadActiveTabMedia({ showLoading: true });
    });
    els.reloadTabBtn.addEventListener('click', reloadActiveTabAndCapture);
    if (els.tabCaptureBtn) {
      els.tabCaptureBtn.addEventListener('click', toggleTabCapture);
    }

    els.clearBtn.addEventListener('click', async () => {
      if (typeof state.activeTabId !== 'number') {
        return;
      }
      if (!state.pendingClearConfirm) {
        state.pendingClearConfirm = true;
        els.clearBtn.classList.add('is-active');
        setStatusBanner(translateFn('popup_status_confirm_clear'));
        // An armed confirmation must not wait forever for a second click.
        clearTimeout(clearConfirmTimer);
        clearConfirmTimer = setTimeout(() => {
          clearConfirmTimer = null;
          // Only wipe the banner when it still shows the confirm prompt.
          const promptStillShown = els.statusBanner.textContent === translateFn('popup_status_confirm_clear');
          disarmClearConfirm({ clearBanner: promptStillShown });
        }, LIMITS.CLEAR_CONFIRM_TIMEOUT_MS);
        return;
      }
      disarmClearConfirm();
      try {
        const response = await send({
          type: MESSAGE_TYPES.CLEAR_MEDIA_FOR_TAB,
          tabId: state.activeTabId
        });
        if (!response || !response.ok) {
          throw new Error((response && response.error) || 'CLEAR_FAILED');
        }
        await loadActiveTabMedia();
        setNoticeBanner(translateFn('popup_status_cleared'));
      } catch (err) {
        setStatusBanner(localizeError(err.message, translateFn), true);
      }
    });

    if (els.selectAllBtn) {
      els.selectAllBtn.addEventListener('click', () => {
        const selectableVisible = getVisibleItems().filter(isItemSelectable);
        if (selectableVisible.length === 0) {
          return;
        }
        const allSelected = selectableVisible.every((item) => state.selectedUrls.has(item.url));
        for (const item of selectableVisible) {
          if (allSelected) {
            state.selectedUrls.delete(item.url);
          } else {
            state.selectedUrls.add(item.url);
          }
          const cardEntry = state.cardsByUrl.get(item.url);
          if (cardEntry && cardEntry.selectCheckbox) {
            cardEntry.selectCheckbox.checked = !allSelected;
          }
        }
        const visibleNow = getVisibleItems();
        updateBatchControls(visibleNow.filter((item) => !item.isStream), visibleNow);
      });
    }

    if (els.clearSelectionBtn) {
      els.clearSelectionBtn.addEventListener('click', () => {
        state.selectedUrls.clear();
        for (const entry of state.cardsByUrl.values()) {
          if (entry.selectCheckbox) {
            entry.selectCheckbox.checked = false;
          }
        }
        const visibleNow = getVisibleItems();
        updateBatchControls(visibleNow.filter((item) => !item.isStream), visibleNow);
      });
    }

    if (els.downloadSelectedBtn) {
      els.downloadSelectedBtn.addEventListener('click', () => {
        const selectedItems = sortMediaItems(
          state.items.filter((item) => isItemSelectable(item) && state.selectedUrls.has(item.url)),
          state.sortBy,
          state.hlsMetaByUrl
        );
        if (selectedItems.length === 0) {
          return;
        }
        if (selectedItems.length >= LIMITS.BATCH_CONFIRM_THRESHOLD) {
          openBatchConfirm(selectedItems, els.downloadSelectedBtn);
          return;
        }
        return executeBatchDownloads(selectedItems);
      });
    }

    if (els.downloadZipBtn) {
      els.downloadZipBtn.addEventListener('click', () => {
        const selectedItems = sortMediaItems(
          state.items.filter((item) => isItemSelectable(item) && state.selectedUrls.has(item.url)),
          state.sortBy,
          state.hlsMetaByUrl
        );
        if (selectedItems.length === 0) {
          return;
        }
        return executeBatchZip(selectedItems);
      });
    }

    els.downloadAllBtn.addEventListener('click', () => {
      const directItems = getVisibleItems().filter((item) => !item.isStream);
      if (directItems.length === 0) {
        return;
      }
      if (directItems.length >= LIMITS.BATCH_CONFIRM_THRESHOLD) {
        openBatchConfirm(directItems, els.downloadAllBtn);
        return;
      }
      return executeBatchDownloads(directItems);
    });

    els.batchConfirmBtn.addEventListener('click', () => {
      const items = state.pendingBatchItems || [];
      batchConfirmOpener = null;
      focusStopOnBatchStart = true;
      return executeBatchDownloads(items).finally(() => {
        focusStopOnBatchStart = false;
      });
    });

    els.batchCancelBtn.addEventListener('click', cancelBatchConfirm);

    if (els.cancelZipBtn) {
      els.cancelZipBtn.addEventListener('click', cancelActiveZip);
    }

    els.stopBatchBtn.addEventListener('click', () => {
      if (isAriaDisabled(els.stopBatchBtn)) {
        return;
      }
      state.batchAbortRequested = true;
      // aria-disabled (not disabled): the focused Stop button keeps keyboard focus until the batch ends.
      setAriaDisabled(els.stopBatchBtn, true);
      send({ type: MESSAGE_TYPES.CANCEL_BATCH_QUEUE })
        .then(applyCancelAnswer)
        .catch(() => {});
    });

    // Tab capture needs both the tabCapture API and the offscreen document API (absent on Firefox).
    if (els.tabCaptureBtn && !isTabCaptureSupported(chromeApi)) {
      els.tabCaptureBtn.classList.add('hidden');
    }

    if (els.sidePanelBtn) {
      if (chromeApi.sidePanel && typeof chromeApi.sidePanel.open === 'function') {
        els.sidePanelBtn.addEventListener('click', async () => {
          try {
            let windowId;
            if (chromeApi.windows && typeof chromeApi.windows.getCurrent === 'function') {
              const currentWin = await chromeApi.windows.getCurrent();
              windowId = currentWin && currentWin.id;
            } else if (chromeApi.tabs && typeof chromeApi.tabs.query === 'function') {
              const [activeTab] = await chromeApi.tabs.query({ active: true, currentWindow: true });
              windowId = activeTab && activeTab.windowId;
            }
            if (typeof windowId === 'number') {
              await chromeApi.sidePanel.open({ windowId });
              if (typeof win.close === 'function') {
                win.close();
              }
            }
          } catch {
            // Ignore when browser denies opening side panel programmatically
          }
        });
      } else {
        els.sidePanelBtn.classList.add('hidden');
      }
    }

    await markSidePanel();
    headerGroup.sync();

    if (els.optionsBtn) {
      els.optionsBtn.addEventListener('click', () => {
        chromeApi.runtime.openOptionsPage();
      });
    }

    if (els.hostAccessGrantBtn) {
      els.hostAccessGrantBtn.addEventListener('click', requestHostAccess);
    }
    const permissionsApi = chromeApi.permissions;
    for (const eventName of ['onAdded', 'onRemoved']) {
      const permissionsEvent = permissionsApi && permissionsApi[eventName];
      if (permissionsEvent && typeof permissionsEvent.addListener === 'function') {
        permissionsEvent.addListener(() => {
          refreshHostAccess();
        });
      }
    }
    historyCtrl.bindHistoryEvents();
    // Only one drawer at a time: two of them would leave no room for the media list.
    if (els.historyToggleBtn && els.historyDrawer) {
      // Registered after the history controller, so the drawer already shows its new state here.
      els.historyToggleBtn.addEventListener('click', () => {
        if (!els.historyDrawer.classList.contains('hidden')) {
          closePackDrawer();
        }
      });
    }
    if (els.packToggleBtn) {
      els.packToggleBtn.addEventListener('click', () => {
        const opening = Boolean(els.packDrawer && els.packDrawer.classList.contains('hidden'));
        if (opening) {
          closeHistoryDrawer();
        }
        return packCtrl.toggleDrawer();
      });
    }
    if (els.packClearBtn) {
      els.packClearBtn.addEventListener('click', () => packCtrl.clearPack());
    }
    if (els.packExportBtn) {
      els.packExportBtn.addEventListener('click', () => packCtrl.exportPack());
    }
    if (els.packPresetSelect) {
      els.packPresetSelect.addEventListener('change', () => packCtrl.syncPresetOptionsVisibility());
    }
    packCtrl.refreshPack();

    if (els.companionPageBtn) {
      els.companionPageBtn.addEventListener('click', () => triggerCompanionDownload(null, state.activeTabUrl));
    }

    if (chromeApi.storage && chromeApi.storage.onChanged) {
      chromeApi.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'sync' || !changes[STORAGE_KEYS.USER_SETTINGS]) {
          return;
        }
        state.settings = normalizeSettingsFn(changes[STORAGE_KEYS.USER_SETTINGS].newValue);
        for (const entry of state.cardsByUrl.values()) {
          renderBadges(entry.badgesEl, entry.item, entry, cardContext);
          updateStreamLimitWarning(entry, cardContext);
        }
      });
    }

    win.addEventListener('pagehide', () => {
      revokeAllPreviewBlobs();
      disarmClearConfirm();
    });
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', handleGlobalKeyDown);
    }

    applyScreenHeightCap();
    try {
      state.settings = await loadSettingsFn();
    } catch {
      // Keep default settings if sync storage read fails
    }
    populateImageFilterOptions();
    await restorePopupUiState();
    applyViewModeUi();
    applyImageFiltersUi();
    refreshCompanionAvailability();
    // Fire and forget: refreshHostAccess never rejects and must not delay the media load.
    refreshHostAccess();
    await loadActiveTabMedia();
    await restoreBatchState();
    state.batchStateKnown = true;
    presentRecentFailures({ append: true });
  }

  return {
    state,
    els,
    init,
    loadActiveTabMedia,
    refreshHostAccess,
    requestHostAccess,
    renderList,
    triggerDownload,
    executeBatchDownloads,
    executeBatchZip,
    toggleTabCapture,
    triggerSubtitleDownload,
    openLightbox,
    closeLightbox,
    applyLightboxBg,
    flushHydrationQueue,
    handleRuntimeMessage,
    handleGlobalKeyDown,
    revokeAllPreviewBlobs
  };
}

if (typeof document !== 'undefined' && document.getElementById('mediaList')) {
  createPopupController({ searchDebounceMs: 120 }).init();
}
