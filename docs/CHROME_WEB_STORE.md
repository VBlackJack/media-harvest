[Version française](fr/CHROME_WEB_STORE.md)

# Chrome Web Store Submission Guide (`v1.12.1`)

## Build & Package

1. Generate the clean release archive and SHA-256 digest:
   ```powershell
   npm run check
   npm test
   npm run test:e2e
   npm run package
   ```
   The archive is built from the files committed in `HEAD` (read through git, so untracked files, uncommitted edits and local line endings do not change it); commit first, then package.
2. Upload `dist/media-harvest-v1.12.1.zip` in the Chrome Web Store Developer Dashboard (**Package** -> **Upload new package**).

## Store Listing Copy

- **Extension Name:** Media Harvest
- **Summary (132 chars max):** Detect, preview, and download videos, non-DRM HLS/DASH streams, SVG palettes, subtitles, images, and audio cleanly in Chrome.
- **Category:** Productivity (or Developer Tools)
- **Languages:** English (`en`), French (`fr`)

### Detailed Description (English)

Media Harvest is a Manifest V3 browser utility for inspecting and saving media assets on the active web page without ads, telemetry, or external SaaS dependencies:

- **Video & Stream Capture:** Detects MP4, WebM, non-DRM HLS (`.m3u8`), and static/live DASH (`.mpd`) streams in popup or Chrome Side Panel, with variant resolution/bitrate selection, `AES-128` decryption, live DVR recording, and bounded `512` MB offscreen fMP4/MPEG-TS muxing.
- **Oversized (>512 MB) Direct Disk Saver:** Streams large progressive HTTP videos and HLS/DASH playlists (with incremental MPEG-TS to MP4 transmuxing) straight to disk via the browser File System Access API.
- **Browser Audio Extraction:** Extracts audio tracks in-browser as stream-copied AAC `.m4a`, WebCodecs compact Ogg/Opus `.opus`, or decoded 16-bit PCM `.wav`.
- **Image, SVG & Lightbox Pro:** Inspects `<img>`, `<picture>`, `srcset`, open Shadow DOM, `<canvas>`, inline `<svg>`, and external `.svg#symbol` sprites. Includes orientation filters (`landscape`/`portrait`/`square`), raster downscaling (`512` - `3840` px), SVG color palette extraction with live recoloring and `currentColor` conversion, WebP/AVIF/SVG conversion to PNG/JPG, and selective DEFLATE `.zip` batch export.
- **Animated GIF & Sticker Packs:** Exports videos, HLS/DASH streams, GIFs, and images as looping GIF89a (adaptive median-cut palette), WhatsApp animated WebP stickers (`512x512`, `<=500 KB`), or Signal APNG stickers (`512x512`, `<=300 KB`), with clip trimming, square crop/contain framing, and a cross-tab Sticker Pack drawer exporting `.zip` or importable `.wastickers` archives.
- **Subtitles & Inline Buttons:** Captures `.vtt`, `.srt`, `.ttml`, `.ass`, and HLS subtitle tracks with one-click `.srt` conversion; provides live-toggleable download buttons on X/Twitter, major social and GIF platforms (including Giphy and Tenor without login), and generic HTML5 `<video>` players with per-domain exclusions, plus active tab `REC` recording via `chrome.tabCapture` and resilient background batch downloads.
- **Optional Local Companion:** Supports a local Native Messaging host (`companion/`) delegating to user-installed `yt-dlp` and `ffmpeg` cleanly.

## Privacy Policy & Data Handling

- **Zero Telemetry / Zero External Servers:** Media Harvest collects, stores, and transmits no analytics, browsing history, crash telemetry, or usage data to any developer-controlled server.
- **Local Storage Only:** Transient media URLs remain in `chrome.storage.session`; popup filter/view preferences, recent download history, and cross-tab sticker pack items use `chrome.storage.local`; extension settings sync exclusively through the user's Chrome Sync profile (`chrome.storage.sync`).
- **Browser download list:** to show the "Downloaded" badge, the popup compares the media of the page with the last `1000` completed downloads of the browser. The comparison stays on the computer, and the list is neither copied nor sent. Downloads of private windows are never reported: only the numeric ids of the last ones are kept, without any address or name.
- **Cookies (opt-in, off by default):** the extension reads no cookies itself. When the user turns the option on, it sends the local companion only the browser's name, and `yt-dlp` then reads that browser's whole cookie store (`--cookies-from-browser`) for companion downloads. `yt-dlp` runs on the user's computer and sends a site only that site's own cookies.

## Permission Justifications

| Permission | Reviewer Justification |
|---|---|
| `downloads` | Triggers user-initiated media, subtitle, converted image, animated sticker, and ZIP downloads (`chrome.downloads.download`), cancels in-progress downloads on request, follows each download to its real end to report failures and revoke temporary offscreen Blob URLs, shows a saved file in its folder on request, removes the refused entry from the list after a successful second attempt, reads the last completed downloads to mark files already saved, and answers `onDeterminingFilename` for the extension's own downloads only, so that they keep their file name. |
| `webRequest` + `<all_urls>` | Passively observes HTTP media response headers (`Content-Type`, `Content-Length`) across tabs so video, audio, HLS, DASH, and subtitle URLs discovered during playback are listed cleanly in the popup for the active tab. |
| `activeTab` + `scripting` | Injects the read-only `dom_scanner.js` script on demand across frames of the active tab only when the user opens the extension UI (while declarative `mse_hook.js` / `mse_bridge.js` content scripts passively observe `MediaSource` buffers when MSE capture is enabled). |
| `storage` | Persists per-tab detected media transiently (`session`), popup filter/sort UI state, recent download history, and sticker pack items (`local`), and user settings (`sync`). |
| `offscreen` | Hosts an isolated MV3 offscreen document (`src/offscreen/offscreen.html`) for Web Audio decoding, WebCodecs Opus encoding, Canvas image/SVG conversion, ZIP generation, `MediaRecorder` tab capture, and MP4 transmuxing. |
| `tabCapture` | Captures video and audio of the currently focused tab via `chrome.tabCapture.getMediaStreamId` strictly when the user clicks **Capture tab**. |
| `sidePanel` | Allows docking the Media Harvest panel persistently next to the active web page in Chrome's Side Panel. |
| `declarativeNetRequest` | Installs short-lived session rules scoped solely to user-initiated inspection/download requests that require matching `Referer` / `Origin` headers on strict CDNs, cleaning them up immediately afterward. |
| `nativeMessaging` | Optional bridge to the user-installed `com.mediaharvest.companion` local `yt-dlp` + `ffmpeg` host. The popup (or Side Panel) and the options page ping it each time they open, only to know whether it is installed and which versions it reports. A URL is sent to it only on an explicit download action. |
| Content scripts on `<all_urls>` | `mse_hook.js` (page world) and `mse_bridge.js` run in every frame of every page from document start: while MSE capture is enabled (default), the hook keeps a copy in page memory of the non-DRM media bytes the page's player appends to `MediaSource` (encrypted ISO BMFF `pssh`/`sinf`/`enc*` and WebM `ContentEncryption` tracks are skipped without copying). `overlay_common.js` with `site_overlay.js` add a `pointer-events`-isolated download button (without altering host `position`, and skipping `0x0` and EME DRM videos) to the top frame of every site except X/Twitter, where `x_overlay.js` does it. |
