# Changelog

All notable engineering changes to Media Harvest are documented in this file.

## [Unreleased]

### Added
- **Live DASH streams that use SegmentTemplate `@duration`:** they can now be inspected and recorded. The service worker passes the current time to the DASH parser when it inspects a manifest, so these streams list their qualities, and a live recording anchors the window on the recording start and re-parses with the current time on every poll, so each newly published segment is recorded once and in order.

### Fixed
- **Overlapping or backward timestamps after an HLS discontinuity:** recordings and downloads of HLS streams whose MPEG-TS segments contain an `EXT-X-DISCONTINUITY` (an ad break, for example) no longer restart their timestamps at zero after the break. Video, audio muxed in the same TS, a separate TS audio rendition and a separate packed AAC audio rendition now keep one increasing timeline across the break, in the streamed save, the live recording and the whole-file download; streams without a discontinuity produce the same bytes as before.
- **Live recording lost when a later poll fails:** a live recording is no longer thrown away when a poll fails after segments were recorded. A transient failure (an expired segment or other HTTP error, a timeout, a network error, a playlist or MPD that cannot be re-read) abandons that poll without marking its segments as seen, waits the normal poll delay and tries again; after `LIVE_RECORD_MAX_FAILED_POLLS` (3) consecutive failed polls the recording is saved, and a successful poll resets the count. A stream that turns encrypted mid-recording, a DASH manifest that is no longer dynamic, or an unexpected error is saved at once. A disk write failure still fails the recording, as does any failure before the first segment is recorded; Cancel is unchanged.
- **Packed AAC audio rendition of an HLS stream:** a streamed save of an HLS stream whose audio is a separate packed AAC (ADTS) rendition failed, and a live recording of such a stream silently dropped the audio. The TS transmuxer is now created on its first segment and never flushed before it received one, so an audio track that takes the in-house ADTS path no longer breaks the finish step. A transmux with no segments now reports the empty-output error instead of a TypeError.
- **Audio lost after the first cluster in dual-track WebM:** a DASH WebM audio segment can hold several Clusters, but live recordings and streamed saves rewrote only the first one, so the audio after it was missing from the saved file. `rewriteAudioClusterForMux` now remaps and rescales every Cluster of the segment and keeps their order, including segments that carry their own EBML header and Segment and Clusters of unknown size; input without any Cluster now contributes nothing instead of raw bytes. The whole-array merge path already handled each cluster separately and is unchanged.

### Tests
- Chromium E2E flow `live-ts-aac`: a live recording of a master playlist with an H.264 MPEG-TS video playlist and a separate packed AAC (ADTS) audio rendition (EXT-X-MEDIA) is stopped, and the saved file is checked as a two-track fragmented MP4 (ftyp, moov, moof/mdat pairs, `vide` and `soun` handlers, video sample count equal to the frames of the served segments, the exact audio sample count, strictly increasing `tfdt` per track, OPFS spool cleaned up). It runs the real mux.js transmux in the offscreen document.

## [1.9.3] - 2026-12-07

### Fixed
- **MSE captures of reloaded, navigated or removed iframes:** they no longer stay in the list. When the media list is read (`collectMediaForTab`), the service worker probes each frame that holds MSE items with `MSE_LIST_STREAMS` (`tabs.sendMessage` with `frameId`, in parallel, `FRAME_PROBE_TIMEOUT_MS` each, concurrent calls per tab coalesced); the bridge answers with the ids it can still export. Items recorded before the probe started are dropped when their frame no longer has a bridge (the message is rejected) or no longer lists them; a frame that times out or gives no usable answer keeps its items. Storage and badge change only when something was removed. An MSE export failure (other than a cancel) runs the same check and sends `MEDIA_UPDATED`, with one follow-up run when it joins a check already in flight. If the check fails (for example a storage write error), the listing falls back to the stored items. No new permission.

### Tests
- 694 tests (was 675): probe per frame, rejection, unknown answers and timeout, items recorded during a probe, capture disabled, coalescing and the follow-up run, export-failure prune, same id in two frames, storage fallback; bridge answers. Chromium E2E flow `mse-iframe-prune`: an MSE capture in a same-origin iframe leaves the list after the iframe reloads, then after it is removed (the flow fails without the service worker change).

## [1.9.2] - 2026-12-07

### Fixed
- **MSE capture after a failed append:** `mse_hook.js` keeps the bytes of an `appendBuffer` call only once the native method accepted them, so a `QuotaExceededError` followed by the player's retry no longer stores the fragment twice.
- **MSE eviction:** a chunk refused because its own capture reached the per-stream cap no longer evicts other captures. Empty captures (a `MediaSource` with no stored append yet) are no longer created and no longer count toward the 16-stream limit.
- **Evicted MSE captures:** a capture evicted by the stream or byte limits, or released when capture is disabled, is removed from the popup list: the hook posts `STREAM_REMOVED`, the bridge forwards only ids its frame announced as one `MSE_STREAMS_REMOVED` message (at most `MAX_REMOVAL_IDS`), and the service worker removes the matching items of that tab and frame, updates the badge and sends `MEDIA_UPDATED`. MSE items are de-duplicated by frame and `mseId`, and pack items match the capture of their own frame.
- **Re-attach after eviction:** each `MediaSource` keeps its init segments (`MAX_INIT_SEGMENT_BYTES` per track); a stream evicted while still playing is re-attached under a new id seeded with them, at most `MAX_REATTACH_PER_SOURCE` times, only from an init or a fragment start, and without evicting a capture whose `MediaSource` is still open. Turning capture back on resumes existing players at their next init segment.
- **Codec switches:** `SourceBuffer.changeType()` is wrapped; a new type resets that track and waits for its next init segment, so a capture no longer mixes codecs under a stale MIME type.
- **CMAF segments:** segments starting with `styp`, `sidx`, `ssix`, `emsg` or `prft` (not only `moof`) are recognized as fragments, so the init run closes and the quality-switch reset works for such streams.
- **MSE export integrity:** the bridge checks the bytes received per track against the totals reported by the hook and fails with `MSE_EXPORT_FAILED` instead of saving a truncated capture.

### Changed
- **MSE export memory:** exports are pulled with credits (`EXPORT_CREDIT_SLICES` slices in flight, `EXPORT_ACK` after each slice, `EXPORT_CANCEL` on failure or timeout, at most `MAX_ACTIVE_EXPORTS` at once), so the page no longer queues a full extra copy of the capture.
- **Hook memory:** blob URL tracking is bounded (`MAX_TRACKED_BLOB_URLS`) and init segments of a closed `MediaSource` are dropped.
- **Constants:** the hook and bridge literals are named in their local frozen configs; `tests/mse_constants_sync.test.js` checks them against `src/config/constants.js`.

### Tests
- 675 tests (was 621): appends refused by the native method, cap ordering, lazy entries, re-attach and its limits, `changeType`, CMAF segment starts, removal forwarding and scoping, export credits, cancel and totals, memory bounds. The MSE capture tests run with a shortened notify throttle (opt-out for throttle tests), 15 s instead of 57 s.

## [1.9.1] - 2026-12-07

### Tests
- **Real popup clicks for an MSE capture (Chromium):** a new Chromium E2E flow, `mse-popup-ui` (`scripts/e2e/popup_ui_flows.mjs`), opens the real action popup with `chrome.action.openPopup()` on the fixture tab, attaches to it over CDP and clicks with `Input.dispatchMouseEvent`: the GIF button of the MSE card, then **+ Pack**, the pack drawer and its export button (only the preset and the pack name are set by script). Each click first checks that the button is the element under the pointer. It requires the GIF and the `.zip` downloads to complete (an interrupted download fails at once), the buttons back to idle, no error banner, an animated GIF, and a pack with one GIF, correct CRCs and the pack name entered in the drawer. The popup is closed in every case, even when it appeared but could not be attached. The MSE feed, download read and pack ZIP checks are shared with the existing MSE flows (`feedAndListMse`, `readDownloadById`, `checkMsePackZip`), without changing their assertions.
- **Chromium runner stops promptly after a failure:** the CDP client refuses new requests once its connection is closed and rejects pending ones when the socket closes, the run exits explicitly once its resources are released, and no MSE flow starts after the total timeout fired. Before, a CDP timeout could leave the run waiting on dead requests for minutes after it had failed.
- **Firefox MSE pack export:** a new headless Firefox E2E case, `Sticker & GIF Pack with an MSE capture (GIF)`, stores a PNG then the listed WebM MSE item (built with the popup `buildStickerPackItem`) in the pack and exports it with `EXPORT_STICKER_PACK` and no `items`, so the stored-pack branch runs; it requires two GIF entries, `pack_info.json` with `stickerCount` `2`, correct CRCs and an animated MSE sticker with at least `3` distinct frames. A cleanup failure no longer hides the original assertion failure. The run now has 22 cases (84 s measured locally on Windows with Firefox `161.0.1`).
- **Firefox MSE GIF payloads:** the two Firefox MSE to GIF cases build their payload with the popup `buildAnimatedExportPayload` instead of the E2E-only `buildMseAnimatedPayload` (kept, with its unit test).

## [1.9.0] - 2026-12-07

### Added
- **Popup GIF and packs for MSE captures:** the popup GIF button and **Add to pack** now appear on MSE (`MediaSource`) video cards (not on audio-only captures). The GIF button sends `EXPORT_ANIMATED_MEDIA` with `isMse`, `mseId`, `frameId` and `videoMime`, so it takes the staged MSE path of 1.8.0 with its errors (`ANIMATED_SOURCE_UNAVAILABLE`, `DRM_PROTECTED`, `MSE_TIMEOUT`, `MSE_BUFFER_LIMIT`, `MSE_NOT_FOUND`), card progress and Cancel. The payloads come from two pure builders in `src/popup/popup_helpers.js` (`buildAnimatedExportPayload`, `buildStickerPackItem`), also used by the Chromium E2E.
- **MSE items in Sticker & GIF Packs:** the pack store accepts an MSE item only with its `mseId`, an `mse://<mseId>` URL and the id of the tab that holds it. At export, the service worker re-normalizes the items, applies the pack cap (`resolveStickerPackItemCap`, shared with offscreen in `src/shared/sticker_pack_rules.js`), then for each MSE item in order checks that its tab still lists the capture, stages the video track under a per-item sub id (`<packId>_mse_<index>`) and converts it with `packPrepare`: offscreen keeps the converted result (and a WhatsApp tray icon, best effort) without progress or blob URL until the pack build takes it by index. Only one raw capture is held at a time. An MSE item whose tab is closed, reloaded or no longer lists the capture, or whose capture or conversion fails, counts as a failed item like any other. Cancel stops the current item (its sub id is cancelled too) and drops the prepared results; the pack build now also honours a cancel that arrived just before it started. Prepared results of a pack whose service worker step died are pruned at the next MSE operation once idle for `STICKER_PACK_PREPARED_IDLE_TTL_MS` (10 min); a running pack build takes its results out of that map first, so a prune cannot drop them, and the tray icon is rendered once per pack. The pack drawer marks MSE rows and explains in a tooltip that the tab must stay open with the video loaded: the pack uses what the tab holds at export time, so trims apply from the start of that buffer.
- **Firefox E2E in CI:** a new `e2e-firefox` job in `.github/workflows/ci.yml`, parallel to the `test` job, downloads a pinned Firefox `161.0.1` from the official Mozilla archive, checks it against its SHA-256 (the computed hash is printed on a mismatch), installs Ubuntu's `libavcodec60` (the Mozilla build decodes H.264 only through the system FFmpeg libraries; the job runs on `ubuntu-24.04`, pinned together with that package, which exists only on Ubuntu 24.04), starts a PulseAudio daemon with a null sink (the runner has no sound device, and the in-browser audio recording needs a running `AudioContext`) and runs `npm run test:e2e:firefox -- --strict`. In the recorder page, `AudioContext` start and close are bounded at 10 s each and fail with the context state and sample rate instead of hanging until the 120 s BiDi command timeout; the recording case names the step that failed (video or audio recording), and the Firefox output ring skips blank lines. Actions are pinned to the same commit SHAs as the main job.
- **Firefox MSE capture to GIF on H.264 fMP4:** a new Firefox E2E case feeds a `MediaSource` `SourceBuffer` with a synthetic H.264 Constrained Baseline clip (all I_PCM macroblocks, built byte by byte by `scripts/e2e/h264_fmp4.mjs`, no encoder or npm package), exports the listed MSE item with `EXPORT_ANIMATED_MEDIA` and the GIF preset, and requires the exact type `video/mp4; codecs="avc1.42E01E"`. The case reports SKIPPED, with the `isTypeSupported` and `canPlayType` results, only when `MediaSource` accepts none of the `avc1` candidate types; when it accepts another `avc1` profile but not exactly that type, the case FAILS. The run now has 21 cases (89 s measured locally on Windows with Firefox `161.0.1`).
- **GIF distinct-frame check:** `scripts/e2e/containers.mjs` hashes each GIF image (descriptor, local color table and LZW data, not the Graphic Control Extension) and counts the distinct ones; the H.264 case requires at least 3 distinct frames, which proves the samples were decoded.

### Changed
- **Companion and MSE:** packs have no companion route, and MSE items are always converted in the browser (the companion cannot read a page buffer). The popup GIF export of an MSE card ignores the drawer **use companion** option, so its Cancel targets the in-browser build.
- **Pack export input:** the service worker re-normalizes the pack items it receives; a payload whose items are all invalid now fails with `EMPTY_PLAYLIST` instead of `ANIMATED_CONVERT_FAILED`.
- **Firefox E2E strict mode:** a SKIPPED case now fails the run in strict mode, `E2E_FIREFOX_SKIP_SMOKE=1` with `--strict` is refused, and every expected case (the six smoke cases plus `EXTENDED_CASE_NAMES`) must report a result, so a case that never ran is a failure. Outside strict mode a skip still exits 0 and a case that never ran is listed as NOT RUN.
- **Firefox E2E runner robustness:** Firefox stdout and stderr are kept in a bounded ring buffer and printed only when the run fails, with `MOZ_LOG` set to the media decoder modules unless the caller sets it; the run fails at once when Firefox exits mid-run; a global watchdog (300 s by default, `E2E_FIREFOX_TIMEOUT_MS` to override, positive integer) fails the run, closes BiDi and kills Firefox; BiDi commands reject at once after the connection closes instead of waiting for their timeout. No case is retried.

### Tests
- Popup builders, MSE card buttons (video only), GIF payload with `useCompanion` forced off, Cancel and error mapping, MSE pack rows; pack store MSE validation; service worker pack ordering (stage, prepare, build), unknown capture, stage failure on one item, cancel during staging and between items, re-normalization and cap, plus an in-process Firefox pack; offscreen prepare mode (no progress, no blob URL), consumption by index, missing results, cancel before the build, group drop and idle prune, prune during a running build, one tray icon per pack (621 tests in total at release). Chromium E2E: the MSE GIF flow builds its payload with the popup builder, and the WebM flow adds an MSE item to a pack and exports a `.zip` holding one animated GIF and `pack_info.json`.

## [1.8.0] - 2026-12-07

### Added
- **Animated exports of MSE captures:** the GIF, WhatsApp sticker and Signal sticker presets of the X and site overlays (and `EXPORT_ANIMATED_MEDIA` with an `isMse` item) now convert `MediaSource` captures instead of refusing them. The service worker asks the content bridge for the video track only (`videoOnly`, the hook skips the audio export), the offscreen context stages the bytes by request id (owner tab checked, `MSE_ANIMATED_STAGE_TTL_MS`, counted as an active build), then a second step converts them, so the encode is not bound by the bridge 30 s export timeout. `src/shared/mse_animated_source.js` keeps the run of fMP4 fragments or WebM clusters covering the preset window from the start of the capture (sorted, deduplicated, walked back to a sync sample, cut at an ABR re-init), rebases `tfdt` and cluster timestamps to zero, drops `edts`/`mehd` and zeroes the init durations, writes a WebM `Duration`, and scans unknown-size clusters itself. Chrome runs it in the offscreen document, Firefox in-process. `ANIMATED_SOURCE_UNAVAILABLE` remains for a capture without a video track or with a codec the browser cannot decode (`canPlayType` probe on the video codecs, `MEDIA_ERR_SRC_NOT_SUPPORTED`); an encrypted capture reports `DRM_PROTECTED`. Existing bridge, offscreen and frame caps apply.
- **Firefox background fallback:** the Firefox build now runs the work Chrome does in its offscreen document (HLS/DASH builds and live recording, MSE exports, video+audio mux, HLS subtitles, image conversion and SVG symbols, audio export, GIF/WebP/APNG and sticker exports, packs, ZIP) inside its background page. `src/background/offscreen_transport.js` picks the transport from capability (`chrome.offscreen.createDocument`), dispatches the same `OFFSCREEN_*` messages in-process (structured-cloned, explicit sender), bridges content-script messages, forwards progress through a local sink, and keeps the event page alive with a `runtime.getPlatformInfo()` ping every 20 s from build start until the download completes. The Chrome path is unchanged.
- **Headless Firefox smoke test:** `npm run test:e2e:firefox` (`scripts/e2e_firefox.mjs`) installs the Firefox archive through WebDriver BiDi in a throwaway profile whose idle timeout is the keep-alive period plus 5 s (25 s) and checks image conversion, HLS subtitles, WAV export, GIF export, ZIP and the tab capture error. It also grants site access by clicking the popup **Allow access** button and runs the shared download flows (direct MP4, HLS VOD, ZIP, live HLS refused, Record then Stop & Save, a stream that ends by itself), an MSE capture, a separate video and audio track merge, video to GIF and WhatsApp sticker, and Sticker & GIF Packs (`.zip`, `.wastickers`), asserting the container structure of each file written to disk (20 cases with MSE capture to GIF, about 100 s). Clips are recorded in the browser because Firefox `MediaRecorder` cannot produce MP4, so the MP4 merge variants stay covered by unit tests only. What remains manual is listed in `docs/FIREFOX_TESTING.md`.
- **Outdated companion detection:** the status check now returns `hostVersion`, `minHostVersion`, `recommendedHostVersion`, `outdated` and `updateRecommended`. The semver compare tolerates missing or invalid versions (treated as outdated). A minimum host of `1.2.0` blocks companion downloads with a localized `COMPANION_OUTDATED` error (a `1.1.0` host silently ignores animated presets), while the recommended `1.3.0` only warns. Options shows the installed and required versions with update steps for Windows and Linux/macOS (EN/FR). The popup pack export hides the companion option for a too-old host, and auto-routing falls back to in-browser encoding.
- **Host access banner:** the popup checks `chrome.permissions.contains({ origins: HOST_ACCESS_ORIGINS })` (`<all_urls>`, constant in `src/config/constants.js`) each time it opens and re-checks on `permissions.onAdded` and `onRemoved`. When access is missing it shows a localized warning banner with an **Allow access** button that calls `chrome.permissions.request` directly in the click handler. Firefox closes the popup when its permission prompt opens, so the user reopens it and the check at open hides the banner; where the popup stays open (Chrome) it hides the banner, refreshes the list, announces the grant unless that reload fails, and moves focus to the Reload tab button after a click on **Allow access** (a grant from `onAdded` alone leaves focus where it is). A denied or failed request shows an error status and keeps the banner; media loaded before the grant is not captured until the page is reloaded. On Chrome the permission is granted at install, so the banner stays hidden unless site access was withheld. The manual `about:addons` route stays documented as the fallback.

### Changed
- **Animated source pick:** on the site overlay, an animated preset now uses the same candidate as the download button (the blob-matched MSE capture included) instead of switching to the first HTTP stream of the page, which could be another video. On the X overlay, an MSE capture is used only when no HTTP candidate exists and MSE capture is enabled.
- **Error messages:** overlays show the timeout, too-large and "Play video first" labels for `MSE_TIMEOUT`, `MSE_BUFFER_LIMIT` and `MSE_NOT_FOUND`; the popup maps `ANIMATED_SOURCE_UNAVAILABLE` and `MSE_BUFFER_LIMIT` (new keys `popup_error_animated_source_unavailable`, `popup_error_mse_buffer_limit`, en and fr). A source the `<video>` element reports as unsupported now gives `ANIMATED_SOURCE_UNAVAILABLE` instead of `ANIMATED_CONVERT_FAILED`.
- **Animated progress:** progress covers frame decoding then encoding (one monotonic total), so long seek-based decodes report progress.
- **Offscreen module:** `src/offscreen/offscreen.js` has no top-level side effects and exports `dispatchOffscreenMessage`, `setLocalMessageSink` and `initOffscreenRuntime`; the Chrome offscreen document loads it through `src/offscreen/offscreen_entry.js`.
- **Firefox packaging:** the Firefox manifest uses `background.page` (`src/background/background.html`: vendored `mux-mp4.min.js`, then the service worker module) and still drops `offscreen`, `tabCapture` and `sidePanel`.
- **Stream Saver:** the "save large" button is hidden where `showSaveFilePicker` is missing (Firefox, Brave), and the popup shows a localized message instead of opening a dead tab.
- **Reproducible release archives:** `scripts/package_extension.mjs` now lists and reads the packaged files from the git `HEAD` tree (`git ls-tree` and `git cat-file --batch`) instead of walking the working tree, so untracked files, uncommitted edits and local line endings can no longer change the ZIP. When git is unavailable it falls back to the working tree with a warning; `--require-git` makes that case an error, and the release workflow uses it.
- **Popup and options colours:** every colour literal (hex, rgb, rgba) outside `:root` in `popup.css` and `options.css` now lives in a named custom property declared in that file's own `:root`; computed colours are unchanged, so there is no visual change.
- **Firefox site access docs:** README and FIREFOX_TESTING (EN/FR) now present the popup banner and **Allow access** button as the primary path and `about:addons` as the fallback.
- **Companion downloads:** each download first checks the host version (one extra host ping, reused for 5 minutes while the host is compatible, never cached when outdated); Cancel also works during that check.

### Fixed
- **MSE capture on Firefox:** the content bridge no longer rejects export chunks whose `ArrayBuffer` comes from the page realm (`instanceof` fails across realms; the type is now read from its tag), copies the chunk bytes into its own realm after the size check (slicing an Xray-wrapped page buffer threw "Permission denied to access property constructor"), and forwards only the known stream fields, each type-checked.
- **Separate video and audio tracks:** a progressive WebM video with a separate audio file is now merged (WebM audio into `.webm`, or `.mkv` for a Matroska DocType; fMP4 AAC audio into `.mkv`) instead of saving the video without sound under an `.mp4` name; a video that already carries an audio track is kept as is. When the user picked a separate audio track and it cannot be merged into a video without audio, the download fails with `MISSING_AUDIO_TRACK` instead of saving a silent file; DASH whole-file Representations keep the video-only fallback of the other DASH paths.

### Tests
- MSE animated exports: `tests/mse_animated_source.test.js` (fMP4 and WebM fixtures: trim, rebase, init rewrite, keyframe walk-back, out-of-order and duplicate fragments, ABR cut, split input, unknown-size Segment and Clusters, encrypted and hostile input), staging, owner, TTL, cancel tombstone and conversion in `tests/offscreen_logic.test.js`, routing, cancellation and in-process Firefox flow in the service worker tests, `videoOnly` in the bridge and hook tests. E2E: Firefox "MSE capture to GIF"; Chromium "MSE capture to GIF" from a WebM and from a fragmented MP4 recorded in the browser (the MP4 case reports SKIPPED where the build cannot record or play H.264). The recorder and MSE fixture pages moved to `scripts/e2e/recorded_media.mjs`.
- `tests/css_tokens.test.js` guards both stylesheets: no colour literal outside `:root`, every `var(--x)` defined, no custom property declared outside `:root`, and WCAG contrast of the base text and control outline (both files) and of the new popup text tokens.
- Cover outdated, missing, invalid, current and recommended-only host versions, the status cache, Cancel during the pre-check (with and without `connectNative`), Options warning rendering, auto-routing fallback, and locale coverage of the new error map entry.
- **Chromium E2E download flows:** `scripts/e2e_chromium.mjs` now serves local fixtures (`scripts/e2e/`) and drives the extension through its message API to check real downloads on disk: a direct MP4 (byte-exact), a VOD HLS fMP4 build (init plus 4 fragments, byte-exact), a ZIP batch of two PNGs (names, sizes, CRC) and a live HLS recording (sliding-window playlist that advances per refresh): the run checks that the OPFS spool file exists while recording, that the recorded byte count grows and that the finalized spool file matches the output length when the sampler catches it, then checks Stop & Save output (box structure, contiguous segments without gap or duplicate, equal to what the server delivered) and that the spool is cleaned afterwards; a second live stream ends by itself with ENDLIST, and a live URL without `recordLive` is refused. The live flow covers the raw single-track fMP4 hand-off only, not dual-track, WebM or TS transmux output.
- The E2E runner waits for the extension service worker before opening the first tab, seeds the profile so downloads land in a temporary directory, and passes `--no-proxy-server` (a stalled proxy auto-detection left tabs on `about:blank` on a Windows host). `tests/e2e_helpers.test.js` unit-tests the fixture builders, MP4 box parser, ZIP reader and media routes.
- `tests/popup_controller.test.js` covers the host access banner (hidden without the permissions API, hidden when granted, visible when missing, the synchronous request call in the click handler, grant with banner hidden, status and second media load, denial, request rejection and synchronous throw, `contains()` failure, `onAdded` re-check without focus change, `onRemoved` showing the banner, `onAdded` firing before the request resolves (one reload), a stale `contains()` result, focus back on the button after a denial), and `tests/manifest_and_i18n.test.js` checks the five new locale keys in EN and FR.
- The Firefox site access case (`scripts/e2e/firefox_flows.mjs`) now goes through the real popup: it revokes `<all_urls>` (the temporary add-on already holds it at install on Firefox `161`), checks the banner is shown, clicks **Allow access** with a WebDriver BiDi pointer input, waits for `permissions.contains` and the hidden banner, and checks that `tabs.query({})` exposes the fixture tab URL; the injected synthetic grant button is gone. `npm run test:e2e` asserts the banner stays hidden on Chromium.

## [1.7.1] - 2026-12-06

### Changed
- **Stream Saver muxing core:** the pure dual-track fMP4 / WebM / incremental MPEG-TS muxing now lives in `src/shared/streaming_mux.js`, shared by the Stream Saver and the live recorder; an ADTS segment without a decodable frame is skipped instead of failing the whole stream.
- **Firefox build marked experimental:** README (EN/FR) and ARCHITECTURE no longer present Firefox as a full target; a new README section lists the offscreen, Tab Capture, Side Panel and Stream Saver features missing on Firefox, what the companion still covers, and the temporary install steps.
- **Build and CI:** `minimum_chrome_version` `116` (removed from the Firefox build, which declares `data_collection_permissions` none); `.gitattributes` keeps text files LF so local and CI archives match; workflow actions pinned by commit SHA (checkout `v7.0.1`, setup-node `v7.2.0`, setup-python `v7.1.0`) and kept current by Dependabot; `check_syntax` fails in CI without Python; `engines.node >= 22`.
- **Companion:** writes to `MediaHarvest` inside the platform Downloads folder (Windows Known Folder, XDG `user-dirs.dirs`) instead of a fixed `~/Downloads`; cookies follow the running browser, Firefox included; host version `1.3.0`; the Windows launcher (`media_harvest_host.bat`) now returns the host's real exit code instead of always 0.

### Fixed
- **Live DVR memory:** live HLS/DASH recording now writes each batch of `concurrency` segments to OPFS as it arrives (one raw spool per track) instead of keeping every segment in memory until Stop & Save, and Stop & Save streams the muxed output to a second spool one segment pair at a time instead of building it whole (peak heap was 2-3x the `512` MB cap). The cap now applies to spooled bytes. Temp files are unique per spool and are removed on cancel, error, stop with no segment and revoke. Discontinuity indices come from the recorded segments instead of the last playlist window, and Stop is honoured between batches (the first batch is always saved).
- **Offscreen pipeline:** sticker packs get a byte budget per item instead of one shared `512` MB budget; tab capture settles once, stops the recorder on error and fails with `TAB_CAPTURE_FAILED` on an OPFS write error instead of losing the recording; audio decode input and WAV output are size-checked (`STREAM_TOO_LARGE`).
- **DASH:** exact ISO durations for segment counts (`PT6.4S` at 2 s now gives 4 segments); `SegmentTimeline` `t`/`d` handled as 64-bit integers so `$Time$` URLs stay exact on live streams; `$Number%0Nd$` padding width capped.
- **Filenames:** `~`, DEL, Unicode format characters, leading dots and Windows reserved names no longer produce Chrome "Invalid filename" errors.
- **Overlays:** animated exports no longer send MSE sources to the converter (localized "Animated export unavailable" instead of `INVALID_URL`, "Play video first" kept for unplayed videos); X overlay gains the DRM and no-audio messages and a visible keyboard focus in fullscreen; each GIF in a shared Giphy/Tenor container gets its own button; overlays send a valid quality preference and set `lang`.
- **Popup accessibility and UX:** progress reaches screen readers only at start, finish, errors and 25% steps; Escape in search clears only the search; armed Clear confirmations expire; focus moves to a stable control when the focused one is hidden; named batch group; preview label keeps the filename; pack count announced; SVG recolor survives re-render; non-HLS builds say "Preparing download..."; dark `color-scheme`, 3:1 control borders and 24 px targets; ZIP export can be cancelled; history load, clipboard and SVG palette failures are reported; focus returns to the ZIP button after a ZIP export ends; two FR label fixes.

### Tests
- Encoder tests check GIF palette, PNG/IHDR, chunk CRCs, `acTL`/`fcTL` and WebP structure; content-script tests report coverage; the typography guard scans git-tracked files with an ASCII plus French accents allowlist (release notes and CHANGELOG pure ASCII); companion tests run Python with `-B`.

## [1.7.0] - 2026-12-06

### Added
- **Giphy and Tenor inline overlay:** download button and GIF/WhatsApp/Signal preset menu on GIF and sticker images (`src/content/site_overlay.js`).
- **Default folder per media type:** optional Downloads subfolders for videos and streams, images, audio, GIF and stickers, and subtitles (`downloadFolder*` settings validated by `validateDownloadFolder`), resolved from the final output by `src/shared/download_folders.js` and applied only at the two `chrome.downloads.download` sinks with a single retry without the folder on a filename error; homogeneous ZIP batches follow their type; the Stream Saver picker starts in Downloads and remembers the last folder when a video folder is set; Options fields with live validation (EN/FR).

### Fixed
- **Stream Saver:** `#EXT-X-BYTERANGE` segments now send a valid `Range: bytes=` header and slice bounded bodies when a server ignores it (previously the whole source was written once per segment); DASH on-demand playlists stream `segments[0].url`; `#EXT-X-DISCONTINUITY` reaches the TS transmuxer; stalled bodies honour Cancel and an idle timeout; manifest and key reads are capped; progressive video with separate non-WebM audio is refused with `PROGRESSIVE_AUDIO_UNSUPPORTED` (`src/saver/stream_saver.js`).
- **Offscreen pipeline:** idle fetch timeout instead of a 20 s total-transfer deadline and capped text/key/raster/SVG reads (`src/shared/fetch_utils.js`); failed builds stop their worker pool and abort in-flight fetches (`src/offscreen/offscreen.js`); animated FPS ladder sampled on an absolute time grid (regression from 1.6.1); correct `mvhd`/`tkhd` fields in audio init segments (`src/shared/adts_transmuxer.js`); truncated WebM Segment/Cluster captures keep their audio (`src/shared/webm_muxer.js`); stream-to-animated exports fetch only the needed TS segments of the smallest sufficient variant, without audio (`src/shared/stream_planner.js`).
- **Security:** inline overlay buttons ignore synthetic (`!event.isTrusted`) clicks and no longer expose raw error codes or request IDs in page-readable attributes; extension-initiated Referer rules are scoped with `requestDomains` and per-job priority (`src/background/dnr_manager.js`).
- **Downloads:** host and date folder filename templates are honoured for popup, batch and overlay downloads; `audioOnly` on image targets is rejected with `NO_AUDIO_TRACK` (`src/background/service_worker.js`).
- **UI, accessibility and i18n:** localized byte units (`popup_unit_kb/mb/gb`); bare localized reasons for Stream Saver errors (`describeErrorReason`); `data-i18n-title` no longer overrides visible accessible names; lightbox copy/download feedback inside the lightbox; leaf file names on cards; Stream Saver dark hover and site overlay resting contrast.

### Changed
- CI installs a pinned Chrome for Testing and runs the Chromium E2E in strict mode; a non-strict run without the extension now reports `SKIPPED` instead of `passed` (`scripts/e2e_chromium.mjs`, `.github/workflows/ci.yml`).

### Removed
- Unused `tsconfig.check.json` (never wired into a script or CI).

## [1.6.1] - 2026-11-29

### Fixed
- **X/Twitter GIF detection & export:** Fixed alphanumeric `tweet_video` / `tweet_video_thumb` media ID matching in `src/content/x_overlay.js` and `src/shared/preview_matcher.js`, added `<source src>` and `tweet_video_thumb` direct MP4 fallbacks plus MSE `blobUrl` matching in `src/background/service_worker.js`.
- **Signal APNG sticker export:** Decoded video/animated sources once in memory with fast frame resampling/downscaling (`src/offscreen/animated_processor.js`), added compact 8-bit indexed APNG encoding (`assembleIndexedApng` with `PLTE` + `tRNS` in `src/shared/animated_encoders.js` and paletted `ffmpeg` APNG in `companion/media_harvest_host.py`), and wired live progress reporting in `src/offscreen/offscreen.js` so Signal stickers stay fast and fit under 300 KB.
- **Offscreen, Stream Saver, Lightbox & storage bugs:** Fixed undefined `buildHlsBlob` and `pickVariant` calls in `src/offscreen/offscreen.js`, forwarded `subtitleFormat` for SRT export and `referer` on HLS subtitle downloads, hoisted audio timestamp/sequence state out of the per-segment loop in `src/saver/stream_saver.js`, fixed Lightbox SVG thumbnail updates without mutating `item.url`, serialized `sticker_pack_store.js` writes and `clearDownloadHistory`, persisted Pack Drawer trim edits (`UPDATE_STICKER_PACK_ITEM`), and fixed OPFS/ObjectURL/VideoFrame cleanup leaks.
- **Security, DNR & companion hardening:** Scoped `mse_hook.js` / `mse_bridge.js` `postMessage` handshake to same-window origin with bounded `candidatePorts`/`pendingToHook`, fixed DNR startup seeding and orphan-pruning races, tightened direct-download DNR `urlFilter`, added boundary validation and unique port keying in `src/background/companion_client.js`, enforced MSE assembly tab ownership and global memory cap, and made companion `ffmpeg` conversion cancellable with a single Windows-safe stdin reader queue (`companion/media_harvest_host.py`).
- **UI, accessibility, i18n, packaging & CI:** Fixed WCAG AA contrast in `.pack-count-badge` and `stream_saver.html`, styled text inputs in Options dark theme, added two-click clear confirmations and cancellable Pack/Animated exports, fixed keyboard focus/ARIA/i18n gaps, stripped Chrome-only permissions and bumped `strict_min_version` to `128.0` for Firefox MV3 (`scripts/package_extension.mjs`), added Firefox Native Messaging registration and fixed the Windows Store Python alias trap in companion installers, updated v1.6.0 docs, and expanded the test suite to `179/179` passing tests (`tests/pack_controller.test.js`, `tests/animated_encoders.test.js`, isolated `tests/package_extension.test.js`).

## [1.6.0] - 2026-11-29

### Added
- Pure-JS animated encoders (`src/shared/animated_encoders.js`) with adaptive median-cut GIF89a quantization and Bayer 2x2 dithering, RIFF animated WebP container assembly (`VP8X`/`ANIM`/`ANMF`), and APNG assembly (`acTL`/`fcTL`/`fdAT` with IEEE CRC-32) without external dependencies or WASM.
- Offscreen animated conversion engine (`src/offscreen/animated_processor.js`, `OFFSCREEN_CONVERT_ANIMATED`, `OFFSCREEN_BUILD_STICKER_PACK` in `src/offscreen/offscreen.js`) supporting direct videos, HLS/DASH streams, animated GIFs/WebPs, and static images with per-clip start/duration trimming, `contain` vs centered square `cover` framing, and automatic quality/FPS/scale stepping to satisfy WhatsApp (`512x512` WebP <= 500 KB + 96x96 tray icon) and Signal (`512x512` with 16 px margin APNG <= 300 KB, <= 3 s) sticker limits.
- Cross-tab persistent Sticker & GIF Pack store (`src/background/sticker_pack_store.js`, `STORAGE_KEYS.STICKER_PACK`) and popup pack drawer (`src/popup/pack_controller.js`, `src/popup/popup.html`, `src/popup/popup.js`, `src/popup/popup.css`) with native WhatsApp `.wastickers` export (`title.txt`, `author.txt`, `tray.png`) and ZIP pack export.
- Quick `GIF` and `+ Pack` card actions (`src/popup/media_card.js`) on videos, HLS/DASH streams, and images, plus `Save as GIF`, `WhatsApp Sticker (.webp)`, and `Signal Sticker (APNG)` options in X/Twitter (`src/content/x_overlay.js`) and site (`src/content/site_overlay.js`) overlay menus.
- Optional `ffmpeg` companion animated preset transcoding (`gif`, `whatsapp_sticker`, `signal_sticker`) with crop/trim and adaptive size targeting in `companion/media_harvest_host.py` and `src/background/companion_client.js`, with an auto-enabled HQ toggle in the popup pack drawer when `ffmpeg` is detected.
- Full English and French localization keys (`_locales/en/messages.json`, `_locales/fr/messages.json`) and unit test coverage (`tests/animated_encoders.test.js`, `tests/sticker_pack.test.js`, `tests/companion_host.test.js`, `tests/x_overlay.test.js`, `tests/site_overlay.test.js`; `177/177` passing tests across `93` syntax-checked files).

## [1.5.1] - 2026-11-21

### Documentation
- Synced `README.md`, `README.fr.md`, `docs/ARCHITECTURE.md`, and `docs/fr/ARCHITECTURE.md` with all v1.4.0 and v1.5.0 features, modules, settings (`disabledOverlayHosts`), storage keys, message contracts, OPFS disk spooling, Firefox MV3 packaging, and automated release workflow.

## [1.5.0] - 2026-11-20

### Added
- Service Worker background batch download queue (`src/background/batch_queue.js`, `START_BATCH_QUEUE`, `CANCEL_BATCH_QUEUE`, `GET_BATCH_QUEUE_STATE`, `BATCH_QUEUE_PROGRESS`) so batch downloads survive popup dismissal with live cancellation and progress snapshots.
- Per-domain inline overlay exclusion list (`disabledOverlayHosts` in `src/shared/settings.js`, `src/options/options.html`, `src/options/options.js`, and `isHostDisabledInSettings` in `src/content/overlay_common.js`) supporting exact host and subdomain matching across X and site overlays.
- One-click SubRip (`SRT`) subtitle download buttons (`popup_action_subtitle_srt`) on stream subtitle rows and direct `.vtt` subtitle cards (`src/popup/media_card.js`, `src/popup/popup.js`).
- Tag-triggered GitHub Actions release workflow (`.github/workflows/release.yml`) and Firefox MV3 packaging step (`npm run package:firefox`) in `.github/workflows/ci.yml`.

### Improved
- Wired `createOpfsSpool` (`src/offscreen/opfs_spool.js`) into Live DVR (`recordLiveHlsBlob` in `src/offscreen/offscreen.js`) with automatic OPFS temp-file cleanup on Blob URL revocation.
- Added continuous `baseMediaDecodeTime` and `startSequenceNumber` tracking in `transmuxAdtsSegmentsToFmp4Parts` (`src/shared/adts_transmuxer.js`) and `transmuxWebmOpusToFmp4Parts` (`src/shared/mixed_mse_muxer.js`), wired into `streamDualMixedToWritable` (`src/saver/stream_saver.js`) so incremental direct-to-disk audio segments preserve monotonic `tfdt` timestamps.
- Expanded automated suite to `171/171` passing tests across `87` syntax-checked files.

## [1.4.0] - 2026-11-20

### Added
- OPFS disk-backed chunk spooling (`src/offscreen/opfs_spool.js`) with transparent in-memory fallback wired into Tab Capture (`src/offscreen/tab_capture.js`) and automatic temp-file cleanup on Blob revocation, allowing long recordings to exceed RAM caps.
- Streaming protocol upgrades: DASH multi-Period segment concatenation and `SegmentBase` support (`src/shared/dash_parser.js`), plus per-segment `#EXT-X-MAP` tracking across discontinuities and LL-HLS `#EXT-X-PART` support (`src/shared/hls_parser.js`).
- WebVTT to SubRip (`.srt`) subtitle conversion (`src/shared/subtitle_utils.js`, wired into `buildSubtitleBlob` and `handleDownloadHlsSubtitle`).
- Lightbox Pro keyboard gallery navigation (`ArrowLeft`/`ArrowRight`), SVG color reset button (`popup_lightbox_reset_colors`), focus trap, and focus restoration (`src/popup/lightbox_controller.js`, `src/popup/popup.js`).
- Real-time Native Messaging companion download cancellation (`CANCEL_COMPANION_DOWNLOAD` / `action: 'cancel'`) with process-tree termination (`companion/media_harvest_host.py`, `src/background/companion_client.js`, `src/popup/popup.js`).
- Incremental popup card pagination (40-card batches with Show more button) and debounced search input (`120` ms) for dense media pages (`src/popup/popup.js`).
- Deterministic sorted ZIP packaging with optional Firefox MV3 target (`scripts/package_extension.mjs --target firefox`), static JS type-check configuration (`tsconfig.check.json`), and strict CI E2E mode (`scripts/e2e_chromium.mjs --strict`).

### Changed
- Extracted shared `src/shared/stream_planner.js` (unifying HLS/DASH manifest planning across `offscreen.js` and `stream_saver.js`), `src/content/overlay_common.js` + `overlay_common.css` (unifying X and site overlay menus with keyboard navigation and outside-click/`Escape` dismissal), `src/background/companion_client.js`, `src/background/download_history.js`, `src/offscreen/audio_transcoder.js`, and `src/offscreen/tab_capture.js`.
- Switched `buildZipBlob` and `buildZipBlobAsync` (`src/shared/zip_builder.js`) to zero-copy part-based `Blob` assembly to halve peak RAM during batch ZIP exports.
- Updated `scripts/check_syntax.mjs` to validate Python syntax via `ast.parse` without generating `__pycache__` artifacts and added `npm run package` to `.github/workflows/ci.yml`.

### Fixed
- Fixed inverted `trun.data_offset` shift in `extractAudioOnlyFromFmp4Parts` (`src/shared/fmp4_muxer.js`) when stripping video `traf` boxes from multi-`traf` fMP4 fragments.
- Hardened the MAIN-to-ISOLATED MSE bridge (`src/content/mse_hook.js`, `src/content/mse_bridge.js`) with a private `MessageChannel` handshake, schema/byte-cap validation, and global SPA LRU eviction caps.
- Persisted MV3 session DNR rules (`downloadId` and Stream Saver `tabIds` scope) across service worker suspensions with startup orphan pruning (`src/background/dnr_manager.js`), added `OFFSCREEN_GET_ACTIVE_BUILDS` keep-alive queries before closing the offscreen document, and isolated privileged runtime messages from content scripts (`src/background/service_worker.js`, `src/offscreen/offscreen.js`).
- Fixed dead wall-clock timeout, pipe disconnect crashes, `%` output template injection, and Windows reserved filename handling in `companion/media_harvest_host.py`, plus Edge browser cookie detection and safe JSON escaping in `companion/install_companion.sh`.
- Fixed SVG sanitization (`<script>`, `<foreignObject>`, `javascript:` hrefs) and browser UTF-8 base64 decoding (`src/shared/svg_utils.js`, `src/content/dom_scanner.js`), XML entity double-unescaping (`src/shared/dash_parser.js`), ADTS ID3v2/resync/88.2-96 kHz `mp4a` handling (`src/shared/adts_transmuxer.js`), `trun.data_offset` in `src/shared/mixed_mse_muxer.js`, RFC 7845 Opus channel mapping (`src/shared/ogg_opus_muxer.js`), and `stream_saver.js` fetch timeout/backoff.
- Fixed Lightbox palette CSS variables, WCAG AA contrast on recording and dirty save buttons, image orientation filter reset, localized history error messages, and `site_overlay.js` layout reflow short-circuiting.
- Expanded automated suite to `169/169` passing tests.

## [1.3.1] - 2026-11-16

### Fixed
- Guarded `src/content/mse_bridge.js` (`sendRuntimeMessageSafe`, `chrome.storage.sync.get` `lastError` handling, `pending.queueError` trapping, and `sendResponse` channel guards) plus cancel/settings calls in `src/content/x_overlay.js` and `src/content/site_overlay.js` so open tabs never surface uncaught `Extension context invalidated` errors after reloading or updating the extension.
- Added unit test coverage in `tests/mse_capture.test.js` (`160/160` passing tests).

## [1.3.0] - 2026-11-16

### Added
- Quick quality and audio selector menu (`best`, `lowest`, `audio`) attached next to the inline download button on X (`src/content/x_overlay.js`, `src/content/x_overlay.css`) and social/generic HTML5 video overlays (`src/content/site_overlay.js`, `src/content/site_overlay.css`), forwarding `qualityPreference` and `audioOnly` overrides through `src/background/service_worker.js`.
- Collapsible Recent Downloads history drawer in the popup (`src/popup/history_controller.js`, `src/popup/popup.html`, `src/popup/popup.css`, `src/popup/popup.js`) backed by `chrome.storage.local` (`STORAGE_KEYS.DOWNLOAD_HISTORY`, capped at `LIMITS.MAX_DOWNLOAD_HISTORY` = `15`), with one-click Retry (`DOWNLOAD_MEDIA`) and Clear (`CLEAR_DOWNLOAD_HISTORY`).
- Modular extraction of `src/shared/stream_selector.js`, `src/offscreen/image_processor.js`, `src/popup/lightbox_controller.js`, and `src/popup/history_controller.js` plus shared `decodeBase64ToBytes` in `src/shared/hls_crypto.js`.

### Improved
- Master playlist eviction protection (`mergeCapturedMediaEntry` in `src/shared/stream_selector.js`): when per-tab captures exceed the cap while scrolling X or SPA timelines, captured root master playlists are retained ahead of stale non-master assets and sub-playlists.
- Direct disk streaming (`src/saver/stream_saver.js`): transient HTTP/network retries (`fetchWithRetry`), dual-track WebM DASH streaming (`streamDualWebmToWritable`), and dual-track mixed container streaming (`streamDualMixedToWritable` for TS+TS, TS+ADTS, and fMP4+WebM Opus) over `FileSystemWritableFileStream` without hitting the 512 MB RAM cap.
- MSE ABR quality-switch temporal alignment (`alignFmp4MseFragments` in `src/shared/fmp4_muxer.js` and `alignAbr` cluster trimming in `src/shared/webm_muxer.js`) wired into `handleMseBlobMessage` (`src/offscreen/offscreen.js`) so mismatched mid-playback resolution resets trim stale leading fragments cleanly.
- Expanded automated suite to 159 passing unit/integration tests (`87.56%` line coverage across `75` source files).

## [1.2.2] - 2026-11-16

### Fixed
- Prioritized master HLS playlists over reverse-chronological rendition and audio-only sub-playlists (such as X/Twitter `mp4a` audio playlists and `avc1` video-only playlists) in `handleTweetVideoDownload`, `handleSiteVideoDownload`, and `findMatchingStreamForDirectUrl` (`src/background/service_worker.js`).
- Added sibling stream audio pairing (`findSiblingStreamAudioUrl` in `src/background/service_worker.js`) and explicit `preferredAudioUrl` loading for non-master HLS playlists in `resolveStreamPlan` (`src/offscreen/offscreen.js`) when a master playlist was not captured.
- Expanded test suite to 144 automated unit/integration tests (`86.81%` line coverage) covering reverse-order X sub-playlists, sibling `avc1` + `mp4a` pairing, and generic site audio-subplaylist filtering.

## [1.2.1] - 2026-11-15

### Fixed
- Preserved dual-track audio across WebM DASH and MSE captures via a pure-JS EBML/Matroska muxer (`src/shared/webm_muxer.js`) with `TrackNumber`/`SimpleBlock` remapping and `TimestampScale` alignment, while keeping `popup_badge_video_only` accurate when a compatible `audio/webm` track is available (`src/popup/media_card.js`).
- Replaced failing raw-ADTS transmuxing for separate HLS `.aac` audio renditions with a dedicated ADTS parser and ISO BMFF `'soun'` builder (`src/shared/adts_transmuxer.js`), including ID3v2-prefixed segments and HLS master playlists missing explicit `AUDIO=` group bindings (`src/offscreen/offscreen.js`).
- Fixed silent or unplayable merged MP4 tracks by normalizing `tfhd` `base-data-offset-present` (`0x000001`) into `default-base-is-moof` (`0x020000`) with updated `trun.data_offset`, and stripping stray non-`'soun'` tracks from separate audio init segments (`src/shared/fmp4_muxer.js`).
- Preserved separate audio during direct File System Access disk streaming (>512 MB) by interleaving normalized dual-track fMP4 fragments in `src/saver/stream_saver.js`.
- Prevented in-page overlay downloads from picking split video-only MP4 URLs (e.g. `DASH_720.mp4`) over matching muxed streams or companion `DASH_AUDIO_*` tracks (`src/background/service_worker.js`, progressive mux forwarding in `src/offscreen/offscreen.js`).
- Expanded test suite to 143 automated unit/integration tests covering `webm_muxer.js`, `adts_transmuxer.js`, `fmp4_muxer.js`, `stream_saver.js`, `offscreen.js`, `media_card.js`, and `service_worker.js`.

## [1.2.0] - 2026-11-15

### Added
- Compact WebCodecs Ogg/Opus browser audio extraction (`src/shared/ogg_opus_muxer.js`, RFC 3533/7845 framing with 48 kHz resampling in `src/offscreen/offscreen.js` and automatic PCM `.wav` fallback).
- Incremental MPEG-TS to MP4 transmuxing in the direct File System Access disk writer (`src/saver/stream_saver.html`, `src/saver/stream_saver.js`) alongside oversized (`>512` MB) direct save support on large progressive HTTP videos in `src/popup/media_card.js`.
- Lightbox Pro SVG color palette extraction and live interactive color-picker recoloring plus one-click `currentColor` conversion (`normalizeSvgColor`, `extractSvgPalette`, `replaceSvgColor`, `convertSvgToCurrentColor` in `src/shared/svg_utils.js`, wired into `src/popup/popup.js`).
- Imageye++ image orientation quick filter (`all`, `landscape`, `portrait`, `square` in `#imageOrientationFilterSelect` with persisted UI state) and configurable maximum image resize width (`maxImageResizePx`, `0` - `3840` px) applied during single-image and ZIP batch conversions.
- Configurable Tab Capture `MediaRecorder` video bitrate (`tabCaptureBitrateMbps`, `1` - `16` Mbps, default `5` Mbps) in Options (`src/options/options.html`, `src/options/options.js`).
- Bilingual Chrome Web Store submission, privacy policy, and permission justification guides ([docs/CHROME_WEB_STORE.md](docs/CHROME_WEB_STORE.md), [docs/fr/CHROME_WEB_STORE.md](docs/fr/CHROME_WEB_STORE.md)).
- Expanded test suite to 134 automated unit/integration tests (`86.53%` line coverage) and strengthened `scripts/e2e_chromium.mjs` with orientation, SVG palette, and `stream_saver.html` runtime checks.

## [1.1.0] - 2026-11-15

### Added
- Direct File System Access disk streaming tab (`src/saver/stream_saver.html`, `src/saver/stream_saver.js`) for saving progressive and non-DRM HLS/DASH streams over 512 MB directly to disk without a companion.
- Autonomous browser 16-bit PCM `.wav` audio extraction (`src/shared/wav_encoder.js`, `OFFSCREEN_DECODE_WAV`, selectable `audioExportFormat` `m4a`/`wav` in Settings) supporting HLS, DASH, MSE, and direct HTTP MP4/WebM media.
- SVG Gobbler++ sprite symbol isolation and markup optimization (`src/shared/svg_utils.js`, `OFFSCREEN_EXTRACT_SVG_SYMBOL`) across DOM scan, Copy SVG, Lightbox Pro, PNG/JPG conversion, and ZIP export.
- Configurable JPG compression quality (`50-100%` in Settings) and sequential zero-padded ZIP batch filenames (`media_001.ext` toggle in popup).
- SVG category filter, Lightbox Pro backdrop toggle (`Checker`/`Light`/`Dark`), Tab Capture `REC` mode (`chrome.tabCapture`), live HLS/DASH DVR recording, selective DEFLATE ZIP batch packaging, quick image pixel/format filters, persistent popup filter/sort/grid state, and Chrome Side Panel support.
- Native Messaging companion host (`companion/media_harvest_host.py`) wrapping yt-dlp and ffmpeg with Windows (`install_companion.ps1`), Linux, and macOS (`install_companion.sh`) installers and optional Chrome cookies passthrough.
- MediaSource (MSE) capture in MAIN world with ISOLATED world bridge (`src/content/mse_hook.js`, `src/content/mse_bridge.js`) and offscreen chunked assembly.
- Universal and modular social site overlay adapters (`src/content/site_overlay.js`, `src/content/site_overlay.css`) for YouTube, Instagram, TikTok, Reddit, Bluesky, Facebook, Vimeo, Dailymotion, Twitch, and LinkedIn, plus generic HTML5 `<video>` players.
- Keyboard shortcut `Alt+Shift+M` (`Option+Shift+M` on macOS) to toggle the extension popup directly.
- Standalone zero-dependency ZIP packager script (`scripts/package_extension.mjs`) generating release archives with SHA-256 digests via `npm run package`.
- Modular popup subcomponents (`src/popup/media_card.js`, `src/popup/preview_player.js`, `src/popup/batch_runner.js`, `src/popup/popup_helpers.js`) and declarativeNetRequest manager (`src/background/dnr_manager.js`).
- Subtitle extraction, WebVTT track merging, and dedicated category filter.
- Automated test suite expanded to 129 unit/integration tests across 24 test suites plus headless Chromium MV3 E2E runner (`npm run test:e2e`, CI-safe on Linux).

### Fixed
- Enforced strict 512 MB buffer cap with early Content-Length reservation and streaming chunk checks in offscreen fetch pools.
- Resolved memory-cap race and prevented unbounded buffering on missing Content-Length.
- Re-attached active stream builds and cancellation controls when reopening popup or browser side panel.
- Replaced unconfirmed bulk download with in-DOM confirmation at 10+ items and live batch progress reporting.
- Improved WCAG AA contrast ratio on danger/cancel buttons and hydration retry handling.
- Differentiated empty page state from active search/filter empty state with one-click filter reset.
- Extended recursive typography guard to cover Python, PowerShell, and Shell companion scripts.

## [1.0.0] - 2026-11-14

### Added
- Initial Chrome Manifest V3 extension (`manifest.json` v1.0.0) with popup UI, background service worker, offscreen document assembly, on-demand DOM scanner, and inline X/Twitter post download button.
- Dual-track fMP4 muxing (`src/shared/fmp4_muxer.js`), MPEG-TS/ADTS to MP4 transmuxing (`src/shared/ts_transmuxer.js` + `src/vendor/mux-mp4.min.js`), variant bitrate/size inspection, and video frame previews (`src/shared/preview_matcher.js`).
- Static non-DRM DASH `.mpd` manifest parser (`src/shared/dash_parser.js`) and network/classifier support for `.mpd` (`application/dash+xml`, `application/xml`, `text/xml`).
- HLS `#EXT-X-BYTERANGE` and `#EXT-X-MAP` byte-range support with HTTP `200` range-fallback deduplication in `src/offscreen/offscreen.js`.
- Mid-flight stream cancellation across popup (`Cancel`), service worker (`CANCEL_DOWNLOAD`), and offscreen fetch pools (`OFFSCREEN_CANCEL_BUILD`).
- Synced Options page (`src/options/`) and `src/shared/settings.js` supporting default stream quality (`best` / `lowest`), filename templates (`default` / `host_stem` / `date_stem`), minimum DOM image size (`0-2000` px), parallel segment fetch concurrency (`1-8`), large-stream warning threshold (`0-2048` MB), and live X/Twitter overlay toggle.
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) running `npm test` on Node 22.
- 45 automated unit and mocked MV3 integration tests across 12 test files in `tests/`.

### Fixed & Hardened
- Persisted tab route keys and download-to-Blob mappings in `chrome.storage.session`, serialized per-tab storage writes and offscreen lifecycle transitions, and enforced offscreen Blob revocation across all completion and error paths.
- Reconciled popup media cards in place during live `MEDIA_UPDATED` events so active previews, quality selections, and download progress are preserved.
- Hardened MIME classification against HTML/JSON error pages, improved WCAG AA focus/contrast styling in `src/popup/popup.css`, restored full French accents in `_locales/fr/messages.json`, and enforced Zero-Hardcoding i18n and typography checks (`tests/manifest_and_i18n.test.js`).
- Replaced single contiguous merged buffer copies with part-based `Blob(outputParts)` assembly, enforced `MAX_HLS_BUFFER_BYTES` (`512` MB), rejected non-HTTP(S) URLs from stream manifests, and prevented late `DOWNLOAD_PROGRESS` updates from overwriting cancelled/completed states.
