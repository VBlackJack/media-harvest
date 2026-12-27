[Version française](README.fr.md)

# Media Harvest

Chrome Manifest V3 extension (`v1.12.0`, with an [experimental Firefox build](#firefox-build-experimental)) to detect, preview, and download videos, non-DRM HLS (`.m3u8`) and DASH (`.mpd`) streams, subtitles (WebVTT and SubRip `.srt`), images, and audio from the active tab, in popup or Chrome Side Panel mode.

## Features

- Scans page DOM (`<video>`, `<audio>`, `<img>`, non-tainted `<canvas>`, `<track>`, inline `<svg>` vectors with `<use>` symbol and external `.svg#symbol` sprite extraction and SVG sanitization/optimization, CSS `data:image/svg+xml` / `background-image` / `mask-image` assets, direct media links, open Shadow DOM roots, OpenGraph/Twitter meta tags, and JSON-LD `VideoObject`/`AudioObject`/`ImageObject`) across all frames (`allFrames: true`), including live video frame previews and inline `<audio>` playback.
- Captures network media responses (`.mp4`, `.webm`, `.m3u8`, `.mpd`, `.vtt`, `.srt`, `.ttml`, `.ass`, audio, images) per tab via `chrome.webRequest`, propagates `Referer`/`Origin` via session-persisted `declarativeNetRequest` rules on restricted CDNs, provides a private `MessageChannel`-authenticated non-DRM MSE (`MediaSource`) fallback capture (`enableMseCapture`, skipping encrypted ISO BMFF `pssh`/`sinf`/`enc*` and WebM `ContentEncryption` streams without buffering them) with global SPA memory caps, and records active tab video+audio directly via `chrome.tabCapture` (`Capture tab` / `Stop REC` with pass-through audio, OPFS disk spooling, and red `REC` badge).
- Resolves VOD and live HLS playlists (including `#EXT-X-BYTERANGE`, `#EXT-X-DISCONTINUITY` timeline flushes, per-segment `#EXT-X-MAP` switches, LL-HLS `#EXT-X-PART`, `#EXT-X-MEDIA:TYPE=SUBTITLES` with one-click WebVTT-to-SRT conversion, native Web Crypto `AES-128` decryption, autonomous browser AAC `.m4a`, compact WebCodecs Ogg/Opus `.opus`, and 16-bit PCM `.wav` audio extraction across HLS, DASH, MSE, and direct HTTP MP4/WebM media, plus OPFS-backed live HLS/DASH DVR recording) as well as non-DRM DASH `.mpd` manifests (including multi-Period concatenation and `SegmentBase`); retries transient segment errors with exponential backoff, estimates variant sizes with configurable large-stream warnings, supports direct disk streaming via File System Access (`src/saver/` with continuous audio `tfdt` timestamps and incremental MPEG-TS to MP4 transmuxing) for progressive HTTP videos and playlist streams exceeding `512` MB without a companion, supports mid-flight cancellation, and assembles segments in an offscreen document within a `512` MB RAM cap (zero-copy `Uint8Array` parts for dual-track fMP4/WebM/ZIP assembly and MPEG-TS/ADTS to MP4 transmuxing via vendored `mux-mp4.min.js`).
- Lists each picture once at its largest declared size (`srcset`, `<picture>`), including pictures that the page has not loaded yet (`data-src`), and names videos and streams after their title or page when their address only carries a technical name (`1080p.mp4` -> `Page_title_1080p.mp4`).
- Offers an image gallery grid view (`list` / `grid` toggle), debounced search and 40-card incremental pagination for dense pages, an `SVG` filter tab with `Copy SVG` markup action and clean sprite symbol extraction, quick pixel-size (`>= 100/300/800 px`), orientation (`landscape` / `portrait` / `square`), and extension filters, configurable SVG raster scale (`256` - `2048` px), max image downscale width (`512` - `3840` px), and JPG compression quality (`50` - `100` %), Lightbox Pro preview (backdrop toggle `Checker` / `Light` / `Dark`, keyboard `ArrowLeft`/`ArrowRight` gallery navigation, interactive SVG color palette extraction with live recoloring, `currentColor` conversion, and color reset, Copy SVG/URL, and Download), one-click and batch on-the-fly raster image conversion (`WebP` / `AVIF` / `SVG` -> `PNG` or `JPG`), per-card multi-select with selective DEFLATE `.zip` archive packaging (original or zero-padded sequential filenames), background batch queue that keeps running when the popup is closed (up to 500 files per batch, the rest stays selected), recent downloads history drawer with the real state of each download and Show in folder, a red "!" on the icon when a download failed while the popup was closed (the failure is shown on its card at the next opening), persistent filter/sort/view state, and a Chrome Side Panel view. Cards are compact, with secondary actions behind a `More` button; empty category filters are hidden, and selection actions appear only once something is selected.
- Converts videos, HLS/DASH streams, MSE (`MediaSource`) captures, animated GIFs/WebPs, and static images into looping **GIF89a** (adaptive median-cut palette with Bayer 2x2 dithering), **WhatsApp animated stickers** (`512x512` WebP <= 500 KB + `96x96` tray icon), and **Signal animated stickers** (`512x512` with 16 px margin APNG <= 300 KB, <= 3 s) directly in browser memory or via the optional `ffmpeg` companion, with per-clip start/duration trimming, `contain` vs square `cover` framing, quick card/overlay presets, and a cross-tab **Sticker & GIF Pack** drawer exporting native `.wastickers` or `.zip` packs. An MSE capture is converted from the start of its captured buffer, video track only, trimmed to the preset length; a capture without a decodable video track shows "Animated export unavailable", an encrypted one the DRM message. In the popup, the GIF button and the pack accept MSE video captures too; a pack converts each MSE item in the browser from what its tab holds at export time, so that tab must stay open.
- Injects `pointer-events`-isolated inline download buttons with accessible keyboard quality/audio/animated-preset menus (`overlay_common.js`) directly on X/Twitter (`x.com` / `twitter.com`), modular social video and GIF platforms (`youtube.com`, `instagram.com`, `tiktok.com`, `reddit.com`, `facebook.com`, `bsky.app`, `vimeo.com`, `dailymotion.com`, `twitch.tv`, `linkedin.com`, `giphy.com`, `tenor.com`), and generic HTML5 `<video>` players across the web (`enableGenericVideoOverlay`), without altering host `position` and skipping `0x0` placeholders and EME DRM (`mediaKeys` / `encrypted`) players, each toggleable live in Settings with per-domain exclusions (`disabledOverlayHosts`). A button saves the video you are watching (the one playing, else the most visible), reports the download as started, then its real end.
- Marks the card of a file already saved with a "Downloaded" badge and its date (never for private windows), and can put the files of each page in a folder named after its title.
- Follows every browser download to its real end: the popup card (progress bar and final state), the page button and the history report a refusal, a lost connection or a disk error instead of a success. In Chromium, a file the site refuses (hotlink protection) is fetched once more by the extension with the page `Referer` and saved from memory (`512` MB cap, two at a time); not for private windows, Save As or Firefox, and only when the page address is known.
- Includes an optional Windows/Linux/macOS Native Messaging companion (`companion/` delegating to local `yt-dlp` and `ffmpeg`) with live percentage progress, real-time cancellation with process-tree cleanup, an idle timeout reset by each output line (with a 12 hour hard cap), and optional Chrome/Edge cookie passthrough (`enableCompanionCookies`) for heavy (`>512` MB) or authenticated streams.
- Sorts downloads into an optional default subfolder of Downloads per media type (videos and streams, images, audio, GIF and stickers, subtitles), set in Options.
- Includes an Options page (`chrome.storage.sync`) plus English and French localization (`_locales/en`, `_locales/fr`).

## Settings (`src/options/`)

The page has four sections (Downloads, Images and audio, Streams and capture, Buttons on web pages), with Save and Reset always visible. Open Settings from the gear button in the popup or via Chrome's Extension Details -> Extension options:

| Setting | Default | Bounds / Values | Description |
|---|---|---|---|
| Default stream quality | `best` | `best`, `lowest` | Preferred variant selected when inspecting HLS/DASH streams |
| Filename template | `default` | `default`, `host_stem`, `date_stem`, `host_folder`, `date_folder`, `title_folder` | Naming format (`{name}.{ext}`, `{host}_{name}.{ext}`, `{YYYY-MM-DD}_{name}.{ext}`, `{host}/{name}.{ext}`, `{YYYY-MM-DD}/{name}.{ext}`, `{page title}/{name}.{ext}`) |
| Minimum image size | `64` px | `0` - `2000` px | Ignores smaller DOM images and tracking pixels |
| Parallel segment downloads | `4` | `1` - `8` | Bounded concurrency pool in `offscreen.js` |
| Large stream warning | `250` MB | `0` - `512` MB | Shows a warning badge above threshold (`0` disables); streams over `512` MB expose direct disk saving (`src/saver/`) |
| JPG conversion quality | `90` % | `50` - `100` % | Compression quality used when converting raster or SVG assets to `.jpg` |
| Max image resize | `0` (Original) | `0`, `512`, `1024`, `1920`, `2560`, `3840` px | Downscales oversized raster images on export (`0` keeps original dimensions) |
| Audio export format | `m4a` | `m4a`, `opus`, `wav` | Output container used for browser-side audio extraction (AAC `.m4a`, WebCodecs Ogg/Opus `.opus`, or PCM `.wav`) |
| Tab Capture bitrate | `5` Mbps | `1` - `16` Mbps | Video recording bitrate used by `chrome.tabCapture` `MediaRecorder` sessions |
| X / Twitter post button | Enabled | `true` / `false` | Live-toggles the inline download button on `x.com` / `twitter.com` |
| Social sites video button | Enabled | `true` / `false` | Live-toggles floating download buttons on Instagram, TikTok, Reddit, YouTube, Facebook, Bluesky, Vimeo, Dailymotion, Twitch, LinkedIn, Giphy, and Tenor |
| Other websites video button | Enabled | `true` / `false` | Live-toggles floating download buttons on any generic HTML5 `<video>` (`>= 220x140` px) outside social platforms |
| MSE buffer capture | Enabled | `true` / `false` | Captures non-DRM `MediaSource` buffers as an offscreen MP4/WebM fallback (`150` MB cap) |
| Companion Chrome cookies | Disabled | `true` / `false` | Passes `--cookies-from-browser chrome` to the local `yt-dlp` companion for logged-in sessions |
| Save As prompt | Disabled | `true` / `false` | Prompts where to save individual downloads |
| Default folder per media type | Empty (5 fields) | Subfolder of Downloads, max `3` levels and `64` characters (e.g. `Media/Videos`) | Optional folders for Videos and streams, Images, Audio, GIF and stickers, and Subtitles. Empty keeps files in Downloads. Absolute paths (`C:\...`, `/...`, `~`), `..`, reserved Windows names, and invalid characters are refused with an error in Options. Combines with the filename template (host-folder template: `Downloads/Videos/example.com/clip.mp4`). The folder follows the final output (a video exported as GIF goes to the GIF folder, audio extracted from a video goes to Audio). A ZIP batch goes to a type folder only when all its files share the same type; mixed batches go to the Downloads root. If the browser refuses the folder, the download is retried without it. Not affected: the disk saver for streams over `512` MB (system file picker; when a video folder is set it starts in Downloads and remembers the last folder, otherwise its behavior is unchanged) and the `yt-dlp` companion (always writes to `MediaHarvest` in the system Downloads folder) |
| Excluded overlay domains | `[]` | Comma-separated hostnames (max `100`) | Disables inline overlay buttons on listed domains and their subdomains |

## Optional Local Companion (`companion/`)

For streams exceeding browser memory limits (`512` MB) or complex platform formats, install the optional Chrome Native Messaging host wrapping `yt-dlp` and `ffmpeg` (requires Python 3 and `yt-dlp` on PATH):

- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\companion\install_companion.ps1 -ExtensionId <YOUR_EXTENSION_ID>
  ```
- **Linux / macOS (Bash):**
  ```bash
  bash ./companion/install_companion.sh <YOUR_EXTENSION_ID>
  ```

The extension id argument is optional: omitting it installs the Firefox registration only (Chrome and Edge need the id).

Use **Check status** in Extension Options to verify the connection. Downloads triggered via the companion save into a `MediaHarvest` folder inside the system Downloads folder (Windows Known Folder, Linux XDG `user-dirs.dirs`, `~/Downloads` otherwise). A custom download folder set in the browser is not detected. An existing file is never replaced: a second file of the same name is saved as `name_1`.

**Updating the companion:** the `companion/` files are not part of the extension package, so after updating the extension, update them from the repository. **Check status** in Options compares the installed host version with the extension: below `1.2.0`, companion downloads are blocked with a "companion too old" error; below `1.4.0`, only a warning is shown and downloads still work, but two videos with the same name can give a single file.

- **Windows:** replace the files in the `companion/` folder you installed from, or run `powershell -ExecutionPolicy Bypass -File .\companion\install_companion.ps1 -ExtensionId <YOUR_EXTENSION_ID>` again from the new folder.
- **Linux / macOS:** replace the files, then re-run `bash ./companion/install_companion.sh <YOUR_EXTENSION_ID>`.

## Shortcuts & Controls

- `Alt+Shift+M` (or `Option+Shift+M` on macOS): opens the extension popup instantly from anywhere in Chrome.
- Chrome Side Panel button (topbar): detaches the media list into Chrome's persistent sidebar. The button is hidden inside the side panel itself.
- In the popup header and in the category filters, `Tab` stops once on each row; `ArrowLeft`/`ArrowRight`, `Home` and `End` move inside it.

## Limitations & Safety Boundaries

- **DRM / Encryption:** HLS `AES-128` streams (`METHOD=AES-128`) are decrypted natively in browser memory via Web Crypto, whereas DRM-protected HLS (`SAMPLE-AES` / `#EXT-X-SESSION-KEY`) and DASH (`ContentProtection`) streams are detected and blocked with a localized error message. On the page, EME DRM `<video>` elements (`mediaKeys` / `encrypted`) receive no inline overlay button, and DRM-encrypted MSE (`MediaSource`) tracks (`pssh` / `sinf` / `enc*` / WebM `ContentEncryption`) are skipped without copying their fragments into page memory.
- **Live Streams:** Live HLS and dynamic DASH (`type="dynamic"`) broadcasts can be captured via DVR mode (`Record live` / `Stop & Save`; segments are spooled to disk as they arrive) with an active `REC` toolbar badge indicator. The live cap is `512` MB, also on a disk spool, and the popup shows the cap that applied. If the assembled file can only be held in memory and the recording is larger than `512` MB, the raw recording is saved instead. A tab capture on disk is bounded to `80%` of the storage the browser grants, divided by the active captures; that storage is derived from the disk size, so the bound does not guarantee the download fits.
- **Memory Cap:** Offscreen stream assembly in memory is capped at `512` MB (`LIMITS.MAX_HLS_BUFFER_BYTES`) to protect browser tab stability.
- **Failing live segment:** a live segment that keeps failing is not skipped: after `LIVE_RECORD_MAX_FAILED_POLLS` consecutive failed polls the recording stops, the part recorded so far is saved, and the popup says why.
- **MSE hook detectability:** the MSE hook marks the page window with `__mediaHarvestMseHookInstalled` so that a re-injection after an add-on reload does not wrap `MediaSource` twice; the marker, like the wrapped methods, makes the extension detectable by the page.
- **Known limits:** live DASH records only the live-edge Period and stops, saving what was recorded, when a newer Period begins (without `Period@id` or `Period@start`, as soon as a second Period appears); WAV exports are refused when the decoded audio would exceed 1 GiB in memory (about 46 minutes of 48 kHz stereo); the clip window is not applied to fMP4; the page Referer is not yet extended to other hosts (segment and CDN hosts) for the Stream Saver and for direct downloads (the direct-download rule itself is anchored to the download URL and limited to its host, and in Chromium it does not reach the download made by the browser); a live HLS recording started while the playlist is empty fails: start it again; decode times are re-timed across periods for fMP4 only (standard download, whenever the muxed tracks span more than one period), and by the Stream Saver for static manifests, not for WebM or TS periods and not for live (dynamic) manifests or live recordings; in the Stream Saver, if one track of a video+audio download stops being re-timed, fragments the other track already wrote (for that period and possibly later ones) stay shifted, so video and audio can be out of sync over that span; live recordings stop at 512 MB, also on a disk spool: the browser storage estimate does not reflect free disk space, and a write that fails on a full disk would lose the recording; the batch queue lives in memory, so items not started yet are lost if the browser stops the background worker; the second attempt of a refused file holds the whole file in memory; in Chromium, another extension that watches downloads (a download manager for example) can erase file names when it was updated after Media Harvest: reload Media Harvest from the extensions page, or update or reinstall it when it comes from a store.

## Permissions

- `downloads` - Triggers and tracks file downloads (`chrome.downloads.download` / `.cancel` / `.onChanged` / `.search`), shows a downloaded file in its folder (`.show`), removes the refused entry after a successful second attempt (`.erase`), and gives our own files their name when the browser asks for it (`.onDeterminingFilename`, Chromium). The "Downloaded" badge compares the page with the last completed downloads of the browser, on this computer only.
- `webRequest` + `<all_urls>` - Observes media response headers (`Content-Type`, `Content-Length`, `Content-Range`) and main-frame navigations per tab.
- `activeTab` + `scripting` - Scans DOM media on demand when the popup opens.
- `storage` - Stores transient per-tab state in `chrome.storage.session`, filter/sort view state in `chrome.storage.local`, and user preferences in `chrome.storage.sync`.
- `offscreen` - Runs segment fetching, MediaRecorder tab capture, and MP4 muxing in an isolated MV3 offscreen document with Blob URL lifecycle management.
- `tabCapture` - Grants on-demand tab audio+video capture (`chrome.tabCapture.getMediaStreamId`) when the user activates **Capture tab** in the popup.
- `sidePanel` - Allows detaching the capture list into Chrome's persistent Side Panel alongside the active page.
- `declarativeNetRequest` - Applies temporary session `Referer` / `Origin` headers when downloading or inspecting Referer-protected CDN media.
- `nativeMessaging` - Communicates with the optional local `com.mediaharvest.companion` (`yt-dlp` + `ffmpeg`) host when installed.

## Architecture & Docs

- Detailed architecture and message contracts: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ([FR](docs/fr/ARCHITECTURE.md))
- Chrome Web Store submission & privacy guide: [docs/CHROME_WEB_STORE.md](docs/CHROME_WEB_STORE.md) ([FR](docs/fr/CHROME_WEB_STORE.md))
- Change history: [CHANGELOG.md](CHANGELOG.md)
- Directory overview:
  - `src/config/constants.js` - Media tables, limits, storage keys, settings defaults, and message types.
  - `src/shared/` - Pure ES modules (`media_classifier.js`, `fetch_utils.js`, `hls_parser.js`, `hls_crypto.js`, `dash_parser.js`, `stream_planner.js`, `stream_selector.js`, `fmp4_muxer.js`, `webm_muxer.js`, `mixed_mse_muxer.js`, `mse_animated_source.js`, `adts_transmuxer.js`, `ts_transmuxer.js`, `wav_encoder.js`, `mp4_duration.js`, `ogg_opus_muxer.js`, `animated_encoders.js`, `subtitle_utils.js`, `svg_utils.js`, `zip_builder.js`, `preview_matcher.js`, `settings.js`, `i18n.js`).
  - `src/background/` - Network capture, session state, badge updates, session-persisted DNR rules (`dnr_manager.js`), Native Messaging client (`companion_client.js`), download history (`download_history.js`), download tracking to the real end (`download_tracker.js`), file names kept beside other extensions (`download_names.js`), failures not shown yet (`tab_failures.js`), cross-tab sticker pack store (`sticker_pack_store.js`), resilient background batch queue (`batch_queue.js`), offscreen lifecycle, cancellation, stream saver handoff, and downloads.
  - `src/offscreen/` - Offscreen document (`offscreen.js`), OPFS disk spooler (`opfs_spool.js`), Tab Capture recorder (`tab_capture.js`), Web Audio/Opus transcoder (`audio_transcoder.js`), raster/SVG converter (`image_processor.js`), and animated GIF/WebP/APNG sticker converter (`animated_processor.js`).
  - `src/saver/` - Dedicated File System Access disk streamer (`stream_saver.html`, `stream_saver.js`) saving `>512` MB progressive/HLS/DASH streams straight to disk.
  - `src/content/` - On-demand DOM media scanner (`dom_scanner.js`), private `MessageChannel` MSE hook/bridge (`mse_hook.js`, `mse_bridge.js`), shared overlay helpers (`overlay_common.js`, `overlay_common.css`), and modular X/social/generic video overlays (`x_overlay.js`, `site_overlay.js`).
  - `src/popup/` - Modular extension popup UI (`popup.js`, `media_card.js`, `lightbox_controller.js`, `history_controller.js`, `pack_controller.js`, `preview_player.js`, `batch_runner.js`, `download_outcome.js`, `downloaded_index.js`, `popup_helpers.js`) with live preview, Lightbox Pro, cross-tab Sticker & GIF Pack drawer, debounced search and 40-card pagination, bounded inspection queue with retry, quality/audio/subtitle (VTT/SRT) selection, over-cap disk-save action, batch ZIP controls, cancellation, and progress reporting.
  - `src/options/` - Synced extension settings page (`options.html`, `options.css`, `options.js`).

## Installation in Chrome

Requires Chrome `116` or later.

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Open a page or post (for example on X), play or reload the video, then click the Media Harvest icon or inline post button.

## Firefox Build (Experimental)

The Firefox archive (`media-harvest-v<version>-firefox.zip`, Firefox `128` or later) is published with each release. Firefox has no `offscreen` API, so the Firefox build runs the work that Chrome does in its offscreen document (stream assembly, live recording, MSE export, conversions, audio export, animated exports, packs, and ZIP) inside its background page (`src/background/background.html`), which has a DOM. The build stays **experimental**: the archive is not signed by Mozilla. CI runs the headless Firefox end-to-end test (`npm run test:e2e:firefox -- --strict`) next to the Chromium one, on a pinned Firefox `161.0.1` downloaded from the official Mozilla archive and checked against its SHA-256, with Ubuntu's `libavcodec` installed so Firefox decodes H.264 (see [Firefox testing](docs/FIREFOX_TESTING.md)).

- **Works in-browser on Firefox:** media detection and preview, direct downloads, HLS/DASH stream downloads and live recording, MSE (MediaSource) captures, videos with a separate audio track, HLS subtitle tracks (VTT/SRT), image conversion and resizing (PNG/JPG, SVG symbols), audio export (`.m4a`, `.wav`, and `.opus` where WebCodecs `AudioEncoder` exists, `.wav` otherwise), GIF/WebP/APNG and sticker exports, Sticker & GIF Pack and ZIP batch exports, download history, settings, and the optional local companion. Pausing a download is not treated as a cancellation, and a paused assembled download can resume.
- **Not available on Firefox (no browser API):** **Capture tab** (no `tabCapture`: the popup shows a localized "Tab capture is unavailable" message), the Side Panel (button hidden), and the Stream Saver (`>512` MB straight to disk, no `showSaveFilePicker`: the button is hidden, regular downloads keep the `512` MB cap, and the companion still handles larger streams). A file the site refuses gets no second attempt.
- **Background lifetime:** Firefox unloads an idle background page after about `30` s. While a build runs, and until its download completes, the extension calls a cheap extension API every `20` s so Firefox keeps the page loaded (each such call resets the idle timer since Firefox `121`).
- **Install (temporary):** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and select the Firefox archive. The archive is not signed by Mozilla, so the add-on is removed when Firefox restarts.
- **Site access:** a signed install shows the host permissions in the install prompt since Firefox `127`. A temporary add-on got none on Firefox `147` but already had them on Firefox `161` (both measured in the headless run), and a user can revoke them at any time. Without them, content scripts (overlays, MSE capture) do not run and cross-origin media fetches fail, so the popup shows a warning banner with an **Allow access** button. Click it and accept the Firefox prompt. Firefox closes the popup when the prompt opens: reopen Media Harvest (the check runs at every open, and the banner is gone), then reload the page, because media loaded before the grant is not captured. Granting a single site ("Always allow on ...") keeps the banner until access to all websites is allowed. Fallback if the button fails: open `about:addons`, select Media Harvest, **Permissions**, and allow access to all websites. On Chrome the permission is granted at install, so the banner appears only if site access was withheld (for example "on click" in Chrome's site access menu).

## Tests, CI & Distribution

Zero external runtime or dev npm packages are required; syntax checking, deterministic packaging of the committed files (`HEAD`, Chromium and Firefox MV3), and tests use Node.js built-in `node --check`, `node:test`, and `node:assert/strict` (the suite in `tests/`, executed in CI on Node 22 via `.github/workflows/ci.yml` with tag-triggered releases via `.github/workflows/release.yml`), plus a headless Chromium/Edge MV3 E2E runner (`npm run test:e2e`) and a headless Firefox E2E runner (`npm run test:e2e:firefox`). CI runs both in strict mode, the Firefox one in its own `e2e-firefox` job on a pinned Firefox `161.0.1` (official Mozilla archive, SHA-256 checked) with `libavcodec` for H.264. The Chromium run also opens the real action popup (`chrome.action.openPopup()`) and clicks, on an MSE capture card, the GIF button, then **+ Pack** and the pack export; the Firefox run cannot open the toolbar popup, so it builds the GIF and **+ Pack** messages with the popup's own code, then exports the stored pack by message:

```powershell
npm run check
npm test
npm run test:e2e
npm run test:e2e:firefox
npm run test:coverage
npm run package
npm run package:firefox
```
