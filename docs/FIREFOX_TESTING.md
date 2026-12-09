[Version française](fr/FIREFOX_TESTING.md)

# Media Harvest - Firefox Testing

The Firefox build runs the offscreen work inside its background page (see the README section "Firefox Build (Experimental)"). An automated headless run covers every feature flow; a short manual checklist remains for what a headless run cannot judge (real sites, playback, the popup UI).

## Automated run

`npm run test:e2e:firefox` (`scripts/e2e_firefox.mjs`, cases in `scripts/e2e/firefox_flows.mjs`, shared flows in `scripts/e2e/flows.mjs`) packages the Firefox archive from the committed files (`HEAD`, like every package build) into a temporary folder, so commit before running it. It starts a headless Firefox with a throwaway profile, installs the archive as a temporary add-on through WebDriver BiDi (`webExtension.install`, Firefox `138` or later), and drives the background with runtime messages from an extension page. Every download case asserts the file Firefox wrote to the temporary download folder, not only the response; the tab capture and site access cases assert the API result. The run has `23` cases and took `84` s locally on Windows with Firefox `161.0.1`.

| Case | Path exercised | Output asserted |
|---|---|---|
| Image conversion PNG -> JPG | `OFFSCREEN_CONVERT_IMAGE` (canvas) | non-empty `.jpg` |
| HLS subtitle track -> SRT, about `60` s build | `OFFSCREEN_BUILD_SUBTITLE_BLOB`, event-page keep-alive | non-empty `.srt` |
| Audio export -> WAV | `OFFSCREEN_DECODE_WAV` (Web Audio) | non-empty `.wav` |
| Animated GIF from a PNG | `OFFSCREEN_CONVERT_ANIMATED` | non-empty `.gif` |
| ZIP batch | `OFFSCREEN_BUILD_ZIP_BLOB` | non-empty `.zip` |
| Tab capture | no `tabCapture` | `TAB_CAPTURE_UNAVAILABLE` |
| Site access grant | `permissions.remove`, then a real click on the popup **Allow access** button (`permissions.request`) | banner shown before and hidden after, granted (`permissions.contains`), the fixture tab URL visible to `tabs.query`; content script injection is proven by the MSE case |
| MSE capture -> GIF (fMP4 H.264) | synthetic H.264 Baseline clip (all I_PCM macroblocks, built by `scripts/e2e/h264_fmp4.mjs`, no encoder) fed to a `MediaSource` `SourceBuffer`, then `EXPORT_ANIMATED_MEDIA` with the listed item | animated GIF89a with at least `3` distinct frames; the MSE type used must be exactly `video/mp4; codecs="avc1.42E01E"` |
| Direct MP4, HLS VOD (fMP4), ZIP | shared flows from the Chromium run | exact bytes, box structure, ZIP entries and CRCs |
| Referer on a segment host (`referer-scope`) | download started with no prior inspection of an HLS stream whose segment host is named only by the media playlist, on a second loopback address behind a server that answers `403` without the right Referer | exact bytes, at least one request on the second host, every request carried the Referer; proves the Firefox initiator host and the rule rewrite (skipped with a note when `127.0.0.2` cannot be bound) |
| Live HLS: refused without Record, **Record** then **Stop & Save**, stream that ends by itself | `OFFSCREEN_RECORD_HLS_LIVE`, OPFS live spool | growing byte count while live, spool file, contiguous segments, exact bytes, spool cleaned up |
| MSE capture | MAIN-world hook -> content bridge -> background bridge listener | WebM output from a `MediaSource` fed with a clip recorded in the browser |
| MSE capture -> GIF (WebM) | `EXPORT_ANIMATED_MEDIA` with the listed MSE item: video-only export, in-process staging, trim and conversion | GIF89a with several frames and a non-zero size |
| Separate video and audio tracks | progressive mux | merged file with a video and an audio track, each carrying media blocks |
| Video -> GIF and WhatsApp sticker | `<video>` decoding in the background page, GIF and WebP encoders | GIF89a with several frames; RIFF/WEBP with `ANIM` and `ANMF` chunks |
| Sticker & GIF Pack (`.zip` and `.wastickers`) | `OFFSCREEN_BUILD_STICKER_PACK` | entries, tray icon, metadata files, CRCs |
| Sticker & GIF Pack with an MSE capture (GIF) | a PNG then the listed WebM MSE item (added with the popup builder `buildStickerPackItem`) in the stored pack, exported with `EXPORT_STICKER_PACK`: per-item staging and `packPrepare` conversion in the background page | two GIF entries and `pack_info.json` with `stickerCount` `2` (so no failed item), CRCs, the MSE sticker an animated GIF with at least `3` distinct frames |

The video and audio clips are recorded inside headless Firefox (canvas and oscillator through `MediaRecorder`), uploaded to the local fixture server, then served back to the extension; Firefox's `MediaRecorder` cannot produce MP4, so the MP4 variants of the separate-track merge are covered by the unit tests only. The H.264 clip of the fMP4 MSE to GIF case is not recorded: `scripts/e2e/h264_fmp4.mjs` writes it byte by byte (a moving bar on a gradient, `64x64`, `30` frames), so it needs neither an encoder nor an npm package.

The fMP4 H.264 case reports `SKIPPED` only when `MediaSource` accepts none of the `avc1` candidate types, with the `isTypeSupported` and `canPlayType` results. If `MediaSource` accepts another `avc1` profile but not exactly `video/mp4; codecs="avc1.42E01E"`, the case fails: the type fed to the `SourceBuffer` must be the clip's own type. Locally a `SKIPPED` case still exits `0`; in strict mode, as in CI, it fails, and CI installs `libavcodec` so that Firefox decodes it. This deliberately differs from the Chromium fMP4 flow, which stays `SKIPPED` even in strict mode.

The profile sets `extensions.background.idle.timeout` to the keep-alive ping period plus `5` s (`25000` ms), and the fixture server delays each subtitle segment by half the extension fetch timeout over enough segments that the build lasts about `60` s, so the background page survives only if each ping resets the idle timer. The check can fail: with an idle timeout below the ping period (`5000` ms), the same case failed with `Could not establish connection. Receiving end does not exist.`, which also shows that a pending `runtime.sendMessage` reply does not keep the page alive. Firefox never unloads a background page while DevTools inspects it, so a manual check with **Inspect** open cannot catch that failure.

Firefox-specific harness details: Firefox is started with `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` (otherwise BiDi refuses to open `moz-extension://` pages), and the site access grant uses `extensions.webextOptionalPermissionPrompts` set to `false` plus a real click through `input.performActions` (`userActivation` on `script.callFunction` is not accepted by `permissions.request`).

The site access case first revokes `<all_urls>` with `permissions.remove` (on Firefox `161` the temporary add-on already has it at install), opens `popup.html` in a tab, checks that the banner is visible, clicks **Allow access** at the button's position, waits until `permissions.contains` is true and the banner is hidden, then checks that `tabs.query({})` returns a tab whose URL is exactly the fixture page (a `{ url }` query with the fixture URL found nothing: the URL carries a port, which a match pattern does not accept); the extended cases run on that grant. `npm run test:e2e` (Chromium, which loads the repository folder as it is) asserts the opposite: the banner stays hidden.

- `FIREFOX_PATH` overrides the Firefox binary lookup.
- `E2E_FIREFOX_SKIP_SMOKE=1` skips the first six cases (including the slow subtitle build) while iterating.
- `E2E_FIREFOX_TIMEOUT_MS` overrides the run watchdog (positive integer in ms, default `300000`, that is `300` s). On expiry the run fails, the BiDi connection is closed and Firefox is killed.
- `MOZ_LOG` is passed to Firefox as is when set; otherwise the runner logs the media decoder modules, so a decoding failure reaches the output.

Outside strict mode, a missing Firefox binary prints `SKIPPED` and exits `0`, a skipped case prints `SKIPPED` without failing the run, and a case that never ran is listed as `NOT RUN`. Strict mode (`--strict` or `CI_E2E_STRICT=1`) must not shrink coverage:

- a missing Firefox binary is a failure;
- a `SKIPPED` case is a failure;
- `E2E_FIREFOX_SKIP_SMOKE=1` together with `--strict` is an error;
- every expected case (the six smoke cases plus the extended cases) must report a result: a case that never ran is a failure.

A failed case always fails the run. Robustness of the runner:

- Firefox stdout and stderr are kept in a bounded buffer (the last `200` lines) and printed only when the run fails.
- If Firefox exits mid-run, the run fails at once instead of waiting for a timeout; BiDi commands sent after the connection closed fail immediately.
- Once the run is aborted (watchdog expiry or Firefox exit mid-run), no further case starts and page waits stop at once; the remaining cases are reported as not run.
- No case is retried.

## Continuous integration

The `e2e-firefox` job of `.github/workflows/ci.yml` runs in parallel with the main `test` job on every push to `main` and every pull request, on an `ubuntu-24.04` runner pinned together with the `libavcodec60` package, which exists only on Ubuntu 24.04. It downloads Firefox `161.0.1` from the official Mozilla archive (`archive.mozilla.org`), checks the archive against its pinned SHA-256, installs `libavcodec60` from Ubuntu (the Mozilla build decodes H.264 only through the system FFmpeg libraries), then runs `npm run test:e2e:firefox -- --strict`. Because the runner has no sound device, the job also starts a PulseAudio daemon with a null sink before the run: the in-browser audio recording needs a running `AudioContext`.

## Manual checklist

What the automated run cannot judge. Install the archive as described in the README, then:

- [ ] Open the popup on a web page: the warning banner ("Media Harvest cannot access websites yet...") and the **Allow access** button are shown. If access is already granted (a temporary add-on on Firefox `161` already has it), revoke it first from the Extensions menu or `about:addons` to see the banner.
- [ ] Click **Allow access** and accept the Firefox prompt: the popup closes.
- [ ] Reopen the popup: the banner is gone.
- [ ] Reload the page: its media is detected (media loaded before the grant is not captured).
- [ ] Fallback if the button fails: open `about:addons`, select Media Harvest, **Permissions**, and turn on access to all websites.
- [ ] Do not open **Inspect** on the add-on during the checks.
- [ ] On a real site, download a stream and a live recording, and check that the files play with sound.
- [ ] On a real site whose player feeds separate fMP4 video and audio `SourceBuffer`s, run an MSE capture and check that the file plays with sound (the automated MSE case uses a single WebM track).
- [ ] On the same kind of site (fMP4 `SourceBuffer`s), export the capture as a GIF from the overlay and check that the GIF follows the video for the preset length instead of freezing on one frame (the synthetic single-track H.264 fMP4 case is automated in Firefox too; what stays manual is a real site with separate fMP4 video and audio `SourceBuffer`s: a real encoder, ABR switches, audio).
- [ ] On a page with an MSE capture, click the GIF button of its card in the popup and check the GIF, then click **+ Pack**, open the pack drawer and export the pack. The automated run cannot open the toolbar popup (it is not a WebDriver BiDi browsing context): it builds the GIF and **+ Pack** messages with the popup's own code, then exports the stored pack by message. The Chromium run clicks the real popup.
- [ ] Open the popup: no **Stream >512 MB to disk** or Side Panel button is shown, and **Capture tab** shows the localized "unavailable" message.
