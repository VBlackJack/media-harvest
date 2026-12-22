#!/usr/bin/env python3
# Copyright 2026 Julien Bombled
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Chrome Native Messaging companion host delegating media downloads to yt-dlp."""

import json
import math
import os
from pathlib import Path
import posixpath
import queue
import re
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlparse

HOST_VERSION = '1.4.0'
HOST_NAME = 'com.mediaharvest.companion'
MAX_MESSAGE_BYTES = 1024 * 1024
# Streaming downloads: the idle timer resets whenever the child prints a line.
DOWNLOAD_IDLE_TIMEOUT_SECONDS = 600
# Absolute bound on one download, even if the child keeps printing (12 hours).
DOWNLOAD_MAX_TOTAL_SECONDS = 12 * 60 * 60
# Wall-clock budget of one ffmpeg sticker conversion (the child is silent, no idle signal).
ANIMATED_CONVERT_TIMEOUT_SECONDS = 600
MIN_TIMEOUT_SECONDS = 0.1
PARTIAL_FILE_SUFFIXES = ('.part', '.ytdl')
PARTIAL_FRAGMENT_MARKER = '.part-Frag'
# yt-dlp works in a private folder of the output folder: a file of the same name already there
# would otherwise be reported as downloaded, or resumed with the bytes of another video.
STAGING_DIR_PREFIX = '.mh_stage_'
STAGING_RANDOM_BYTES = 8
STAGING_CREATE_ATTEMPTS = 5
STAGING_STEM = 'media'
# Older than any running job (hard cap 12 hours), so a parallel host is never touched.
STAGING_STALE_SECONDS = 24 * 60 * 60
# Marks a folder holding a finished download that could not be moved: it is only removed once empty.
STAGING_KEEP_MARKER = '.mh_keep'
# Marks the folder of a cancelled job that could not be removed: nothing in it may be published.
STAGING_DISCARD_MARKER = '.mh_discard'
# Bounds the time the purge can take from the job that triggers it.
STAGING_PURGE_MAX_FOLDERS = 5
STAGING_REMOVE_ATTEMPTS = 5
STAGING_REMOVE_RETRY_SECONDS = 0.2
# Antivirus scanners may hold a fresh file for a few seconds.
MOVE_ATTEMPTS = 10
MOVE_RETRY_SECONDS = 0.5
MAX_NAME_ATTEMPTS = 10000
# One format of a video before the merge, e.g. '.f137.mp4', '.f251-1.webm' or '.fhls-720.mp4'. Narrow on
# purpose: a title such as 'my.final.mp4' or a subtitle '.fr.vtt' must never be taken for one.
INTERMEDIATE_FILE_RE = re.compile(r'\.f(?:\d[\w-]*|(?:hls|dash|https?)-[\w-]+)\.[^.]+$')
# Output of a yt-dlp post-processor still being written, e.g. '.temp.mp4'.
TEMPORARY_FILE_RE = re.compile(r'\.temp\.[^.]+$')
# Files that accompany a video and share its name, followed by a language or a kind.
SIDECAR_EXTENSIONS = frozenset({
    '.vtt', '.srt', '.ass', '.ssa', '.lrc', '.ttml', '.srv1', '.srv2', '.srv3', '.json3',
    '.json', '.description', '.jpg', '.jpeg', '.png', '.webp',
})
# File name limit of the common Linux file systems.
NAME_MAX_BYTES = 255
# Leaves room for an extension when the stem is written before the final name is known.
MAX_OUTPUT_STEM_BYTES = 200
SURROGATE_RE = re.compile('[\ud800-\udfff]')
# Browsers started from the Dock or a desktop launcher get a minimal PATH (not on Windows).
EXTRA_PATH_DIRS = ('/opt/homebrew/bin', '/usr/local/bin')
EXTRA_HOME_PATH_DIR = '.local/bin'
POSIX_PATH_SEPARATOR = ':'
RESTRICTED_STEM_UNSAFE_RE = re.compile(r'[^A-Za-z0-9._-]')
VERSION_QUERY_TIMEOUT_SECONDS = 10
PROCESS_KILL_WAIT_SECONDS = 5
STREAM_POLL_INTERVAL_SECONDS = 0.25
MAX_OUTPUT_STEM_LENGTH = 96
DEFAULT_TITLE_MAX_BYTES = 100
DOWNLOAD_SUBFOLDER = 'MediaHarvest'
DEFAULT_DOWNLOADS_DIRNAME = 'Downloads'
XDG_USER_DIRS_RELATIVE_PATH = Path('user-dirs.dirs')
XDG_DEFAULT_CONFIG_DIRNAME = '.config'
XDG_DOWNLOAD_DIR_RE = re.compile(r'^\s*XDG_DOWNLOAD_DIR\s*=\s*"(.*)"\s*$')
XDG_HOME_TOKENS = ('${HOME}', '$HOME')
PLATFORM_WINDOWS = 'win32'
PLATFORM_LINUX_PREFIX = 'linux'
# FOLDERID_Downloads {374DE290-123F-4565-9164-39C4925E467B}
WINDOWS_DOWNLOADS_FOLDER_ID = (0x374DE290, 0x123F, 0x4565, (0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B))
ALLOWED_COOKIE_BROWSERS = frozenset({'chrome', 'edge', 'firefox'})
ALLOWED_AUDIO_FORMATS = frozenset({'mp3', 'm4a', 'opus', 'wav'})
ALLOWED_ANIMATED_PRESETS = frozenset({'gif', 'whatsapp_sticker', 'signal_sticker'})
ANIMATED_PRESET_CONFIG = {
    'gif': {
        'ext': 'gif',
        'max_bytes': 8 * 1024 * 1024,
        'max_duration': 10,
        'fps': (12, 10, 8),
        'size': 480,
    },
    'whatsapp_sticker': {
        'ext': 'webp',
        'max_bytes': 500 * 1024,
        'max_duration': 10,
        'fps': (15, 12, 10, 8),
        'qualities': (75, 55, 38, 25, 15),
        'size': 512,
    },
    'signal_sticker': {
        'ext': 'png',
        'max_bytes': 300 * 1024,
        'max_duration': 3,
        'fps': (15, 12, 10, 8, 6),
        'scales': (480, 384, 288, 224),
        'size': 512,
    },
}
WINDOWS_RESERVED_STEMS = frozenset({
    'CON', 'PRN', 'AUX', 'NUL',
    *(f'COM{i}' for i in range(1, 10)),
    *(f'LPT{i}' for i in range(1, 10)),
})
PROGRESS_PERCENT_RE = re.compile(r'\[download\]\s+(\d+(?:\.\d+)?)%')


def is_valid_http_url(raw_url):
    """Returns True when raw_url is a well-formed HTTP or HTTPS URL."""
    if not isinstance(raw_url, str) or not raw_url.strip():
        return False
    try:
        parsed = urlparse(raw_url.strip())
    except ValueError:
        return False
    return parsed.scheme in ('http', 'https') and bool(parsed.netloc)


def sanitize_output_stem(raw_name):
    """Sanitizes a user-supplied filename stem against invalid chars, traversal, and yt-dlp templates."""
    if not isinstance(raw_name, str) or not raw_name.strip():
        return ''
    # A lone surrogate cannot be encoded into a file name.
    leaf = SURROGATE_RE.sub('', raw_name).replace('\\', '/').split('/')[-1]
    stem = re.sub(r'\.[^.]+$', '', leaf)
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f%]', '_', stem).strip(' ._')
    if not cleaned:
        return ''
    if cleaned.upper() in WINDOWS_RESERVED_STEMS:
        cleaned = f'_{cleaned}'
    return truncate_to_bytes(cleaned[:MAX_OUTPUT_STEM_LENGTH], MAX_OUTPUT_STEM_BYTES)


def truncate_to_bytes(text, max_bytes):
    """Drops trailing characters until text fits max_bytes once encoded as a file name."""
    if len(os.fsencode(text)) <= max_bytes:
        return text
    while text and len(os.fsencode(text)) > max_bytes:
        text = text[:-1]
    return text.rstrip(' .') or '_'


def _windows_downloads_dir():
    """Returns the Windows Downloads known folder (honours relocated folders), or None on failure."""
    try:
        import ctypes
        from ctypes import wintypes

        class Guid(ctypes.Structure):
            _fields_ = [
                ('Data1', ctypes.c_ulong),
                ('Data2', ctypes.c_ushort),
                ('Data3', ctypes.c_ushort),
                ('Data4', ctypes.c_ubyte * 8),
            ]

        data1, data2, data3, data4 = WINDOWS_DOWNLOADS_FOLDER_ID
        folder_id = Guid(data1, data2, data3, (ctypes.c_ubyte * 8)(*data4))
        path_ptr = ctypes.c_wchar_p()
        shell32 = ctypes.windll.shell32
        shell32.SHGetKnownFolderPath.argtypes = [
            ctypes.POINTER(Guid), wintypes.DWORD, wintypes.HANDLE, ctypes.POINTER(ctypes.c_wchar_p)
        ]
        result = shell32.SHGetKnownFolderPath(ctypes.byref(folder_id), 0, None, ctypes.byref(path_ptr))
        try:
            if result == 0 and path_ptr.value:
                return Path(path_ptr.value)
        finally:
            ctypes.windll.ole32.CoTaskMemFree(path_ptr)
    except Exception:
        return None
    return None


def _xdg_downloads_dir(env, home):
    """Reads XDG_DOWNLOAD_DIR from user-dirs.dirs; returns None when absent or unsafe."""
    config_home = env.get('XDG_CONFIG_HOME') or str(Path(home) / XDG_DEFAULT_CONFIG_DIRNAME)
    try:
        lines = (Path(config_home) / XDG_USER_DIRS_RELATIVE_PATH).read_text(encoding='utf-8').splitlines()
    except (OSError, UnicodeDecodeError):
        return None
    for line in lines:
        match = XDG_DOWNLOAD_DIR_RE.match(line)
        if not match:
            continue
        value = match.group(1)
        for token in XDG_HOME_TOKENS:
            value = value.replace(token, str(home))
        candidate = Path(value)
        if not candidate.is_absolute() or candidate == Path(home) or not candidate.is_dir():
            return None
        return candidate
    return None


def resolve_downloads_root(platform=sys.platform, env=os.environ, home=None):
    """Resolves the user's Downloads folder, honouring relocated Windows and XDG locations."""
    home_dir = Path(home) if home else Path.home()
    resolved = None
    if platform == PLATFORM_WINDOWS:
        resolved = _windows_downloads_dir()
    elif platform.startswith(PLATFORM_LINUX_PREFIX):
        resolved = _xdg_downloads_dir(env, home_dir)
    return resolved or (home_dir / DEFAULT_DOWNLOADS_DIRNAME)


def resolve_output_dir(base_dir=None):
    """Ensures the destination directory exists inside <Downloads>/MediaHarvest."""
    root = Path(base_dir) if base_dir else (resolve_downloads_root() / DOWNLOAD_SUBFOLDER)
    root.mkdir(parents=True, exist_ok=True)
    return root


def extend_search_path(env, home, platform=sys.platform, is_dir=os.path.isdir):
    """Appends the usual tool folders that exist and are missing from env['PATH'] (not on Windows)."""
    if platform == PLATFORM_WINDOWS:
        return
    current = env.get('PATH', os.defpath)
    entries = [entry for entry in current.split(POSIX_PATH_SEPARATOR) if entry]
    candidates = (*EXTRA_PATH_DIRS, posixpath.join(str(home), EXTRA_HOME_PATH_DIR))
    missing = [path for path in candidates if path not in entries and is_dir(path)]
    if missing:
        env['PATH'] = POSIX_PATH_SEPARATOR.join(entries + missing)


def create_staging_dir(out_dir):
    """Creates a private working folder inside out_dir.

    Not tempfile.mkdtemp: recent Python restricts its ACL on Windows and the moved file keeps it.
    """
    attempts = 0
    while True:
        path = Path(out_dir) / f'{STAGING_DIR_PREFIX}{os.urandom(STAGING_RANDOM_BYTES).hex()}'
        try:
            os.mkdir(path)
            return path
        except FileExistsError:
            attempts += 1
            if attempts >= STAGING_CREATE_ATTEMPTS:
                raise


def _mark_staging_dir(staging_dir, marker):
    try:
        (Path(staging_dir) / marker).touch()
    except OSError:
        pass


def discard_staging_dir(staging_dir, cancelled=False, attempts=STAGING_REMOVE_ATTEMPTS):
    """Removes a working folder, retrying while Windows still holds one of its files.

    A cancelled folder that stays behind is marked, so the purge never publishes it.
    """
    if cancelled:
        _mark_staging_dir(staging_dir, STAGING_DISCARD_MARKER)
    for attempt in range(attempts):
        shutil.rmtree(staging_dir, ignore_errors=True)
        if not os.path.lexists(staging_dir):
            return
        if cancelled:
            # The partial removal may have taken the mark with it.
            _mark_staging_dir(staging_dir, STAGING_DISCARD_MARKER)
        if attempt < attempts - 1:
            time.sleep(STAGING_REMOVE_RETRY_SECONDS)


def _newest_mtime(folder):
    """Returns the latest modification time of a folder and of the files directly in it."""
    newest = os.stat(folder).st_mtime
    with os.scandir(folder) as entries:
        for entry in entries:
            newest = max(newest, entry.stat(follow_symlinks=False).st_mtime)
    return newest


def _is_link(entry):
    """True for a symbolic link or a Windows junction, whose content is not ours to move or remove."""
    if entry.is_symlink():
        return True
    info = entry.stat(follow_symlinks=False)
    tag = getattr(info, 'st_reparse_tag', None)
    if tag is None:
        # Python below 3.8 reports no tag; other systems report no attributes either.
        return bool(getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0))
    # Cloud placeholders are reparse points too and must stay purgeable.
    return tag != 0 and tag in (
        getattr(stat, 'IO_REPARSE_TAG_MOUNT_POINT', None), getattr(stat, 'IO_REPARSE_TAG_SYMLINK', None)
    )


def _is_stale_staging_dir(entry, oldest_kept):
    try:
        return (
            entry.name.startswith(STAGING_DIR_PREFIX)
            and not _is_link(entry)
            and entry.is_dir(follow_symlinks=False)
            and _newest_mtime(entry.path) < oldest_kept
        )
    except OSError:
        return False


def purge_stale_staging_dirs(out_dir):
    """Empties and removes the working folders left behind by hosts that were killed or could not move a file.

    Best effort, one attempt per file: it must neither fail nor hold up the job that triggers it.
    """
    # The job cap runs on the monotonic clock, which a suspended machine stops: judge by the last write.
    oldest_kept = time.time() - STAGING_STALE_SECONDS
    try:
        with os.scandir(out_dir) as entries:
            stale = [entry.path for entry in entries if _is_stale_staging_dir(entry, oldest_kept)]
    except OSError:
        return
    # A folder that fails is marked again, which makes it recent: it does not starve the others.
    for path in stale[:STAGING_PURGE_MAX_FOLDERS]:
        try:
            if os.path.exists(os.path.join(path, STAGING_DISCARD_MARKER)):
                discard_staging_dir(path, cancelled=True, attempts=1)
                continue
            # A marked folder was meant to be published whole: nothing in it may be filtered out.
            marked = os.path.exists(os.path.join(path, STAGING_KEEP_MARKER))
            keep = publish_staged_downloads(
                path, out_dir, '', usable_only=not marked, keep_tracks=True, move_attempts=1
            )[1]
            if not keep:
                shutil.rmtree(path, ignore_errors=True)
        except Exception:
            continue


def build_staged_payload(payload):
    """Returns the payload for a run inside a working folder: a given stem becomes a fixed one."""
    if sanitize_output_stem(payload.get('filename', '')):
        return dict(payload, filename=STAGING_STEM)
    return payload


def _reserve_targets(out_dir, stem, suffixes):
    """Creates empty files under one stem that is free for every suffix, so parallel hosts cannot collide."""
    longest_suffix = max(len(os.fsencode(suffix)) for suffix in suffixes)
    stem = truncate_to_bytes(stem, NAME_MAX_BYTES - longest_suffix - len(f'_{MAX_NAME_ATTEMPTS}'))
    for counter in range(MAX_NAME_ATTEMPTS):
        base = f'{stem}_{counter}' if counter else stem
        reserved = []
        for suffix in suffixes:
            target = Path(out_dir) / f'{base}{suffix}'
            try:
                os.close(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666))
            except OSError as exc:
                _release_reservations(reserved)
                # Windows reports a folder of that name as a permission error. A name reported as
                # taken is skipped even when the other host has released it since.
                if not isinstance(exc, FileExistsError) and not os.path.lexists(target):
                    raise
                break
            reserved.append(target)
        else:
            return reserved
    raise FileExistsError(stem)


def _release_reservations(reserved):
    for target in reserved:
        try:
            target.unlink()
        except OSError:
            pass


def _move_with_retry(source, target, attempts):
    for attempt in range(attempts):
        try:
            os.replace(source, target)
            return
        except OSError:
            if attempt == attempts - 1:
                raise
            time.sleep(MOVE_RETRY_SECONDS)


def _is_finished_file(path):
    name = path.name
    if not path.is_file() or name in (STAGING_KEEP_MARKER, STAGING_DISCARD_MARKER):
        return False
    return not (name.endswith(PARTIAL_FILE_SUFFIXES) or PARTIAL_FRAGMENT_MARKER in name)


def _usable_files(files, keep_tracks):
    """Keeps what can be played out of the files of a job that did not succeed.

    keep_tracks adds, for a video with nothing else, its single-format files: a track still being
    written has a partial name and was never among them.
    """
    usable = [
        p for p in files
        if not (INTERMEDIATE_FILE_RE.search(p.name) or TEMPORARY_FILE_RE.search(p.name))
    ]
    if not keep_tracks:
        return usable
    complete = {os.path.splitext(p.name)[0] for p in usable if p.suffix.lower() not in SIDECAR_EXTENSIONS}
    tracks = []
    for path in files:
        match = INTERMEDIATE_FILE_RE.search(path.name)
        if match and path.name[:match.start()] not in complete:
            tracks.append(path)
    return usable + tracks


def _group_by_own_stem(files):
    """Groups the files of a page job by video, returning {stem: [(file, rest of its name)]}."""
    stems = {}
    for path in files:
        match = INTERMEDIATE_FILE_RE.search(path.name)
        stems[path] = path.name[:match.start()] if match else os.path.splitext(path.name)[0]
    videos = {stem for path, stem in stems.items() if path.suffix.lower() not in SIDECAR_EXTENSIONS}
    groups = {}
    for path in files:
        stem = stems[path]
        if path.suffix.lower() in SIDECAR_EXTENSIONS:
            owners = [video for video in videos if stem == video or stem.startswith(f'{video}.')]
            stem = max(owners, key=len, default=stem)
        groups.setdefault(stem, []).append((path, path.name[len(stem):]))
    return groups


def publish_staged_downloads(
    staging_dir, out_dir, raw_filename, usable_only=False, keep_tracks=False, move_attempts=None
):
    """Moves every finished file of a job into out_dir without overwriting anything.

    Returns (response, keep_staging): keep_staging is True when a finished file is still inside.
    Never raises: the job must always end with an answer.
    """
    failure = {'ok': False, 'error': 'COMPANION_FAILED'}
    targets = {}
    try:
        finished = [p for p in Path(staging_dir).iterdir() if _is_finished_file(p)]
        if usable_only:
            finished = _usable_files(finished, keep_tracks)
        finished.sort(key=lambda p: p.stat().st_size, reverse=True)
        if not finished:
            return failure, False

        given_stem = sanitize_output_stem(raw_filename)
        if given_stem:
            # Middle parts such as '.f137.mp4' or '.en.vtt' are what tells the files of one job apart.
            prefix = f'{STAGING_STEM}.'
            groups = {given_stem: [
                (p, p.name[len(STAGING_STEM):] if p.name.startswith(prefix) else f'.{p.name}')
                for p in finished
            ]}
        else:
            groups = _group_by_own_stem(finished)

        for stem, members in groups.items():
            reserved = _reserve_targets(out_dir, stem, [suffix for _, suffix in members])
            try:
                for (source, _), target in zip(members, reserved):
                    _move_with_retry(source, target, move_attempts or MOVE_ATTEMPTS)
                    targets[source] = target
            except OSError:
                _release_reservations([t for t in reserved if t not in targets.values()])
                raise
    except Exception:
        try:
            (Path(staging_dir) / STAGING_KEEP_MARKER).touch()
        except OSError:
            pass
        return failure, True
    # The main file is the biggest one that is not a thumbnail, a subtitle or a description.
    main_file = next((p for p in finished if p.suffix.lower() not in SIDECAR_EXTENSIONS), finished[0])
    return {'ok': True, 'outputDir': str(out_dir), 'outputFile': str(targets[main_file])}, False


def salvage_staged_downloads(staging_dir, out_dir, raw_filename, cancelled):
    """Publishes what a job that did not succeed has finished; returns True to keep the folder.

    cancelled means the user asked for it, not that the browser went away. A cancelled job with a
    given name is one video the user no longer wants: it leaves nothing.
    """
    if cancelled and sanitize_output_stem(raw_filename):
        return False
    keep = publish_staged_downloads(
        staging_dir, out_dir, raw_filename, usable_only=True, keep_tracks=not cancelled
    )[1]
    if keep and cancelled:
        # A kept folder is published whole later: drop what the cancel rules out.
        _remove_unusable_files(staging_dir)
    return keep


def _remove_unusable_files(staging_dir):
    try:
        files = [p for p in Path(staging_dir).iterdir() if p.is_file() and p.name != STAGING_KEEP_MARKER]
        usable = set(_usable_files([p for p in files if _is_finished_file(p)], False))
        for path in files:
            if path not in usable:
                path.unlink()
    except OSError:
        pass


def build_ytdlp_command(ytdlp_bin, ffmpeg_bin, payload, output_dir):
    """Builds a safe argv list for yt-dlp without invoking a shell."""
    url = payload.get('url', '').strip()
    if not is_valid_http_url(url):
        raise ValueError('INVALID_URL')

    stem = sanitize_output_stem(payload.get('filename', ''))
    template_name = f'{stem}.%(ext)s' if stem else f'%(title).{DEFAULT_TITLE_MAX_BYTES}B.%(ext)s'
    output_template = str(Path(output_dir) / template_name)

    quality = payload.get('quality', 'best')
    audio_only = bool(payload.get('audioOnly'))
    audio_format = str(payload.get('audioFormat', 'mp3') or 'mp3').strip().lower()
    if audio_format not in ALLOWED_AUDIO_FORMATS:
        audio_format = 'mp3'

    if audio_only:
        format_spec = 'bestaudio/best'
    else:
        format_spec = 'worst' if quality == 'lowest' else 'bestvideo*+bestaudio/best'

    args = [
        ytdlp_bin,
        '--no-playlist',
        '--no-warnings',
        '--restrict-filenames',
        '-f',
        format_spec,
        '-o',
        output_template,
    ]
    if audio_only:
        args.extend(['--extract-audio', '--audio-format', audio_format])
    if ffmpeg_bin:
        args.extend(['--ffmpeg-location', str(Path(ffmpeg_bin).parent)])

    referer = payload.get('referer', '')
    if is_valid_http_url(referer):
        args.extend(['--referer', referer.strip()])

    cookies_browser = str(payload.get('cookiesBrowser', '') or '').strip().lower()
    if cookies_browser in ALLOWED_COOKIE_BROWSERS:
        args.extend(['--cookies-from-browser', cookies_browser])

    if payload.get('streamProgress'):
        args.append('--newline')

    args.append('--')
    args.append(url)
    return args


def build_ffmpeg_animated_command(
    ffmpeg_bin,
    input_path,
    output_path,
    preset,
    fps=None,
    quality=None,
    inner_size=None,
    fit_mode='contain',
    start_sec=None,
    duration_sec=None,
):
    """Builds an argv list for ffmpeg to transcode media into GIF, WhatsApp WebP sticker, or Signal APNG sticker."""
    if preset not in ALLOWED_ANIMATED_PRESETS:
        raise ValueError('INVALID_PRESET')
    cfg = ANIMATED_PRESET_CONFIG[preset]
    raw_fps = int(fps) if fps is not None and int(fps) > 0 else cfg['fps'][0]
    target_fps = max(1, min(60, raw_fps))
    is_cover = str(fit_mode or 'contain').strip().lower() == 'cover'

    effective_dur = cfg['max_duration']
    if duration_sec is not None:
        try:
            req_dur = float(duration_sec)
            if math.isfinite(req_dur) and req_dur > 0:
                effective_dur = min(cfg['max_duration'], req_dur)
        except (TypeError, ValueError):
            pass

    seek_args = []
    if start_sec is not None:
        try:
            req_start = float(start_sec)
            if math.isfinite(req_start) and req_start > 0:
                seek_args = ['-ss', f'{req_start:.3f}'.rstrip('0').rstrip('.')]
        except (TypeError, ValueError):
            pass

    dur_str = f'{effective_dur:.3f}'.rstrip('0').rstrip('.')

    if preset == 'gif':
        size = int(inner_size or cfg['size'])
        scale_filter = (
            f'scale={size}:{size}:force_original_aspect_ratio=increase:flags=lanczos,crop={size}:{size}'
            if is_cover
            else f'scale={size}:-1:flags=lanczos'
        )
        vf = (
            f'fps={target_fps},{scale_filter},'
            'split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3'
        )
        return [
            ffmpeg_bin, '-y', *seek_args, '-t', dur_str, '-i', str(input_path),
            '-vf', vf, '-loop', '0', '-an', str(output_path),
        ]

    if preset == 'whatsapp_sticker':
        size = cfg['size']
        q_val = int(quality or cfg['qualities'][0])
        scale_filter = (
            f'scale={size}:{size}:force_original_aspect_ratio=increase:flags=lanczos,crop={size}:{size}'
            if is_cover
            else (
                f'scale={size}:{size}:force_original_aspect_ratio=decrease:flags=lanczos,'
                f'pad={size}:{size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000'
            )
        )
        vf = f'fps={target_fps},{scale_filter}'
        return [
            ffmpeg_bin, '-y', *seek_args, '-t', dur_str, '-i', str(input_path),
            '-vf', vf, '-vcodec', 'libwebp', '-lossless', '0', '-compression_level', '6',
            '-q:v', str(q_val), '-loop', '0', '-an', '-vsync', '0', str(output_path),
        ]

    # signal_sticker (APNG 512x512 with transparent margin, <= 3s, <= 300 KB)
    size = cfg['size']
    inner = int(inner_size or cfg['scales'][0])
    scale_filter = (
        f'scale={inner}:{inner}:force_original_aspect_ratio=increase:flags=lanczos,'
        f'crop={inner}:{inner},pad={size}:{size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000'
        if is_cover
        else (
            f'scale={inner}:{inner}:force_original_aspect_ratio=decrease:flags=lanczos,'
            f'pad={size}:{size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000'
        )
    )
    vf = (
        f'fps={target_fps},{scale_filter},'
        'split[s0][s1];[s0]palettegen=stats_mode=diff:reserve_transparent=on[p];'
        '[s1][p]paletteuse=dither=bayer:bayer_scale=3'
    )
    return [
        ffmpeg_bin, '-y', *seek_args, '-t', dur_str, '-i', str(input_path),
        '-vf', vf, '-f', 'apng', '-plays', '0', '-an', str(output_path),
    ]


def _run_cancellable_ffmpeg(cmd, cancel_event=None, deadline=None):
    """Runs ffmpeg via Popen while honoring cancel_event and a shared wall-clock deadline."""
    popen_kwargs = {
        'stdin': subprocess.DEVNULL,
        'stdout': subprocess.DEVNULL,
        'stderr': subprocess.DEVNULL,
        'shell': False,
    }
    if os.name == 'nt':
        popen_kwargs['creationflags'] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        popen_kwargs['start_new_session'] = True

    proc = subprocess.Popen(cmd, **popen_kwargs)
    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                terminate_process_tree(proc)
                raise RuntimeError('CANCELLED')
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    terminate_process_tree(proc)
                    raise TimeoutError('COMPANION_TIMEOUT')
                wait_slice = min(STREAM_POLL_INTERVAL_SECONDS, remaining)
            else:
                wait_slice = STREAM_POLL_INTERVAL_SECONDS
            try:
                return proc.wait(timeout=wait_slice)
            except subprocess.TimeoutExpired:
                continue
    finally:
        if proc.poll() is None:
            terminate_process_tree(proc)


def convert_file_to_animated_preset(
    ffmpeg_bin,
    input_path,
    output_dir,
    preset,
    stem_hint='',
    fit_mode='contain',
    start_sec=None,
    duration_sec=None,
    cancel_event=None,
    deadline=None,
):
    """Runs ffmpeg adaptively until output fits the preset byte ceiling, returning (output_path, under_limit)."""
    cfg = ANIMATED_PRESET_CONFIG[preset]
    ext = cfg['ext']
    max_bytes = cfg['max_bytes']
    effective_deadline = deadline if deadline is not None else (time.monotonic() + ANIMATED_CONVERT_TIMEOUT_SECONDS)
    safe_stem = sanitize_output_stem(stem_hint) or sanitize_output_stem(Path(input_path).stem) or 'sticker'
    final_path = Path(output_dir) / f'{safe_stem}.{ext}'
    counter = 1
    while final_path.exists():
        final_path = Path(output_dir) / f'{safe_stem}_{counter}.{ext}'
        counter += 1

    best_tmp = None
    best_size = None

    with tempfile.TemporaryDirectory(prefix='mh_anim_') as tmp_dir:
        attempts = []
        if preset == 'whatsapp_sticker':
            for fps in cfg['fps']:
                for q in cfg['qualities']:
                    attempts.append((fps, q, None))
        elif preset == 'signal_sticker':
            for inner in cfg['scales']:
                for fps in cfg['fps']:
                    attempts.append((fps, None, inner))
        else:
            for fps in cfg['fps']:
                attempts.append((fps, None, cfg['size']))

        for idx, (fps, quality, inner) in enumerate(attempts):
            if cancel_event is not None and cancel_event.is_set():
                raise RuntimeError('CANCELLED')
            if time.monotonic() >= effective_deadline:
                raise TimeoutError('COMPANION_TIMEOUT')
            candidate = Path(tmp_dir) / f'attempt_{idx}.{ext}'
            cmd = build_ffmpeg_animated_command(
                ffmpeg_bin,
                input_path,
                candidate,
                preset,
                fps=fps,
                quality=quality,
                inner_size=inner,
                fit_mode=fit_mode,
                start_sec=start_sec,
                duration_sec=duration_sec,
            )
            returncode = _run_cancellable_ffmpeg(cmd, cancel_event=cancel_event, deadline=effective_deadline)
            if returncode != 0 or not candidate.exists():
                continue
            size = candidate.stat().st_size
            if best_size is None or size < best_size:
                best_size = size
                best_tmp = candidate
            if size <= max_bytes:
                shutil.move(str(candidate), str(final_path))
                return final_path, True

        if best_tmp is None or not best_tmp.exists():
            raise RuntimeError('ANIMATED_CONVERT_FAILED')
        shutil.move(str(best_tmp), str(final_path))
        return final_path, bool(best_size is not None and best_size <= max_bytes)


def query_ytdlp_version(ytdlp_bin):
    """Reads installed yt-dlp version string or returns empty string."""
    if not ytdlp_bin:
        return ''
    try:
        proc = subprocess.run(
            [ytdlp_bin, '--version'],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            shell=False,
            timeout=VERSION_QUERY_TIMEOUT_SECONDS,
            check=False,
        )
        return proc.stdout.strip() if proc.returncode == 0 else ''
    except (OSError, subprocess.SubprocessError):
        return ''


def build_popen_group_kwargs():
    """Returns Popen keyword arguments that put the child in its own group so the tree can be killed."""
    if os.name == 'nt':
        return {'creationflags': subprocess.CREATE_NEW_PROCESS_GROUP}
    return {'start_new_session': True}


def start_line_reader(proc):
    """Drains proc.stdout on a daemon thread into a queue; a None item marks end of output."""
    line_queue = queue.Queue()

    def read_stdout():
        try:
            if proc.stdout is not None:
                for line in proc.stdout:
                    line_queue.put(line)
        except (OSError, ValueError):
            pass
        finally:
            line_queue.put(None)

    threading.Thread(target=read_stdout, daemon=True).start()
    return line_queue


def run_process_tree_bounded(cmd, idle_seconds, max_total_seconds):
    """Runs cmd to completion with an idle timeout (reset per output line) and a hard cap.

    Output is merged and drained so the pipe can never fill. On timeout the whole process
    tree is terminated and TimeoutError is raised.
    """
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors='replace',
        shell=False,
        **build_popen_group_kwargs(),
    )
    line_queue = start_line_reader(proc)
    idle_span = max(MIN_TIMEOUT_SECONDS, float(idle_seconds))
    hard_deadline = time.monotonic() + max(MIN_TIMEOUT_SECONDS, float(max_total_seconds))
    idle_deadline = time.monotonic() + idle_span
    try:
        while True:
            remaining = min(idle_deadline, hard_deadline) - time.monotonic()
            if remaining <= 0:
                terminate_process_tree(proc)
                raise TimeoutError('COMPANION_TIMEOUT')
            try:
                line = line_queue.get(timeout=min(STREAM_POLL_INTERVAL_SECONDS, remaining))
            except queue.Empty:
                continue
            idle_deadline = time.monotonic() + idle_span
            if line is None:
                break
        remaining = max(MIN_TIMEOUT_SECONDS, min(idle_deadline, hard_deadline) - time.monotonic())
        try:
            return proc.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            terminate_process_tree(proc)
            raise TimeoutError('COMPANION_TIMEOUT')
    finally:
        if proc.poll() is None:
            terminate_process_tree(proc)
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except OSError:
                pass


def remove_partial_downloads(output_dir, raw_filename):
    """Best-effort removal of yt-dlp partial files belonging to this download (matched by output stem)."""
    try:
        stem = sanitize_output_stem(raw_filename)
        if not stem:
            return
        prefixes = tuple({f'{stem}.', f'{RESTRICTED_STEM_UNSAFE_RE.sub("_", stem)}.'})
        for entry in Path(output_dir).iterdir():
            name = entry.name
            if not name.startswith(prefixes):
                continue
            if not (name.endswith(PARTIAL_FILE_SUFFIXES) or PARTIAL_FRAGMENT_MARKER in name):
                continue
            try:
                if entry.is_file():
                    entry.unlink()
            except OSError:
                continue
    except Exception:
        return


def handle_message(payload):
    """Processes one Native Messaging JSON request object and returns a response dict."""
    if not isinstance(payload, dict):
        return {'ok': False, 'error': 'COMPANION_FAILED'}

    action = payload.get('action', '')
    ytdlp_bin = shutil.which('yt-dlp') or ''
    ffmpeg_bin = shutil.which('ffmpeg') or ''

    if action == 'ping':
        version = query_ytdlp_version(ytdlp_bin)
        return {
            'ok': bool(ytdlp_bin and version),
            'hostVersion': HOST_VERSION,
            'ytDlpVersion': version,
            'ffmpegAvailable': bool(ffmpeg_bin),
            'error': '' if (ytdlp_bin and version) else 'YTDLP_NOT_FOUND',
        }

    if action == 'download':
        if not ytdlp_bin:
            return {'ok': False, 'error': 'YTDLP_NOT_FOUND'}
        animated_preset = str(payload.get('animatedPreset', '') or '').strip().lower()
        if animated_preset and animated_preset not in ALLOWED_ANIMATED_PRESETS:
            return {'ok': False, 'error': 'INVALID_PRESET'}
        if animated_preset and not ffmpeg_bin:
            return {'ok': False, 'error': 'FFMPEG_NOT_FOUND'}
        staging_dir = None
        out_dir = None
        salvage = False
        try:
            out_dir = resolve_output_dir()
            purge_stale_staging_dirs(out_dir)
            if animated_preset:
                staging_dir = tempfile.mkdtemp(prefix='mh_anim_src_')
                job_payload = payload
            else:
                staging_dir = create_staging_dir(out_dir)
                job_payload = build_staged_payload(payload)
                salvage = True
            cmd = build_ytdlp_command(ytdlp_bin, ffmpeg_bin, job_payload, Path(staging_dir))
            returncode = run_process_tree_bounded(
                cmd, DOWNLOAD_IDLE_TIMEOUT_SECONDS, DOWNLOAD_MAX_TOTAL_SECONDS
            )
            if returncode != 0:
                return {'ok': False, 'error': 'COMPANION_FAILED'}
            if animated_preset:
                downloaded = sorted(
                    (p for p in Path(staging_dir).iterdir() if p.is_file()),
                    key=lambda p: p.stat().st_size,
                    reverse=True,
                )
                if not downloaded:
                    return {'ok': False, 'error': 'COMPANION_FAILED'}
                final_path, under_limit = convert_file_to_animated_preset(
                    ffmpeg_bin,
                    downloaded[0],
                    out_dir,
                    animated_preset,
                    payload.get('filename', ''),
                    fit_mode=payload.get('fitMode', 'contain'),
                    start_sec=payload.get('startSec'),
                    duration_sec=payload.get('durationSec'),
                )
                return {
                    'ok': True,
                    'outputDir': str(out_dir),
                    'outputFile': str(final_path),
                    'underLimit': under_limit,
                }
            salvage = False
            response, keep_staging = publish_staged_downloads(staging_dir, out_dir, payload.get('filename', ''))
            if keep_staging:
                staging_dir = None
            return response
        except ValueError as exc:
            return {'ok': False, 'error': str(exc)}
        except TimeoutError:
            if not animated_preset and out_dir is not None:
                remove_partial_downloads(out_dir, payload.get('filename', ''))
            return {'ok': False, 'error': 'COMPANION_TIMEOUT'}
        except (OSError, RuntimeError, subprocess.SubprocessError):
            return {'ok': False, 'error': 'COMPANION_FAILED'}
        finally:
            # The process tree is dead here: run_process_tree_bounded never returns before that.
            if salvage and salvage_staged_downloads(staging_dir, out_dir, payload.get('filename', ''), False):
                staging_dir = None
            if staging_dir:
                discard_staging_dir(staging_dir)

    return {'ok': False, 'error': 'UNKNOWN_ACTION'}


def read_native_message(stream=None):
    """Reads one length-prefixed UTF-8 JSON message from stdin."""
    reader = stream or sys.stdin.buffer
    raw_len = reader.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack('<I', raw_len)[0]
    if msg_len == 0 or msg_len > MAX_MESSAGE_BYTES:
        return None
    raw_body = reader.read(msg_len)
    if not raw_body or len(raw_body) < msg_len:
        return None
    return json.loads(raw_body.decode('utf-8'))


def write_native_message(payload, stream=None):
    """Writes one length-prefixed UTF-8 JSON response to stdout."""
    writer = stream or sys.stdout.buffer
    encoded = json.dumps(payload, ensure_ascii=True).encode('utf-8')
    writer.write(struct.pack('<I', len(encoded)))
    writer.write(encoded)
    writer.flush()


def safe_write_native_message(payload, stream=None):
    """Writes a Native Messaging frame and returns False if the pipe is closed."""
    try:
        write_native_message(payload, stream)
        return True
    except (BrokenPipeError, OSError):
        return False


def terminate_process_tree(proc):
    """Terminates a subprocess and any child ffmpeg/yt-dlp processes without leaving orphans."""
    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
    except OSError:
        return
    try:
        if os.name == 'nt':
            subprocess.run(
                ['taskkill', '/PID', str(proc.pid), '/T', '/F'],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                shell=False,
                timeout=PROCESS_KILL_WAIT_SECONDS,
                check=False,
            )
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            try:
                proc.wait(timeout=PROCESS_KILL_WAIT_SECONDS)
                # A grandchild may outlive the leader of the group and still be writing.
                os.killpg(proc.pid, signal.SIGKILL)
                return
            except ProcessLookupError:
                return
            except subprocess.TimeoutExpired:
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except (OSError, ProcessLookupError, subprocess.SubprocessError):
        try:
            proc.kill()
        except OSError:
            pass
    try:
        proc.wait(timeout=PROCESS_KILL_WAIT_SECONDS)
    except (OSError, subprocess.SubprocessError):
        pass


def stream_download(
    payload,
    stream=None,
    stdin_stream=None,
    timeout_seconds=DOWNLOAD_IDLE_TIMEOUT_SECONDS,
    control_queue=None,
    max_total_seconds=DOWNLOAD_MAX_TOTAL_SECONDS,
):
    """Streams yt-dlp progress events over Native Messaging stdout.

    timeout_seconds is an idle timeout reset by every output line; max_total_seconds is a hard cap.
    """
    ytdlp_bin = shutil.which('yt-dlp') or ''
    ffmpeg_bin = shutil.which('ffmpeg') or ''
    if not ytdlp_bin:
        safe_write_native_message({'event': 'done', 'ok': False, 'error': 'YTDLP_NOT_FOUND'}, stream)
        return
    animated_preset = str(payload.get('animatedPreset', '') or '').strip().lower()
    if animated_preset and animated_preset not in ALLOWED_ANIMATED_PRESETS:
        safe_write_native_message({'event': 'done', 'ok': False, 'error': 'INVALID_PRESET'}, stream)
        return
    if animated_preset and not ffmpeg_bin:
        safe_write_native_message({'event': 'done', 'ok': False, 'error': 'FFMPEG_NOT_FOUND'}, stream)
        return

    # Never inherit the Native Messaging pipe: on Windows the child hangs while the host reads it.
    popen_kwargs = {
        'stdin': subprocess.DEVNULL,
        'stdout': subprocess.PIPE,
        'stderr': subprocess.STDOUT,
        'text': True,
        'encoding': 'utf-8',
        'errors': 'replace',
        'shell': False,
        **build_popen_group_kwargs(),
    }

    staging_dir = None
    proc = None
    # True while the working folder may hold finished files that have not been published.
    salvage = False
    # cancel_event stops the job; user_cancelled says the user no longer wants the file.
    cancel_event = threading.Event()
    user_cancelled = threading.Event()

    def discard_staging():
        nonlocal staging_dir, salvage
        if staging_dir and salvage:
            salvage = False
            # Nothing may still be writing when files are moved.
            terminate_process_tree(proc)
            if salvage_staged_downloads(staging_dir, out_dir, payload.get('filename', ''), user_cancelled.is_set()):
                staging_dir = None
        if staging_dir:
            discard_staging_dir(staging_dir, cancelled=user_cancelled.is_set())
            staging_dir = None

    def finish(message):
        # The client disconnects on 'done': the working folder must be gone before it is written.
        discard_staging()
        safe_write_native_message({'event': 'done', **message}, stream)

    try:
        out_dir = resolve_output_dir()
        purge_stale_staging_dirs(out_dir)
        if animated_preset:
            staging_dir = tempfile.mkdtemp(prefix='mh_anim_src_')
            job_payload = payload
        else:
            staging_dir = create_staging_dir(out_dir)
            job_payload = build_staged_payload(payload)
            salvage = True
        cmd = build_ytdlp_command(ytdlp_bin, ffmpeg_bin, job_payload, Path(staging_dir))
        proc = subprocess.Popen(cmd, **popen_kwargs)
    except ValueError as exc:
        finish({'ok': False, 'error': str(exc)})
        return
    except OSError:
        finish({'ok': False, 'error': 'COMPANION_FAILED'})
        return

    disconnect_event = threading.Event()
    done_event = threading.Event()
    line_queue = start_line_reader(proc)

    control_thread = None
    if control_queue is not None:
        def drain_control_queue():
            while not done_event.is_set():
                try:
                    kind, msg = control_queue.get(timeout=STREAM_POLL_INTERVAL_SECONDS)
                except queue.Empty:
                    continue
                if kind == 'eof' or kind == 'error':
                    control_queue.put((kind, msg))
                    disconnect_event.set()
                    cancel_event.set()
                    return
                if isinstance(msg, dict) and msg.get('action') == 'cancel':
                    user_cancelled.set()
                    cancel_event.set()
                    return

        control_thread = threading.Thread(target=drain_control_queue, daemon=True)
        control_thread.start()
    else:
        watch_stdin = stdin_stream if stdin_stream is not None else (sys.stdin.buffer if stream is None else None)
        if watch_stdin is not None:
            def read_control():
                while not done_event.is_set():
                    try:
                        msg = read_native_message(watch_stdin)
                    except (ValueError, OSError):
                        disconnect_event.set()
                        cancel_event.set()
                        return
                    if msg is None:
                        disconnect_event.set()
                        cancel_event.set()
                        return
                    if isinstance(msg, dict) and msg.get('action') == 'cancel':
                        user_cancelled.set()
                        cancel_event.set()
                        return

            threading.Thread(target=read_control, daemon=True).start()

    idle_seconds = max(MIN_TIMEOUT_SECONDS, float(timeout_seconds))
    hard_deadline = time.monotonic() + max(MIN_TIMEOUT_SECONDS, float(max_total_seconds))
    idle_deadline = time.monotonic() + idle_seconds
    last_percent = -1
    eof_reached = False
    cleanup_stem = '' if animated_preset else payload.get('filename', '')

    def fail_with_timeout():
        terminate_process_tree(proc)
        if not animated_preset:
            remove_partial_downloads(out_dir, cleanup_stem)
        finish({'ok': False, 'error': 'COMPANION_TIMEOUT'})

    try:
        while not eof_reached:
            if cancel_event.is_set():
                terminate_process_tree(proc)
                if not disconnect_event.is_set():
                    finish({'ok': False, 'error': 'CANCELLED'})
                return

            # The poll below always wakes within STREAM_POLL_INTERVAL_SECONDS even when the child is
            # silent (queue.get has a timeout), so both deadlines are re-checked on every iteration.
            now = time.monotonic()
            remaining = min(idle_deadline, hard_deadline) - now
            if remaining <= 0:
                fail_with_timeout()
                return

            try:
                line = line_queue.get(timeout=min(STREAM_POLL_INTERVAL_SECONDS, remaining))
            except queue.Empty:
                continue

            idle_deadline = time.monotonic() + idle_seconds
            if line is None:
                eof_reached = True
                break

            match = PROGRESS_PERCENT_RE.search(line)
            if match:
                pct = int(float(match.group(1)))
                if pct != last_percent:
                    last_percent = pct
                    if not safe_write_native_message({'event': 'progress', 'percent': pct}, stream):
                        # A closed pipe is a disconnection. A cancel sent just before it is still read.
                        if control_thread is not None:
                            control_thread.join(timeout=STREAM_POLL_INTERVAL_SECONDS * 2)
                        disconnect_event.set()
                        cancel_event.set()
                        terminate_process_tree(proc)
                        return

        remaining = max(MIN_TIMEOUT_SECONDS, min(idle_deadline, hard_deadline) - time.monotonic())
        try:
            code = proc.wait(timeout=remaining)
        except subprocess.TimeoutExpired:
            fail_with_timeout()
            return

        if cancel_event.is_set():
            if not disconnect_event.is_set():
                finish({'ok': False, 'error': 'CANCELLED'})
            return

        if code != 0:
            finish({'ok': False, 'error': 'COMPANION_FAILED'})
            return
        if animated_preset and staging_dir:
            downloaded = sorted(
                (p for p in Path(staging_dir).iterdir() if p.is_file()),
                key=lambda p: p.stat().st_size,
                reverse=True,
            )
            if not downloaded:
                finish({'ok': False, 'error': 'COMPANION_FAILED'})
                return
            try:
                final_path, under_limit = convert_file_to_animated_preset(
                    ffmpeg_bin,
                    downloaded[0],
                    out_dir,
                    animated_preset,
                    payload.get('filename', ''),
                    fit_mode=payload.get('fitMode', 'contain'),
                    start_sec=payload.get('startSec'),
                    duration_sec=payload.get('durationSec'),
                    cancel_event=cancel_event,
                    deadline=min(hard_deadline, time.monotonic() + ANIMATED_CONVERT_TIMEOUT_SECONDS),
                )
            except TimeoutError:
                finish({'ok': False, 'error': 'COMPANION_TIMEOUT'})
                return
            except RuntimeError as exc:
                err_code = str(exc) if str(exc) == 'CANCELLED' else 'ANIMATED_CONVERT_FAILED'
                if not (err_code == 'CANCELLED' and disconnect_event.is_set()):
                    finish({'ok': False, 'error': err_code})
                return
            except (OSError, subprocess.SubprocessError):
                finish({'ok': False, 'error': 'ANIMATED_CONVERT_FAILED'})
                return
            finish({
                'ok': True,
                'outputDir': str(out_dir),
                'outputFile': str(final_path),
                'underLimit': under_limit,
            })
            return
        salvage = False
        response, keep_staging = publish_staged_downloads(staging_dir, out_dir, payload.get('filename', ''))
        if keep_staging:
            staging_dir = None
        finish(response)
    finally:
        done_event.set()
        if control_thread is not None:
            control_thread.join(timeout=STREAM_POLL_INTERVAL_SECONDS * 2)
        if proc.poll() is None:
            terminate_process_tree(proc)
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except OSError:
                pass
        discard_staging()


def main():
    extend_search_path(os.environ, os.path.expanduser('~'))
    stdin_queue = queue.Queue()

    def stdin_reader():
        while True:
            try:
                msg = read_native_message()
            except (ValueError, OSError) as exc:
                stdin_queue.put(('error', exc))
                return
            if msg is None:
                stdin_queue.put(('eof', None))
                return
            stdin_queue.put(('msg', msg))

    threading.Thread(target=stdin_reader, daemon=True).start()

    while True:
        kind, payload = stdin_queue.get()
        if kind == 'error':
            safe_write_native_message({'ok': False, 'error': 'COMPANION_FAILED'})
            break
        if kind == 'eof':
            break
        message = payload
        if isinstance(message, dict) and message.get('action') == 'download' and message.get('streamProgress'):
            stream_download(message, control_queue=stdin_queue)
        else:
            response = handle_message(message)
            if not safe_write_native_message(response):
                break


if __name__ == '__main__':
    main()
