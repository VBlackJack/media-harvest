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

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOST_SCRIPT = path.join(ROOT, 'companion', 'media_harvest_host.py');

function detectPythonCommand() {
  for (const candidate of [['python3', []], ['python', []], ['py', ['-3']]]) {
    const res = spawnSync(candidate[0], [...candidate[1], '--version'], { encoding: 'utf8' });
    if (res.status === 0) {
      return candidate;
    }
  }
  return null;
}

test('companion host validates URLs, sanitizes output stems, and handles Native Messaging framing', (t) => {
  const py = detectPythonCommand();
  if (!py) {
    t.skip('Python 3 runtime not available on test runner');
    return;
  }

  const script = `
import io, importlib.util, json, struct
spec = importlib.util.spec_from_file_location('media_harvest_host', ${JSON.stringify(HOST_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.is_valid_http_url('https://example.com/watch?v=1') is True
assert mod.is_valid_http_url('file:///etc/passwd') is False
assert mod.is_valid_http_url('javascript:alert(1)') is False

assert mod.sanitize_output_stem('../../bad:name?.mp4') == 'bad_name'
assert '%' not in mod.sanitize_output_stem('video_%(id)s_100%.mp4')
assert mod.sanitize_output_stem('CON.mp4') == '_CON'
assert mod.sanitize_output_stem('nul.webm') == '_nul'
cmd = mod.build_ytdlp_command('C:\\\\tools\\\\yt-dlp.exe', '', {
    'url': 'https://example.com/v',
    'referer': 'https://example.com/',
    'filename': 'My Clip.mp4',
    'quality': 'best',
    'cookiesBrowser': 'chrome',
    'streamProgress': True
}, 'C:\\\\Downloads\\\\MediaHarvest')
assert cmd[0] == 'C:\\\\tools\\\\yt-dlp.exe'
assert '--referer' in cmd and 'https://example.com/' in cmd
assert '--cookies-from-browser' in cmd and 'chrome' in cmd
assert '--newline' in cmd
assert cmd[-2:] == ['--', 'https://example.com/v']

cmd_unsafe = mod.build_ytdlp_command('C:\\\\tools\\\\yt-dlp.exe', '', {
    'url': 'https://example.com/v',
    'cookiesBrowser': 'evil;rm -rf'
}, 'C:\\\\Downloads\\\\MediaHarvest')
assert '--cookies-from-browser' not in cmd_unsafe

cmd_audio = mod.build_ytdlp_command('C:\\\\tools\\\\yt-dlp.exe', '', {
    'url': 'https://example.com/v',
    'audioOnly': True,
    'audioFormat': 'mp3'
}, 'C:\\\\Downloads\\\\MediaHarvest')
assert '--extract-audio' in cmd_audio
assert '--audio-format' in cmd_audio and 'mp3' in cmd_audio
assert 'bestaudio/best' in cmd_audio

cmd_audio_invalid = mod.build_ytdlp_command('C:\\\\tools\\\\yt-dlp.exe', '', {
    'url': 'https://example.com/v',
    'audioOnly': True,
    'audioFormat': 'exe'
}, 'C:\\\\Downloads\\\\MediaHarvest')
assert 'mp3' in cmd_audio_invalid and 'exe' not in cmd_audio_invalid

buf = io.BytesIO()
mod.write_native_message({'ok': True, 'hostVersion': mod.HOST_VERSION}, buf)
buf.seek(0)
decoded = mod.read_native_message(buf)
assert decoded == {'ok': True, 'hostVersion': mod.HOST_VERSION}

ff_gif = mod.build_ffmpeg_animated_command('ffmpeg', 'in.mp4', 'out.gif', 'gif')
assert 'palettegen=stats_mode=diff' in ' '.join(ff_gif)
ff_wa = mod.build_ffmpeg_animated_command('ffmpeg', 'in.mp4', 'out.webp', 'whatsapp_sticker', fps=12, quality=55)
assert 'libwebp' in ff_wa and '512:512' in ' '.join(ff_wa) and '55' in ff_wa
ff_sig = mod.build_ffmpeg_animated_command('ffmpeg', 'in.mp4', 'out.png', 'signal_sticker', fps=10, inner_size=480)
assert 'apng' in ff_sig and '-t' in ff_sig and '3' in ff_sig and '480:480' in ' '.join(ff_sig)
ff_cover = mod.build_ffmpeg_animated_command(
    'ffmpeg', 'in.mp4', 'out.webp', 'whatsapp_sticker', fit_mode='cover', start_sec=4.5, duration_sec=2.5
)
assert '-ss' in ff_cover and '4.5' in ff_cover and '2.5' in ff_cover and 'crop=512:512' in ' '.join(ff_cover)
try:
    mod.build_ffmpeg_animated_command('ffmpeg', 'in.mp4', 'out.bin', 'bad_preset')
    raise AssertionError('Expected ValueError')
except ValueError as exc:
    assert str(exc) == 'INVALID_PRESET'
print('PY_COMPANION_OK')
`;

  const result = spawnSync(py[0], [...py[1], '-B', '-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.includes('PY_COMPANION_OK'));
});

test('companion host stream_download enforces wall-clock timeout and cleans up hanging child process', (t) => {
  const py = detectPythonCommand();
  if (!py) {
    t.skip('Python 3 runtime not available on test runner');
    return;
  }

  const script = `
import io, importlib.util, shutil, sys
spec = importlib.util.spec_from_file_location('media_harvest_host', ${JSON.stringify(HOST_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

orig_which = shutil.which
orig_build = mod.build_ytdlp_command
shutil.which = lambda name: sys.executable if name == 'yt-dlp' else ''
mod.build_ytdlp_command = lambda ytdlp, ff, payload, out_dir: [
    sys.executable, '-u', '-c', 'import time; print("[download] 12.5%", flush=True); time.sleep(30)'
]
try:
    out_buf = io.BytesIO()
    mod.stream_download({'url': 'https://example.com/v', 'streamProgress': True}, stream=out_buf, timeout_seconds=0.4)
    out_buf.seek(0)
    msgs = []
    while True:
        m = mod.read_native_message(out_buf)
        if m is None:
            break
        msgs.append(m)
    assert any(m.get('event') == 'progress' and m.get('percent') == 12 for m in msgs), msgs
    assert msgs[-1]['event'] == 'done' and msgs[-1]['ok'] is False and msgs[-1]['error'] == 'COMPANION_TIMEOUT', msgs
    print('PY_TIMEOUT_OK')
finally:
    shutil.which = orig_which
    mod.build_ytdlp_command = orig_build
`;

  const result = spawnSync(py[0], [...py[1], '-B', '-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.includes('PY_TIMEOUT_OK'));
});

test('companion host builds the Signal sticker ffmpeg command with a transparent palettegen/paletteuse filter', (t) => {
  const py = detectPythonCommand();
  if (!py) {
    t.skip('Python 3 runtime not available on test runner');
    return;
  }

  const script = `
import importlib.util
spec = importlib.util.spec_from_file_location('media_harvest_host', ${JSON.stringify(HOST_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

cmd = mod.build_ffmpeg_animated_command('ffmpeg', 'in.mp4', 'out.png', 'signal_sticker')
vf = cmd[cmd.index('-vf') + 1]
assert 'palettegen=stats_mode=diff:reserve_transparent=on' in vf, vf
assert 'paletteuse=dither=bayer:bayer_scale=3' in vf, vf
assert 'split[s0][s1]' in vf, vf
assert cmd[cmd.index('-f') + 1] == 'apng', cmd
assert cmd[-1] == 'out.png', cmd
gif_cmd = mod.build_ffmpeg_animated_command('ffmpeg', 'in.mp4', 'out.gif', 'gif')
gif_vf = gif_cmd[gif_cmd.index('-vf') + 1]
assert 'reserve_transparent' not in gif_vf, gif_vf
print('PY_SIGNAL_FILTER_OK')
`;

  const result = spawnSync(py[0], [...py[1], '-B', '-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.includes('PY_SIGNAL_FILTER_OK'));
});

test('companion host resolves the Downloads root from XDG user-dirs with safe fallbacks', (t) => {
  const py = detectPythonCommand();
  if (!py) {
    t.skip('Python 3 runtime not available on test runner');
    return;
  }

  const script = `
import importlib.util, os, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('media_harvest_host', ${JSON.stringify(HOST_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.HOST_VERSION == '1.3.0', mod.HOST_VERSION

with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp) / 'home'
    config = Path(tmp) / 'config'
    custom = home / 'Telechargements'
    custom.mkdir(parents=True)
    config.mkdir()
    dirs_file = config / 'user-dirs.dirs'
    env = {'XDG_CONFIG_HOME': str(config)}

    def resolve(content, environment=env, platform='linux'):
        if content is None:
            if dirs_file.exists():
                dirs_file.unlink()
        else:
            dirs_file.write_text(content, encoding='utf-8')
        return mod.resolve_downloads_root(platform=platform, env=environment, home=home)

    default = home / 'Downloads'
    assert resolve('XDG_DOWNLOAD_DIR="$HOME/Telechargements"\\n') == custom
    assert resolve('XDG_DOWNLOAD_DIR="\${HOME}/Telechargements"\\n') == custom
    assert resolve('XDG_DOWNLOAD_DIR="' + str(custom) + '"\\n') == custom
    assert resolve('XDG_DOWNLOAD_DIR="$HOME/"\\n') == default
    assert resolve('XDG_DOWNLOAD_DIR="$HOME"\\n') == default
    assert resolve('XDG_DOWNLOAD_DIR="Downloads"\\n') == default
    assert resolve('XDG_DOWNLOAD_DIR="$HOME/Missing"\\n') == default
    assert resolve('XDG_MUSIC_DIR="$HOME/Music"\\n') == default
    assert resolve(None) == default
    assert resolve('XDG_DOWNLOAD_DIR="$HOME/Telechargements"\\n', platform='darwin') == default

    # Without XDG_CONFIG_HOME the file is read from <home>/.config
    (home / '.config').mkdir()
    (home / '.config' / 'user-dirs.dirs').write_text('XDG_DOWNLOAD_DIR="$HOME/Telechargements"\\n', encoding='utf-8')
    assert mod.resolve_downloads_root(platform='linux', env={}, home=home) == custom

    # resolve_output_dir keeps the explicit base_dir override
    explicit = Path(tmp) / 'explicit'
    assert mod.resolve_output_dir(explicit) == explicit and explicit.is_dir()
print('PY_DOWNLOADS_ROOT_OK')
`;

  const result = spawnSync(py[0], [...py[1], '-B', '-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.includes('PY_DOWNLOADS_ROOT_OK'));
});

test('batch launcher propagates the interpreter exit code outside any parenthesised block', () => {
  const lines = fs
    .readFileSync(path.join(ROOT, 'companion', 'media_harvest_host.bat'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => !/^\s*rem\b/i.test(line));
  let depth = 0;
  for (const line of lines) {
    if (depth > 0) {
      assert.ok(!/%errorlevel%/i.test(line), `errorlevel expanded inside a block: ${line}`);
    }
    depth += (line.match(/\(/g) || []).length - (line.match(/\)/g) || []).length;
    depth = Math.max(depth, 0);
  }
  const invocations = lines
    .map((line, idx) => ({ line, idx }))
    .filter(({ line }) => /media_harvest_host\.py/.test(line));
  assert.equal(invocations.length, 2);
  for (const { line, idx } of invocations) {
    assert.match(line, / -B /);
    assert.match(lines[idx + 1].trim(), /^exit \/b %errorlevel%$/i);
  }
});
