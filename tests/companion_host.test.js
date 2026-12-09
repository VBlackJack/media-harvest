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

/**
 * Single rule for a missing Python runtime, the same as scripts/check_syntax.mjs: the test is
 * skipped locally and fails when the CI environment variable is set.
 * @param {import('node:test').TestContext} t
 */
function reportMissingPython(t) {
  if (process.env.CI) {
    assert.fail('Python 3 runtime not available on the CI runner; the companion host tests must not be skipped in CI');
  }
  t.skip('Python 3 runtime not available on test runner');
}

test('companion host validates URLs, sanitizes output stems, and handles Native Messaging framing', (t) => {
  const py = detectPythonCommand();
  if (!py) {
    reportMissingPython(t);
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
    reportMissingPython(t);
    return;
  }

  // The idle window opens when the child is spawned, so it must cover the start of the child
  // interpreter or the timeout fires before the progress line exists. Measured inside full
  // parallel runs, that start exceeded 0.4 s in 25 of 60 samples and 5 s in 2 of 60.
  const script = `
import io, importlib.util, shutil, sys
spec = importlib.util.spec_from_file_location('media_harvest_host', ${JSON.stringify(HOST_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

orig_which = shutil.which
orig_build = mod.build_ytdlp_command
shutil.which = lambda name: sys.executable if name == 'yt-dlp' else ''
mod.build_ytdlp_command = lambda ytdlp, ff, payload, out_dir: [
    sys.executable, '-u', '-c', 'import time; print("[download] 12.5%", flush=True); time.sleep(60)'
]
try:
    out_buf = io.BytesIO()
    mod.stream_download({'url': 'https://example.com/v', 'streamProgress': True}, stream=out_buf, timeout_seconds=5)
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

const TIMEOUT_TEST_PRELUDE = `
import io, importlib.util, os, shutil, sys, tempfile, time
from pathlib import Path
spec = importlib.util.spec_from_file_location('media_harvest_host', ${JSON.stringify(HOST_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

shutil.which = lambda name: sys.executable if name == 'yt-dlp' else ''
work_dir = Path(tempfile.mkdtemp(prefix='mh_timeout_test_'))
mod.resolve_output_dir = lambda base_dir=None: work_dir

def stub_child(code):
    mod.build_ytdlp_command = lambda ytdlp, ff, payload, out_dir: [sys.executable, '-u', '-c', code]

def run_stream(payload, **kwargs):
    out_buf = io.BytesIO()
    started = time.monotonic()
    mod.stream_download(dict(payload, streamProgress=True), stream=out_buf, **kwargs)
    elapsed = time.monotonic() - started
    out_buf.seek(0)
    msgs = []
    while True:
        m = mod.read_native_message(out_buf)
        if m is None:
            break
        msgs.append(m)
    return msgs, elapsed
`;

function runPythonTimeoutScenario(t, body, marker) {
  const py = detectPythonCommand();
  if (!py) {
    reportMissingPython(t);
    return;
  }
  const script = `${TIMEOUT_TEST_PRELUDE}
try:
${body.split('\n').map((line) => `    ${line}`).join('\n')}
    print(${JSON.stringify(marker)})
finally:
    shutil.rmtree(work_dir, ignore_errors=True)
`;
  const result = spawnSync(py[0], [...py[1], '-B', '-c', script], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.includes(marker), result.stdout);
}

test('companion host idle timeout is reset by output: a progressing child outlives the idle window', (t) => {
  // Gap between lines (0.25 s) < idle window (2.5 s) < total run (5 s). The window also covers the
  // start of the child interpreter, which can exceed one second on a loaded machine.
  runPythonTimeoutScenario(t, `
stub_child('import time\\nfor i in range(1, 21):\\n    print("[download] %d.0%%" % (i * 5), flush=True)\\n    time.sleep(0.25)')
msgs, elapsed = run_stream({'url': 'https://example.com/v'}, timeout_seconds=2.5, max_total_seconds=30)
assert msgs[-1]['event'] == 'done' and msgs[-1]['ok'] is True, msgs
assert elapsed > 2.5, elapsed
`, 'PY_IDLE_RESET_OK');
});

test('companion host idle timeout fires on a silent child and reports COMPANION_TIMEOUT', (t) => {
  runPythonTimeoutScenario(t, `
stub_child('import time; time.sleep(60)')
msgs, elapsed = run_stream({'url': 'https://example.com/v'}, timeout_seconds=0.6, max_total_seconds=30)
assert msgs[-1]['event'] == 'done' and msgs[-1]['ok'] is False and msgs[-1]['error'] == 'COMPANION_TIMEOUT', msgs
assert elapsed < 20, elapsed
`, 'PY_IDLE_SILENT_OK');
});

test('companion host streaming download survives bytes that are invalid for the output encoding', (t) => {
  // 0xFF is never valid UTF-8 and 0x81 is undefined in cp1252: a strict text-mode reader dies on
  // the first such line and the download then stalls until the idle timeout.
  runPythonTimeoutScenario(t, `
stub_child('import sys, time\\nsys.stdout.buffer.write(b"[download] 10.0% caf\\\\xff\\\\x81 title\\\\n")\\nsys.stdout.buffer.flush()\\ntime.sleep(0.3)\\nsys.stdout.buffer.write(b"[download] 100.0%\\\\n")\\nsys.stdout.buffer.flush()')
msgs, elapsed = run_stream({'url': 'https://example.com/v'}, timeout_seconds=8, max_total_seconds=30)
assert msgs[-1]['event'] == 'done' and msgs[-1]['ok'] is True, msgs
assert any(m.get('event') == 'progress' and m.get('percent') == 100 for m in msgs), msgs
assert elapsed < 7, elapsed
`, 'PY_INVALID_BYTES_OK');
});

test('companion host hard cap triggers even when the child keeps printing', (t) => {
  runPythonTimeoutScenario(t, `
stub_child('import time\\nwhile True:\\n    print("[download] 5.0%", flush=True)\\n    time.sleep(0.1)')
msgs, elapsed = run_stream({'url': 'https://example.com/v'}, timeout_seconds=30, max_total_seconds=1.0)
assert msgs[-1]['event'] == 'done' and msgs[-1]['ok'] is False and msgs[-1]['error'] == 'COMPANION_TIMEOUT', msgs
assert elapsed < 20, elapsed
`, 'PY_HARD_CAP_OK');
});

test('companion host removes only this download partial files after a timeout', (t) => {
  runPythonTimeoutScenario(t, `
stub_child('import time; time.sleep(60)')
mine = ['clip.f137.mp4.part', 'clip.mp4.ytdl', 'clip.f140.m4a.part-Frag3']
others = ['clip.mp4', 'clipper.mp4.part', 'other.mp4.part', 'notes.txt']
for name in mine + others:
    (work_dir / name).write_bytes(b'x')
msgs, elapsed = run_stream({'url': 'https://example.com/v', 'filename': 'clip.mp4'}, timeout_seconds=0.6, max_total_seconds=30)
assert msgs[-1]['error'] == 'COMPANION_TIMEOUT', msgs
remaining = sorted(p.name for p in work_dir.iterdir())
assert remaining == sorted(others), remaining
`, 'PY_PARTIAL_CLEANUP_OK');
});

test('companion host non-streaming download kills the whole process tree on timeout', (t) => {
  runPythonTimeoutScenario(t, `
marker = work_dir / 'grandchild_alive.txt'
grandchild = "import time\\nfor i in range(100):\\n    open(r'%s', 'a').write('x')\\n    time.sleep(0.2)" % marker
child = "import subprocess, sys, time\\nsubprocess.Popen([sys.executable, '-c', %r])\\ntime.sleep(60)" % grandchild
stub_child(child)
mod.DOWNLOAD_MAX_TOTAL_SECONDS = 4.0
started = time.monotonic()
response = mod.handle_message({'action': 'download', 'url': 'https://example.com/v'})
assert response == {'ok': False, 'error': 'COMPANION_TIMEOUT'}, response
assert time.monotonic() - started < 30
# The grandchild must have started and written before the kill, otherwise the test proves nothing.
assert marker.exists() and marker.stat().st_size > 0, 'grandchild never started'
time.sleep(0.5)
size_after_kill = marker.stat().st_size
time.sleep(1.0)
size_later = marker.stat().st_size
assert size_later == size_after_kill, (size_after_kill, size_later)
`, 'PY_NONSTREAM_TREE_OK');
});

test('companion host non-streaming download is killed by the idle timeout when the child is silent', (t) => {
  runPythonTimeoutScenario(t, `
stub_child('import time; time.sleep(60)')
mod.DOWNLOAD_IDLE_TIMEOUT_SECONDS = 0.6
mod.DOWNLOAD_MAX_TOTAL_SECONDS = 40
(work_dir / 'clip.f1.mp4.part').write_bytes(b'x')
(work_dir / 'keep.txt').write_bytes(b'x')
started = time.monotonic()
response = mod.handle_message({'action': 'download', 'url': 'https://example.com/v', 'filename': 'clip.mp4'})
assert response == {'ok': False, 'error': 'COMPANION_TIMEOUT'}, response
assert time.monotonic() - started < 20
assert sorted(p.name for p in work_dir.iterdir()) == ['keep.txt']
`, 'PY_NONSTREAM_IDLE_OK');
});

test('companion host non-streaming download outlives the idle window while the child keeps printing', (t) => {
  runPythonTimeoutScenario(t, `
stub_child('import time\\nfor i in range(15):\\n    print("line", i, flush=True)\\n    time.sleep(0.2)')
mod.DOWNLOAD_IDLE_TIMEOUT_SECONDS = 1.0
mod.DOWNLOAD_MAX_TOTAL_SECONDS = 40
started = time.monotonic()
response = mod.handle_message({'action': 'download', 'url': 'https://example.com/v'})
assert response == {'ok': True, 'outputDir': str(work_dir)}, response
assert time.monotonic() - started > 1.0
`, 'PY_NONSTREAM_PROGRESS_OK');
});

test('companion host builds the Signal sticker ffmpeg command with a transparent palettegen/paletteuse filter', (t) => {
  const py = detectPythonCommand();
  if (!py) {
    reportMissingPython(t);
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
    reportMissingPython(t);
    return;
  }

  const script = `
import importlib.util, os, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('media_harvest_host', ${JSON.stringify(HOST_SCRIPT)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

assert mod.HOST_VERSION == '1.3.2', mod.HOST_VERSION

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
