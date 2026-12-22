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

shutil.which = lambda name, *args, **kwargs: sys.executable if name == 'yt-dlp' else ''
work_dir = Path(tempfile.mkdtemp(prefix='mh_timeout_test_'))
mod.resolve_output_dir = lambda base_dir=None: work_dir

# Child code appended to a stub that must succeed: a download without a file is a failure.
WRITE_FILE = "\\nimport os, sys\\nopen(os.path.join(sys.argv[1], 'clip.mp4'), 'wb').write(b'x')"

def stub_child(code):
    # The child receives the folder yt-dlp would write into as argv[1].
    mod.build_ytdlp_command = lambda ytdlp, ff, payload, out_dir: [sys.executable, '-u', '-c', code, str(out_dir)]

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
stub_child('import time\\nfor i in range(1, 21):\\n    print("[download] %d.0%%" % (i * 5), flush=True)\\n    time.sleep(0.25)' + WRITE_FILE)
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
stub_child('import sys, time\\nsys.stdout.buffer.write(b"[download] 10.0% caf\\\\xff\\\\x81 title\\\\n")\\nsys.stdout.buffer.flush()\\ntime.sleep(0.3)\\nsys.stdout.buffer.write(b"[download] 100.0%\\\\n")\\nsys.stdout.buffer.flush()' + WRITE_FILE)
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
stub_child('import time\\nfor i in range(15):\\n    print("line", i, flush=True)\\n    time.sleep(0.2)' + WRITE_FILE)
mod.DOWNLOAD_IDLE_TIMEOUT_SECONDS = 1.0
mod.DOWNLOAD_MAX_TOTAL_SECONDS = 40
started = time.monotonic()
response = mod.handle_message({'action': 'download', 'url': 'https://example.com/v'})
assert response == {'ok': True, 'outputDir': str(work_dir), 'outputFile': str(work_dir / 'clip.mp4')}, response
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

assert mod.HOST_VERSION == '1.4.0', mod.HOST_VERSION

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

// A child that writes the files yt-dlp would write for the real output template of the command.
const STAGING_STUBS = `
import json
real_build = mod.build_ytdlp_command

def stub_files(files, tail=''):
    code = ('import json, sys, time\\n'
            'for ext, size in json.loads(sys.argv[2]):\\n'
            '    with open(sys.argv[1].replace("%(ext)s", ext), "wb") as handle:\\n'
            '        handle.write(b"x" * size)\\n') + tail
    def build(ytdlp, ff, payload, out_dir):
        cmd = real_build(ytdlp, ff, payload, out_dir)
        template = cmd[cmd.index('-o') + 1].replace('%(title).100B', 'Some_title')
        return [sys.executable, '-u', '-c', code, template, json.dumps(files)]
    mod.build_ytdlp_command = build

def listing():
    return sorted(p.name for p in work_dir.iterdir())

def sizes():
    return {p.name: p.stat().st_size for p in work_dir.iterdir() if p.is_file()}

def one_shot(filename='name.mp4'):
    return mod.handle_message({'action': 'download', 'url': 'https://example.com/v', 'filename': filename})

def streamed(filename='name.mp4'):
    return run_stream({'url': 'https://example.com/v', 'filename': filename}, timeout_seconds=30)[0][-1]
`;

function runStagingScenario(t, body, marker) {
  runPythonTimeoutScenario(t, `${STAGING_STUBS}${body}`, marker);
}

test('companion host keeps both files when two downloads share a stem', (t) => {
  runStagingScenario(t, `
for size, run, expected in ((1, one_shot, 'name.mp4'), (2, streamed, 'name_1.mp4'), (3, one_shot, 'name_2.mp4')):
    stub_files([['mp4', size]])
    response = run()
    assert response['ok'] is True, response
    assert response['outputFile'] == str(work_dir / expected), response
assert sizes() == {'name.mp4': 1, 'name_1.mp4': 2, 'name_2.mp4': 3}, sizes()
assert listing() == ['name.mp4', 'name_1.mp4', 'name_2.mp4'], listing()
`, 'PY_SAME_STEM_OK');
});

test('companion host moves every finished file of a job under one free stem', (t) => {
  runStagingScenario(t, `
# name.mp4 is not a target of this job; name.f140.m4a is, so the whole group moves to name_1.
(work_dir / 'name.mp4').write_bytes(b'old')
job = [['f137.mp4', 9], ['f140.m4a', 4], ['en.vtt', 2], ['f137.mp4.part', 1], ['mp4.ytdl', 1], ['f1.mp4.part-Frag2', 1]]
stub_files(job)
response = one_shot()
assert response['outputFile'] == str(work_dir / 'name.f137.mp4'), response
assert listing() == ['name.en.vtt', 'name.f137.mp4', 'name.f140.m4a', 'name.mp4'], listing()
stub_files(job)
response = streamed()
assert response['outputFile'] == str(work_dir / 'name_1.f137.mp4'), response
assert listing() == ['name.en.vtt', 'name.f137.mp4', 'name.f140.m4a', 'name.mp4',
                     'name_1.en.vtt', 'name_1.f137.mp4', 'name_1.f140.m4a'], listing()
assert (work_dir / 'name.mp4').read_bytes() == b'old'
`, 'PY_GROUP_OK');
});

test('companion host applies the free stem rule to the title template', (t) => {
  runStagingScenario(t, `
(work_dir / 'Some_title.en.vtt').write_bytes(b'old')
stub_files([['f137.mp4', 9], ['en.vtt', 2]])
response = one_shot(filename='')
assert response['outputFile'] == str(work_dir / 'Some_title_1.f137.mp4'), response
assert listing() == ['Some_title.en.vtt', 'Some_title_1.en.vtt', 'Some_title_1.f137.mp4'], listing()
`, 'PY_TITLE_GROUP_OK');
});

test('companion host reports a failure when yt-dlp exits 0 without a finished file', (t) => {
  runStagingScenario(t, `
(work_dir / 'name.mp4').write_bytes(b'old')
for files in ([], [['mp4.part', 3]]):
    stub_files(files)
    assert one_shot() == {'ok': False, 'error': 'COMPANION_FAILED'}
    response = streamed()
    assert response == {'event': 'done', 'ok': False, 'error': 'COMPANION_FAILED'}, response
assert listing() == ['name.mp4'], listing()
`, 'PY_NO_FILE_OK');
});

test('companion host removes its working folder before the final message, on success and on cancel', (t) => {
  runStagingScenario(t, `
import queue, threading

class Recorder(io.BytesIO):
    seen = []
    def write(self, data):
        if b'"done"' in data:
            self.seen.append(listing())
        return super().write(data)

(work_dir / 'name.mp4.part').write_bytes(b'other job')
stub_files([['f1.mp4.part', 3]], tail='time.sleep(60)\\n')
control = queue.Queue()

def cancel_once_partial_exists():
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline and not list(work_dir.rglob('*.f1.mp4.part')):
        time.sleep(0.05)
    control.put(('msg', {'action': 'cancel'}))

threading.Thread(target=cancel_once_partial_exists, daemon=True).start()
out = Recorder()
mod.stream_download({'url': 'https://example.com/v', 'filename': 'name.mp4'}, stream=out, control_queue=control)
assert b'CANCELLED' in out.getvalue(), out.getvalue()
stub_files([['mp4', 1]])
mod.stream_download({'url': 'https://example.com/v', 'filename': 'clip.mp4'}, stream=out)
assert out.seen == [['name.mp4.part'], ['clip.mp4', 'name.mp4.part']], out.seen
assert (work_dir / 'name.mp4.part').read_bytes() == b'other job'
`, 'PY_CLEANUP_ORDER_OK');
});

test('companion host retries a held file, and keeps it with its working folder when the move never succeeds', (t) => {
  runStagingScenario(t, `
mod.MOVE_RETRY_SECONDS = 0
real_replace = os.replace
failures = [2]

def flaky(source, target, *args, **kwargs):
    if failures[0] > 0:
        failures[0] -= 1
        raise PermissionError('held')
    real_replace(source, target, *args, **kwargs)

os.replace = flaky
stub_files([['mp4', 5]])
assert one_shot()['ok'] is True
assert listing() == ['name.mp4'], listing()

for run in (one_shot, streamed):
    failures[0] = 10 ** 6
    stub_files([['mp4', 7]])
    response = run('held.mp4')
    assert response['ok'] is False and response['error'] == 'COMPANION_FAILED', response
staged = sorted(work_dir.glob('.mh_stage_*'))
assert listing() == sorted([p.name for p in staged] + ['name.mp4']), listing()
assert len(staged) == 2 and all((p / 'media.mp4').stat().st_size == 7 for p in staged), staged

# A folder holding a finished download survives the purge of old working folders.
old = time.time() - 30 * 60 * 60
for path in staged:
    for entry in path.iterdir():
        os.utime(entry, (old, old))
    os.utime(path, (old, old))
def still_held(source, target, *args, **kwargs):
    if Path(source).parent in staged:
        raise PermissionError('held')
    real_replace(source, target, *args, **kwargs)

os.replace = still_held
stub_files([['mp4', 1]])
assert one_shot('next.mp4')['ok'] is True
assert all((p / 'media.mp4').exists() for p in staged), listing()

# Once the file is released, the next stale pass brings it back under the fixed stem.
for path in staged:
    for entry in path.iterdir():
        os.utime(entry, (old, old))
    os.utime(path, (old, old))
os.replace = real_replace
assert one_shot('last.mp4')['ok'] is True
assert listing() == ['last.mp4', 'media.mp4', 'media_1.mp4', 'name.mp4', 'next.mp4'], listing()
assert sizes()['media.mp4'] == sizes()['media_1.mp4'] == 7, sizes()
`, 'PY_HELD_FILE_OK');
});

test('companion host purges only its own stale working folders when a job starts', (t) => {
  runStagingScenario(t, `
old = time.time() - 25 * 60 * 60
recent = time.time() - 23 * 60 * 60
for name, stamp in (('.mh_stage_old', old), ('.mh_stage_recent', recent), ('user_folder', old)):
    (work_dir / name).mkdir()
    (work_dir / name / 'media.mp4.part').write_bytes(b'x')
    os.utime(work_dir / name / 'media.mp4.part', (stamp, stamp))
    os.utime(work_dir / name, (stamp, stamp))
(work_dir / '.mh_stage_file').write_bytes(b'x')
os.utime(work_dir / '.mh_stage_file', (old, old))
kept = ['.mh_stage_file', '.mh_stage_recent', 'user_folder']
for index, run in enumerate((one_shot, streamed)):
    (work_dir / '.mh_stage_old').mkdir(exist_ok=True)
    os.utime(work_dir / '.mh_stage_old', (old, old))
    stub_files([])
    run()
    assert listing() == kept, (index, listing())
`, 'PY_PURGE_OK');
});

test('companion host completes a minimal PATH with the usual tool folders outside Windows', (t) => {
  runStagingScenario(t, `
present = {'/opt/homebrew/bin', '/usr/local/bin', '/home/u/.local/bin'}
env = {'PATH': '/usr/bin:/usr/local/bin'}
mod.extend_search_path(env, '/home/u', platform='darwin', is_dir=present.__contains__)
assert env['PATH'] == '/usr/bin:/usr/local/bin:/opt/homebrew/bin:/home/u/.local/bin', env
env = {'PATH': '/usr/bin'}
mod.extend_search_path(env, '/home/u', platform='linux', is_dir=lambda path: False)
assert env == {'PATH': '/usr/bin'}, env
env = {'PATH': 'C:\\\\Windows'}
mod.extend_search_path(env, '/home/u', platform='win32', is_dir=lambda path: True)
assert env == {'PATH': 'C:\\\\Windows'}, env

# Done when the host starts, not at import.
calls = []
mod.extend_search_path = lambda env, home: calls.append((env is os.environ, home))
sys.stdin = io.TextIOWrapper(io.BytesIO())
mod.main()
assert calls == [(True, os.path.expanduser('~'))], calls
`, 'PY_PATH_OK');
});

test('companion host never hands its Native Messaging stdin to a child process', (t) => {
  // On Windows a child that inherits the pipe the host is reading from can hang before it starts.
  runStagingScenario(t, `
import subprocess
seen = []

class Recording(subprocess.Popen):
    def __init__(self, *args, **kwargs):
        seen.append((args[0][0], kwargs.get('stdin')))
        super().__init__(*args, **kwargs)

subprocess.Popen = Recording
mod.query_ytdlp_version(sys.executable)
stub_files([['mp4', 1]])
assert one_shot()['ok'] is True
assert streamed()['ok'] is True
mod._run_cancellable_ffmpeg([sys.executable, '-c', 'pass'])
stub_files([], tail='time.sleep(60)\\n')
run_stream({'url': 'https://example.com/v'}, timeout_seconds=0.6)
# version, two downloads, ffmpeg, the hanging download (plus taskkill on Windows)
assert len(seen) >= 5 and all(stdin == subprocess.DEVNULL for _, stdin in seen), seen
`, 'PY_STDIN_OK');
});

// Stubs for jobs that do not end well: the child writes its files, then fails, hangs or is cancelled.
const INTERRUPTED_STUBS = `
import queue, threading

JOB = [['one.mp4', 7], ['two.mp4', 5], ['two.f137.mp4', 4], ['two.f251-1.webm', 3], ['two.temp.mp4', 2],
       ['three.mp4.part', 1]]
FAIL = 'sys.exit(1)\\n'
HANG = 'time.sleep(60)\\n'

def page_files(job, tail):
    code = ('import json, os, sys, time\\n'
            'for name, size in json.loads(sys.argv[2]):\\n'
            '    with open(os.path.join(sys.argv[1], name), "wb") as handle:\\n'
            '        handle.write(b"x" * size)\\n'
            'print("ready", flush=True)\\n') + tail
    mod.build_ytdlp_command = lambda ytdlp, ff, payload, out_dir: [
        sys.executable, '-u', '-c', code, str(out_dir), json.dumps(job)]

def cancelled(kind, filename=''):
    control = queue.Queue()

    def send_once_written():
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and not list(work_dir.glob('.mh_stage_*/*.part')):
            time.sleep(0.05)
        control.put((kind, {'action': 'cancel'} if kind == 'msg' else None))

    threading.Thread(target=send_once_written, daemon=True).start()
    out = io.BytesIO()
    mod.stream_download({'url': 'https://example.com/v', 'filename': filename}, stream=out, control_queue=control)
    return out.getvalue()

def clear():
    for path in work_dir.iterdir():
        path.unlink()
`;

function runInterruptedScenario(t, body, marker) {
  runStagingScenario(t, `${INTERRUPTED_STUBS}${body}`, marker);
}

test('companion host publishes the finished videos of a job that fails or times out', (t) => {
  runInterruptedScenario(t, `
page_files(JOB, FAIL)
assert one_shot(filename='') == {'ok': False, 'error': 'COMPANION_FAILED'}
assert sizes() == {'one.mp4': 7, 'two.mp4': 5} and listing() == ['one.mp4', 'two.mp4'], listing()
assert streamed(filename='') == {'event': 'done', 'ok': False, 'error': 'COMPANION_FAILED'}
assert listing() == ['one.mp4', 'one_1.mp4', 'two.mp4', 'two_1.mp4'], listing()

clear()
page_files([['media.mp4', 6], ['media.f137.mp4', 4]], FAIL)
assert one_shot()['error'] == 'COMPANION_FAILED'
assert streamed()['error'] == 'COMPANION_FAILED'
assert listing() == ['name.mp4', 'name_1.mp4'], listing()

clear()
page_files(JOB, HANG)
msgs, _ = run_stream({'url': 'https://example.com/v'}, timeout_seconds=5)
assert msgs[-1] == {'event': 'done', 'ok': False, 'error': 'COMPANION_TIMEOUT'}, msgs
assert listing() == ['one.mp4', 'two.mp4'], listing()
clear()
mod.DOWNLOAD_IDLE_TIMEOUT_SECONDS = 5
assert one_shot(filename='') == {'ok': False, 'error': 'COMPANION_TIMEOUT'}
assert listing() == ['one.mp4', 'two.mp4'], listing()
`, 'PY_SALVAGE_FAILURE_OK');
});

test('companion host keeps the finished videos of a cancelled page job, and nothing of a cancelled named one', (t) => {
  runInterruptedScenario(t, `
alive = []
procs = []
real_popen, real_replace = mod.subprocess.Popen, os.replace

class Tracked(real_popen):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        procs.append(self)

def replace(source, target, *args, **kwargs):
    alive.append(procs[0].poll() is None)
    real_replace(source, target, *args, **kwargs)

mod.subprocess.Popen = Tracked
os.replace = replace
page_files(JOB, HANG)
assert b'CANCELLED' in cancelled('msg')
mod.subprocess.Popen, os.replace = real_popen, real_replace
assert alive == [False, False], alive
assert listing() == ['one.mp4', 'two.mp4'], listing()

clear()
assert cancelled('eof') == b''
assert listing() == ['one.mp4', 'two.mp4'], listing()

clear()
page_files([['media.mp4', 6], ['media.mp4.part', 1]], HANG)
assert b'CANCELLED' in cancelled('msg', 'name.mp4')
assert listing() == [], listing()
# A closed browser is not a cancel: what is finished stays.
assert cancelled('eof', 'name.mp4') == b''
assert sizes() == {'name.mp4': 6}, sizes()
`, 'PY_SALVAGE_CANCEL_OK');
});

test('companion host names the videos of a page job each by their own title', (t) => {
  runStagingScenario(t, `
job = [['_1.mp4', 4], ['_2.mp4', 9], ['_2.en.vtt', 1], ['_2.final.mp4', 3]]
stub = [['My_page' + name, size] for name, size in job]
code = ('import json, os, sys\\n'
        'for name, size in json.loads(sys.argv[2]):\\n'
        '    open(os.path.join(sys.argv[1], name), "wb").write(b"x" * size)\\n')
mod.build_ytdlp_command = lambda ytdlp, ff, payload, out_dir: [sys.executable, '-c', code, str(out_dir), json.dumps(stub)]
(work_dir / 'My_page_1.mp4').write_bytes(b'old')
response = one_shot(filename='')
assert response['outputFile'] == str(work_dir / 'My_page_2.mp4'), response
assert listing() == ['My_page_1.mp4', 'My_page_1_1.mp4', 'My_page_2.en.vtt', 'My_page_2.final.mp4',
                     'My_page_2.mp4'], listing()
assert (work_dir / 'My_page_1_1.mp4').stat().st_size == 4
`, 'PY_PAGE_NAMES_OK');
});

test('companion host limits names by bytes and always answers when publishing fails', (t) => {
  runStagingScenario(t, `
wide = chr(0x6f22) * 120
stem = mod.sanitize_output_stem(wide)
assert stem == chr(0x6f22) * 66, len(stem)
assert mod.sanitize_output_stem('a' + chr(0xd800) + 'b.mp4') == 'ab'

# The final name holds the stem, the counter and the longest suffix.
reserved = mod._reserve_targets(work_dir, chr(0x6f22) * 90, ['.' + 'e' * 40 + '.vtt'])
name = reserved[0].name
assert len(name.encode('utf-8')) <= 255 - len('_10000') and name.startswith(chr(0x6f22) * 60), name
reserved[0].unlink()

stub_files([['mp4', 3]])
response = streamed('a' + chr(0xd800) + 'b.mp4')
assert response['ok'] is True and response['outputFile'] == str(work_dir / 'ab.mp4'), response

def broken(*args):
    raise UnicodeEncodeError('utf-8', 'x', 0, 1, 'surrogates not allowed')

mod._reserve_targets = broken
for run in (one_shot, streamed):
    response = run('lost.mp4')
    assert response['ok'] is False and response['error'] == 'COMPANION_FAILED', response
assert len(list(work_dir.glob('.mh_stage_*/media.mp4'))) == 2, listing()
`, 'PY_NAME_BYTES_OK');
});

test('companion host takes the next name when another host releases it at the same moment', (t) => {
  runStagingScenario(t, `
real_open = os.open
raced = []

def racing_open(path, flags, *args, **kwargs):
    # The other host held the name when we tried it, and has released it right after.
    if flags & os.O_EXCL and not raced:
        raced.append(path)
        raise FileExistsError(path)
    return real_open(path, flags, *args, **kwargs)

os.open = racing_open
reserved = mod._reserve_targets(work_dir, 'name', ['.mp4'])
assert [p.name for p in reserved] == ['name_1.mp4'], reserved
`, 'PY_RACE_OK');
});

test('companion host does not purge a working folder that was written to recently', (t) => {
  runStagingScenario(t, `
old = time.time() - 30 * 60 * 60
folder = work_dir / '.mh_stage_suspended'
folder.mkdir()
(folder / 'media.mp4.part').write_bytes(b'x')
os.utime(folder, (old, old))
mod.purge_stale_staging_dirs(work_dir)
assert (folder / 'media.mp4.part').exists(), listing()
os.utime(folder / 'media.mp4.part', (old, old))
os.utime(folder, (old, old))
mod.purge_stale_staging_dirs(work_dir)
assert listing() == [], listing()
`, 'PY_PURGE_ACTIVE_OK');
});

const STALE_STUBS = `
def stale_folder(name, files, marked=False):
    folder = work_dir / ('.mh_stage_' + name)
    folder.mkdir()
    for file_name, size in files + ([('.mh_keep', 0)] if marked else []):
        (folder / file_name).write_bytes(b'x' * size)
    old = time.time() - 25 * 60 * 60
    for entry in list(folder.iterdir()) + [folder]:
        os.utime(entry, (old, old))
    return folder
`;

test('companion host publishes what a killed host had finished before removing its stale folder', (t) => {
  runStagingScenario(t, `${STALE_STUBS}
stale_folder('named', [('media.mp4', 8), ('media.f137.mp4', 9), ('media.mp4.part', 1)])
stale_folder('page', [('One.mp4', 3), ('Two.f137.mp4', 5), ('Two.f140.m4a', 2), ('Two.temp.mp4', 1)])
stale_folder('held', [('A.f137.mp4', 4), ('A.f140.m4a', 2)], marked=True)
stub_files([['mp4', 1]])
assert one_shot()['ok'] is True
assert listing() == ['A.f137.mp4', 'A.f140.m4a', 'One.mp4', 'Two.f137.mp4', 'Two.f140.m4a', 'media.mp4',
                     'name.mp4'], listing()
`, 'PY_PURGE_PUBLISHES_OK');
});

test('companion host is neither failed nor held up by the purge of stale folders', (t) => {
  runStagingScenario(t, `${STALE_STUBS}
for index in range(8):
    stale_folder(str(index), [('Old%d.mp4' % index, 2)])
real_publish = mod.publish_staged_downloads
tried = []

def failing_purge(staging_dir, out_dir, raw_filename, **kwargs):
    if kwargs.get('move_attempts') == 1:
        tried.append(staging_dir)
        raise RuntimeError('broken')
    return real_publish(staging_dir, out_dir, raw_filename, **kwargs)

mod.publish_staged_downloads = failing_purge
for run in (one_shot, streamed):
    del tried[:]
    stub_files([['mp4', 1]])
    assert run()['ok'] is True
    assert len(tried) == mod.STAGING_PURGE_MAX_FOLDERS == 5, tried
assert len(list(work_dir.glob('.mh_stage_*/Old*.mp4'))) == 8, listing()
`, 'PY_PURGE_ERROR_OK');
});

test('companion host keeps every complete track of a failed video, not of a cancelled one', (t) => {
  runInterruptedScenario(t, `
job = [['Title.f137.mp4', 6], ['Title.f251-1.webm', 2], ['Title.en.vtt', 1], ['Title.temp.mp4', 9],
       ['Title.mp4.part', 1]]
page_files(job, FAIL)
assert one_shot(filename='')['error'] == 'COMPANION_FAILED'
assert listing() == ['Title.en.vtt', 'Title.f137.mp4', 'Title.f251-1.webm'], listing()

clear()
page_files([['media.f137.mp4', 6]], FAIL)
assert streamed()['error'] == 'COMPANION_FAILED'
assert listing() == ['name.f137.mp4'], listing()

clear()
page_files(job, HANG)
assert b'CANCELLED' in cancelled('msg')
assert listing() == ['Title.en.vtt'], listing()
`, 'PY_LONE_FORMAT_OK');
});

test('companion host treats a closed browser as a failure, and a cancel before it as a cancel', (t) => {
  runInterruptedScenario(t, `
tracks = [['media.f137.mp4', 6], ['media.f140.m4a', 3], ['media.temp.mp4', 9], ['media.f251.webm.part', 1]]
page_files(tracks, HANG)
assert cancelled('eof', 'name.mp4') == b''
assert sizes() == {'name.f137.mp4': 6, 'name.f140.m4a': 3}, sizes()

clear()
# Broken output pipe: the progress line cannot be written.
class Closed(io.BytesIO):
    def write(self, data):
        raise BrokenPipeError()

page_files([['media.mp4', 6], ['media.mp4.part', 1]], 'print("[download] 5.0%", flush=True)\\ntime.sleep(60)\\n')
mod.stream_download({'url': 'https://example.com/v', 'filename': 'name.mp4'}, stream=Closed())
assert sizes() == {'name.mp4': 6}, sizes()

clear()
control = queue.Queue()
control.put(('msg', {'action': 'cancel'}))
control.put(('eof', None))
mod.stream_download({'url': 'https://example.com/v', 'filename': 'name.mp4'}, stream=Closed(), control_queue=control)
assert listing() == [], listing()
`, 'PY_DISCONNECT_OK');
});

test('companion host never publishes a cancelled folder it could not remove at once', (t) => {
  runInterruptedScenario(t, `
real_rmtree = shutil.rmtree
mod.STAGING_REMOVE_RETRY_SECONDS = 0
page_files([['media.mp4', 6], ['media.mp4.part', 1]], HANG)
shutil.rmtree = lambda *args, **kwargs: None
assert b'CANCELLED' in cancelled('msg', 'name.mp4')
[folder] = work_dir.glob('.mh_stage_*')
old = time.time() - 25 * 60 * 60
for entry in list(folder.iterdir()) + [folder]:
    os.utime(entry, (old, old))
shutil.rmtree = real_rmtree
mod.purge_stale_staging_dirs(work_dir)
assert listing() == [], listing()
`, 'PY_DISCARD_OK');
});

test('companion host leaves links and junctions named like its working folders alone', (t) => {
  runStagingScenario(t, `
target = Path(tempfile.mkdtemp(prefix='mh_link_target_'))
try:
    (target / 'mine.mp4').write_bytes(b'x')
    old = time.time() - 25 * 60 * 60
    os.utime(target / 'mine.mp4', (old, old))
    os.utime(target, (old, old))
    link = work_dir / '.mh_stage_link'
    if os.name == 'nt':
        import _winapi
        _winapi.CreateJunction(str(target), str(link))
    else:
        os.symlink(target, link)
    mod.purge_stale_staging_dirs(work_dir)
    assert (target / 'mine.mp4').exists() and listing() == ['.mh_stage_link'], listing()
    os.rmdir(link) if os.name == 'nt' else os.unlink(link)
finally:
    shutil.rmtree(target, ignore_errors=True)
`, 'PY_JUNCTION_OK');
});

test('companion host names the video, not a bigger thumbnail, as the output file', (t) => {
  runStagingScenario(t, `
stub_files([['mp4', 3], ['jpg', 9]])
response = one_shot()
assert response['outputFile'] == str(work_dir / 'name.mp4'), response
`, 'PY_MAIN_FILE_OK');
});
