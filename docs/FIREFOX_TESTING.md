[Version française](fr/FIREFOX_TESTING.md)

# Media Harvest - Firefox Testing

The Firefox build runs the offscreen work inside its background page (see the README section "Firefox Build (Experimental)"). Two checks cover it: an automated headless smoke test and a short manual checklist for what the smoke test cannot reach.

## Automated smoke test

`npm run test:e2e:firefox` (`scripts/e2e_firefox.mjs`) packages the Firefox archive from the committed files (`HEAD`, like every package build) into a temporary folder, so commit before running it, starts a headless Firefox with a throwaway profile, installs the archive as a temporary add-on through WebDriver BiDi (`webExtension.install`, Firefox `138` or later), and sends runtime messages from an extension page:

| Case | Path exercised |
|---|---|
| Image conversion PNG -> JPG | `OFFSCREEN_CONVERT_IMAGE` (canvas) |
| HLS subtitle track -> SRT | `OFFSCREEN_BUILD_SUBTITLE_BLOB` (segment fetch and merge) |
| Audio export -> WAV | `OFFSCREEN_DECODE_WAV` (Web Audio) |
| Animated GIF export | `OFFSCREEN_CONVERT_ANIMATED` (canvas and GIF encoder) |
| ZIP batch | `OFFSCREEN_BUILD_ZIP_BLOB` |
| Tab capture | must fail with `TAB_CAPTURE_UNAVAILABLE` |

Each successful case must produce a non-empty file in the temporary download folder. The profile sets `extensions.background.idle.timeout` to the keep-alive ping period plus `5` s (`25000` ms), and the fixture server delays each subtitle segment by half the extension fetch timeout over enough segments that the build lasts about `60` s, so the background page survives only if each ping resets the idle timer. The check can fail: with an idle timeout below the ping period (`5000` ms), the same case failed with `Could not establish connection. Receiving end does not exist.`, which also shows that a pending `runtime.sendMessage` reply does not keep the page alive. Firefox never unloads a background page while DevTools inspects it, so a manual check with **Inspect** open cannot catch that failure.

- `FIREFOX_PATH` overrides the Firefox binary lookup.
- Without Firefox the script prints `SKIPPED` and exits `0`; `--strict` (or `CI_E2E_STRICT=1`) turns that into a failure.

## Manual checklist

Install the archive as described in the README, then:

- [ ] Open `about:addons`, select Media Harvest, **Permissions**, and turn on access to all websites (Firefox does not grant host permissions at install; without them, cross-origin media fetches fail).
- [ ] Do not open **Inspect** on the add-on during the checks.
- [ ] VOD HLS or DASH stream: download from the popup, the file plays with sound.
- [ ] Stream with a separate audio track: the merged file has both tracks.
- [ ] Live HLS stream: **Record**, wait more than `60` s, **Stop & Save**, the file plays.
- [ ] MSE-only player (no manifest captured): download the MSE entry, the file plays.
- [ ] Video to GIF and WhatsApp sticker export from a `.mp4` (uses `<video>` decoding in the background page).
- [ ] Sticker & GIF Pack export (`.zip` and `.wastickers`).
- [ ] **Capture tab** shows the localized "unavailable" message; no Stream Saver or Side Panel button is shown.
