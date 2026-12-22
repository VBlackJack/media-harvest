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
import { applyFilenameTemplate } from '../src/shared/settings.js';
import {
  classifyMedia,
  classifyMseMime,
  cleanMediaTitle,
  resolveNamingTitle,
  deduplicateMedia,
  deriveFilenameStem,
  extractRasterDataUrlExtension,
  extractUrlExtension,
  isDownloadableMediaUrl,
  isHttpUrl,
  isMseUrl,
  isRasterImageDataUrl,
  isSvgDataUrl,
  normalizeMimeType,
  buildPageFolderName,
  sanitizeFilename
} from '../src/shared/media_classifier.js';
import { FILENAME_RULES, FILENAME_TEMPLATES, LIMITS, MEDIA_SOURCES, MEDIA_TYPES } from '../src/config/constants.js';

test('extractUrlExtension ignores query strings and handles missing extensions', () => {
  assert.equal(extractUrlExtension('https://video.twimg.com/ext_tw_video/123/pu/vid/1280x720/cat.mp4?tag=12'), 'mp4');
  assert.equal(extractUrlExtension('https://example.com/media/stream.m3u8?token=abc'), 'm3u8');
  assert.equal(extractUrlExtension('https://example.com/noext'), '');
  assert.equal(extractUrlExtension('blob:https://x.com/uuid'), '');
});

test('classifyMedia classifies videos, streams, images, and skips segments and blobs', () => {
  assert.deepEqual(
    classifyMedia('https://video.twimg.com/ext_tw_video/123/pl/cat.m3u8?tag=12'),
    { type: MEDIA_TYPES.STREAM, ext: 'm3u8', isStream: true }
  );
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/video', 'video/mp4; codecs="avc1"'),
    { type: MEDIA_TYPES.VIDEO, ext: 'mp4', isStream: false }
  );
  assert.deepEqual(
    classifyMedia('https://pbs.twimg.com/media/abc.jpg?format=jpg&name=large'),
    { type: MEDIA_TYPES.IMAGE, ext: 'jpg', isStream: false }
  );
  assert.equal(classifyMedia('https://video.twimg.com/seg_001.ts'), null);
  assert.equal(classifyMedia('https://video.twimg.com/seg_001.m4s'), null);
  assert.equal(classifyMedia('blob:https://x.com/1234-5678'), null);
});

test('sanitizeFilename strips invalid Windows characters and appends extension once', () => {
  assert.equal(sanitizeFilename('Cat: Video / Post? #1', 'mp4'), 'Cat_Video_Post_#1.mp4');
  assert.equal(sanitizeFilename('clip.mp4', 'mp4'), 'clip.mp4');
  assert.equal(sanitizeFilename('   ', 'jpg'), 'media.jpg');
});

test('deriveFilenameStem uses X status handle/id, URL stem, or page title fallback', () => {
  assert.equal(
    deriveFilenameStem(
      'https://video.twimg.com/ext_tw_video/2121651904099078267/pu/pl/cat.m3u8',
      'PunchingCat on X',
      'https://x.com/PunchingCat/status/2121651904099078267'
    ),
    'PunchingCat_2121651904099078267'
  );
  assert.equal(deriveFilenameStem('https://example.com/videos/funny_cat.mp4', 'X Post'), 'funny_cat');
  assert.equal(deriveFilenameStem('https://example.com/0123456789abcdef0123456789abcdef.mp4', 'Cat Post'), 'Cat Post');
});

test('deduplicateMedia merges metadata for identical URLs', () => {
  const merged = deduplicateMedia([
    { url: 'https://example.com/a.mp4', sizeBytes: 2048, width: 0, height: 0 },
    { url: 'https://example.com/a.mp4', sizeBytes: 0, width: 1280, height: 720, title: 'Cat' }
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sizeBytes, 2048);
  assert.equal(merged[0].width, 1280);
  assert.equal(merged[0].title, 'Cat');
});

test('normalizeMimeType and isHttpUrl validate inputs safely', () => {
  assert.equal(normalizeMimeType('Video/MP4; codecs="avc1"'), 'video/mp4');
  assert.equal(normalizeMimeType(null), '');
  assert.equal(isHttpUrl('https://example.com/a.mp4'), true);
  assert.equal(isHttpUrl('http://example.com/a.mp4'), true);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isHttpUrl('blob:https://x.com/1'), false);
  assert.equal(isHttpUrl(undefined), false);
});

test('classifyMedia rejects HTML/JSON error pages while keeping octet-stream and text/plain HLS', () => {
  assert.equal(classifyMedia('https://example.com/video.mp4', 'text/html; charset=utf-8'), null);
  assert.equal(classifyMedia('https://example.com/api.json', 'application/json'), null);
  assert.equal(classifyMedia('https://example.com/readme.mp4', 'text/plain'), null);
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/stream.m3u8', 'text/plain'),
    { type: MEDIA_TYPES.STREAM, ext: 'm3u8', isStream: true }
  );
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/clip.mp4', 'application/octet-stream'),
    { type: MEDIA_TYPES.VIDEO, ext: 'mp4', isStream: false }
  );
});

test('sanitizeFilename enforces MAX_FILENAME_LENGTH and handles missing extensions', () => {
  const longName = 'a'.repeat(LIMITS.MAX_FILENAME_LENGTH + 30);
  const sanitized = sanitizeFilename(longName, '');
  assert.equal(sanitized.length, LIMITS.MAX_FILENAME_LENGTH + '.bin'.length);
  assert.ok(sanitized.endsWith('.bin'));
});

test('deduplicateMedia preserves network stream metadata when DOM fallback shares URL', () => {
  const merged = deduplicateMedia([
    {
      url: 'https://cdn.example.com/live',
      type: MEDIA_TYPES.STREAM,
      ext: 'm3u8',
      isStream: true,
      source: MEDIA_SOURCES.NETWORK,
      mimeType: 'application/vnd.apple.mpegurl'
    },
    {
      url: 'https://cdn.example.com/live',
      type: MEDIA_TYPES.VIDEO,
      ext: '',
      isStream: false,
      source: MEDIA_SOURCES.DOM,
      width: 1280,
      height: 720
    }
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].type, MEDIA_TYPES.STREAM);
  assert.equal(merged[0].ext, 'm3u8');
  assert.equal(merged[0].isStream, true);
  assert.equal(merged[0].source, MEDIA_SOURCES.NETWORK);
  assert.equal(merged[0].width, 1280);
});

test('classifyMedia recognizes DASH .mpd streams with XML and dash+xml MIME types', () => {
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/live/manifest.mpd', 'application/dash+xml'),
    { type: MEDIA_TYPES.STREAM, ext: 'mpd', isStream: true }
  );
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/live/manifest.mpd', 'application/xml; charset=utf-8'),
    { type: MEDIA_TYPES.STREAM, ext: 'mpd', isStream: true }
  );
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/stream', 'application/dash+xml'),
    { type: MEDIA_TYPES.STREAM, ext: 'mpd', isStream: true }
  );
  assert.equal(classifyMedia('https://cdn.example.com/feed.rss', 'application/xml'), null);
});

test('classifyMedia recognizes subtitles and sanitizeFilename supports optional safe folders', () => {
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/subs/en.vtt', 'text/vtt; charset=utf-8'),
    { type: MEDIA_TYPES.SUBTITLE, ext: 'vtt', isStream: false }
  );
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/subs/fr.srt', 'text/plain'),
    { type: MEDIA_TYPES.SUBTITLE, ext: 'srt', isStream: false }
  );
  assert.deepEqual(
    classifyMedia('https://cdn.example.com/track', 'application/x-subrip'),
    { type: MEDIA_TYPES.SUBTITLE, ext: 'srt', isStream: false }
  );

  assert.equal(
    sanitizeFilename('example.com/Video Clip', 'mp4', { allowFolders: true }),
    'example.com/Video_Clip.mp4'
  );
  assert.equal(
    sanitizeFilename('../../secret/clip', 'mp4', { allowFolders: true }),
    'secret/clip.mp4'
  );
  assert.equal(
    sanitizeFilename('example.com/Video Clip', 'mp4', { allowFolders: false }),
    'example.com_Video_Clip.mp4'
  );
});

test('isMseUrl, classifyMseMime, and deduplicateMedia preserve MSE and referer metadata', () => {
  assert.equal(isMseUrl('mse://mse_123'), true);
  assert.equal(isMseUrl('https://cdn.example.com/v.mp4'), false);
  assert.deepEqual(classifyMseMime('video/webm; codecs="vp9"'), {
    type: MEDIA_TYPES.VIDEO,
    ext: 'webm',
    isStream: false,
    isMse: true
  });
  assert.deepEqual(classifyMseMime('audio/mp4; codecs="mp4a.40.2"'), {
    type: MEDIA_TYPES.AUDIO,
    ext: 'm4a',
    isStream: false,
    isMse: true
  });
  assert.equal(deriveFilenameStem('mse://mse_123', 'Concert Clip', 'https://example.com/watch'), 'Concert Clip');

  const merged = deduplicateMedia([
    {
      url: 'https://cdn.example.com/clip.mp4',
      type: MEDIA_TYPES.VIDEO,
      ext: 'mp4',
      isStream: false,
      source: MEDIA_SOURCES.DOM,
      referer: 'https://example.com/embed'
    },
    {
      url: 'https://cdn.example.com/clip.mp4',
      type: MEDIA_TYPES.VIDEO,
      ext: 'mp4',
      isStream: false,
      source: MEDIA_SOURCES.NETWORK,
      isMse: true,
      mseId: 'mse_9'
    }
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].referer, 'https://example.com/embed');
  assert.equal(merged[0].isMse, true);
  assert.equal(merged[0].mseId, 'mse_9');
});

test('isSvgDataUrl, isDownloadableMediaUrl, and deduplicateMedia handle SVG data URIs', () => {
  const svgUrl = 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E';
  assert.equal(isSvgDataUrl(svgUrl), true);
  assert.equal(isSvgDataUrl('data:image/png;base64,AAAA'), false);
  assert.equal(isDownloadableMediaUrl(svgUrl), true);
  assert.equal(isDownloadableMediaUrl('https://cdn.example.com/a.webp'), true);
  assert.equal(isDownloadableMediaUrl('ftp://cdn.example.com/a.webp'), false);
  assert.deepEqual(classifyMedia(svgUrl, ''), {
    type: MEDIA_TYPES.IMAGE,
    ext: 'svg',
    isStream: false
  });
  assert.equal(deriveFilenameStem(svgUrl, 'Brand Logo', 'https://example.com'), 'Brand Logo');

  const mergedSvg = deduplicateMedia([
    {
      url: svgUrl,
      type: MEDIA_TYPES.IMAGE,
      ext: 'svg',
      isStream: false,
      source: MEDIA_SOURCES.DOM
    },
    {
      url: svgUrl,
      type: MEDIA_TYPES.IMAGE,
      ext: 'svg',
      isStream: false,
      source: MEDIA_SOURCES.DOM,
      svgMarkup: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>'
    }
  ]);
  assert.equal(mergedSvg.length, 1);
  assert.ok(mergedSvg[0].svgMarkup.includes('<svg'));
});

test('isRasterImageDataUrl, extractRasterDataUrlExtension, and classifyMedia handle canvas/raster data URIs', () => {
  const pngUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk';
  const webpUri = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ';
  const jpegUri = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';

  assert.equal(isRasterImageDataUrl(pngUri), true);
  assert.equal(isRasterImageDataUrl('data:image/svg+xml;charset=utf-8,%3Csvg/%3E'), false);
  assert.equal(isRasterImageDataUrl('data:text/html;base64,PGgxPg=='), false);
  assert.equal(extractRasterDataUrlExtension(pngUri), 'png');
  assert.equal(extractRasterDataUrlExtension(webpUri), 'webp');
  assert.equal(extractRasterDataUrlExtension(jpegUri), 'jpg');

  assert.equal(isDownloadableMediaUrl(pngUri), true);
  assert.equal(isDownloadableMediaUrl('data:text/plain;base64,SGVsbG8='), false);
  assert.deepEqual(classifyMedia(pngUri, ''), {
    type: MEDIA_TYPES.IMAGE,
    ext: 'png',
    isStream: false
  });
  assert.equal(extractUrlExtension(webpUri), 'webp');
  assert.equal(deriveFilenameStem(pngUri, 'Snapshot', 'https://example.com/art'), 'Snapshot');
});

test('sanitizeFilename keeps a reserved stem within the length cap after the underscore prefix', () => {
  const capped = sanitizeFilename('con.'.padEnd(200, 'x'), 'mp4');
  const stem = capped.slice(0, -'.mp4'.length);
  assert.ok(stem.startsWith('_con.'), stem);
  assert.equal(stem.length, 96);
  const reserved = sanitizeFilename('con', 'mp4');
  assert.equal(reserved, '_con.mp4');
});

test('sanitizeFilename neutralizes Windows reserved names, leading dots, tilde, and Unicode format characters', () => {
  assert.equal(sanitizeFilename('CON.txt', 'mp4'), '_CON.txt.mp4');
  assert.equal(sanitizeFilename('nul', 'mp4'), '_nul.mp4');
  assert.equal(sanitizeFilename('Console', 'mp4'), 'Console.mp4');
  assert.equal(sanitizeFilename('.hidden', 'mp4'), 'hidden.mp4');
  assert.equal(sanitizeFilename('..  . spaced', 'mp4'), 'spaced.mp4');
  assert.equal(sanitizeFilename('a~b', 'mp4'), 'a_b.mp4');
  // Zero-width joiner inside an emoji sequence must not reach Chrome as a raw format character
  const zwjName = sanitizeFilename('clip \u{1F468}\u200D\u{1F469} end', 'mp4');
  assert.ok(!/\p{Cf}/u.test(zwjName), zwjName);
  assert.ok(!zwjName.includes('\u200D'));
  assert.equal(sanitizeFilename('del\x7Fchar', 'mp4'), 'del_char.mp4');
  assert.equal(
    sanitizeFilename('CON/clip', 'mp4', { allowFolders: true }),
    '_CON/clip.mp4'
  );
});

const LONE_SURROGATE_PATTERN = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test('sanitizeFilename never leaves a lone surrogate when the cut falls inside an emoji', () => {
  const name = `${'a'.repeat(LIMITS.MAX_FILENAME_LENGTH - 1)}\u{1F600}tail`;
  const cleaned = sanitizeFilename(name, 'mp4');
  assert.equal(LONE_SURROGATE_PATTERN.test(cleaned), false);
  assert.ok(cleaned.endsWith('.mp4'));
  const folder = sanitizeFilename(`${'b'.repeat(LIMITS.MAX_FILENAME_LENGTH - 1)}\u{1F600}x/leaf`, 'mp4', { allowFolders: true });
  assert.equal(LONE_SURROGATE_PATTERN.test(folder), false);
});

test('sanitizeFilename keeps a whole emoji that ends exactly at the limit', () => {
  const stem = `${'a'.repeat(LIMITS.MAX_FILENAME_LENGTH - 2)}\u{1F600}`;
  assert.equal(sanitizeFilename(`${stem}tail`, 'mp4'), `${stem}.mp4`);
});

const ALPS_TITLE = 'Les Alpes en hiver - épisode 3';
const nameOf = (file, mediaType, title = ALPS_TITLE) => deriveFilenameStem(
  `https://cdn.example.com/v/${file}`,
  title,
  'https://example.com/watch',
  { mediaType }
);

test('deriveFilenameStem percent-decodes the last segment once and never lets it create a folder', () => {
  const cases = [
    ['Mon%20%C3%A9t%C3%A9%202026.jpg', 'Mon été 2026'],
    ['Mon%20e%CC%81te%CC%81.jpg', 'Mon été'],
    ['users%2F123%2Fbeach.jpg', 'beach'],
    ['dir%5Cbeach.jpg', 'beach'],
    ['50%25%2520off.jpg', '50%%20off'],
    ['broken%E9name.jpg', 'broken%E9name']
  ];
  for (const [file, expected] of cases) {
    assert.equal(nameOf(file, MEDIA_TYPES.IMAGE), expected, file);
  }
});

test('deriveFilenameStem reads the file name behind a generic endpoint from the query', () => {
  const cases = [
    ['image?url=%2Fstatic%2Fbeach.jpg&w=640', 'beach'],
    ['img?src=https%3A%2F%2Fimg.example.com%2Fa%2FMon%2520chat.png%3Fsig%3D1', 'Mon chat'],
    ['photo?file=summer%20day.webp', 'summer day'],
    ['download?url=https%3A%2F%2Fexample.com%2Fdownload&filename=report.pdf', 'report'],
    ['download?url=&id=42', 'download'],
    ['media', 'media']
  ];
  for (const [file, expected] of cases) {
    assert.equal(nameOf(file, MEDIA_TYPES.IMAGE), expected, file);
  }
  assert.equal(nameOf('download?filename=video.mp4', MEDIA_TYPES.VIDEO), ALPS_TITLE);
});

test('deriveFilenameStem gives a video or stream with a technical name the page title', () => {
  const technical = [
    'master.m3u8', 'index', 'playlist', 'manifest.mpd', 'stream.mpd', 'chunklist_w1836_b2800000', 'chunk',
    'videoplayback', 'video.mp4', 'Source.mp4', 'output.mp4', 'main.mp4', 'default.mp4', 'movie.mp4', 'play',
    'file.mp4', 'media.mp4', 'prog_index.m3u8', '1b4e28ba-2fa1-11d2-883f-0016d3cca427.mp4'
  ];
  for (const file of technical) {
    assert.equal(nameOf(file, MEDIA_TYPES.VIDEO), ALPS_TITLE, file);
    assert.equal(nameOf(file, MEDIA_TYPES.STREAM), ALPS_TITLE, file);
  }
  const qualities = [['1080p.mp4', '1080p'], ['720.mp4', '720p'], ['1920x1080.mp4', '1920x1080'], ['480P.mp4', '480P']];
  for (const [file, quality] of qualities) {
    assert.equal(nameOf(file, MEDIA_TYPES.VIDEO), `${ALPS_TITLE}_${quality}`, file);
  }
  for (const file of ['chunklists.mp4', 'masterclass.mp4', 'video_tour.mp4', '12345.mp4']) {
    assert.equal(nameOf(file, MEDIA_TYPES.VIDEO), file.replace('.mp4', ''), file);
  }
});

test('deriveFilenameStem keeps the names of images, audio and untitled media', () => {
  const kept = ['001', 'main', '1080', 'index', 'video', '1b4e28ba-2fa1-11d2-883f-0016d3cca427'];
  for (const stem of kept) {
    assert.equal(nameOf(`${stem}.jpg`, MEDIA_TYPES.IMAGE), stem, stem);
    assert.equal(nameOf(`${stem}.mp3`, MEDIA_TYPES.AUDIO), stem, stem);
    assert.equal(nameOf(`${stem}.mp4`, MEDIA_TYPES.VIDEO, ''), stem, stem);
  }
  assert.equal(nameOf('ab.jpg', MEDIA_TYPES.IMAGE, ''), 'ab');
  assert.equal(deriveFilenameStem('https://example.com/', ''), 'media');
});

test('deriveFilenameStem puts a short number after the title', () => {
  assert.equal(nameOf('1.jpg', MEDIA_TYPES.IMAGE), `${ALPS_TITLE}_01`);
  assert.equal(nameOf('42.mp3', MEDIA_TYPES.AUDIO), `${ALPS_TITLE}_42`);
  assert.equal(nameOf('7.mp4', MEDIA_TYPES.VIDEO), `${ALPS_TITLE}_07`);
  assert.equal(nameOf('ab.jpg', MEDIA_TYPES.IMAGE), ALPS_TITLE);
});

test('sanitizeFilename replaces C1 controls and noncharacters', () => {
  assert.equal(sanitizeFilename('a\u0085b\u009fc\ufdd0d\uffffe\u{1fffe}f', 'mp4'), 'a_b_c_d_e_f.mp4');
});

test('sanitizeFilename leaves no dot or space at the end of a cut name', () => {
  const head = 'a'.repeat(LIMITS.MAX_FILENAME_LENGTH - 2);
  assert.equal(sanitizeFilename(`${head}. tail`, 'mp4'), `${head}.mp4`);
});

test('sanitizeFilename caps the leaf at the UTF-8 byte limit without cutting a code point', () => {
  const bytes = (text) => new TextEncoder().encode(text).length;
  const japanese = sanitizeFilename('\u65e5'.repeat(LIMITS.MAX_FILENAME_LENGTH), 'mp4');
  assert.equal(japanese, `${'\u65e5'.repeat(78)}.mp4`);
  assert.ok(bytes(japanese) <= LIMITS.MAX_FILENAME_LEAF_BYTES);

  const emoji = sanitizeFilename(`${'\u{1F600}'.repeat(LIMITS.MAX_FILENAME_LENGTH)}`, 'webm');
  assert.ok(bytes(emoji) <= LIMITS.MAX_FILENAME_LEAF_BYTES);
  assert.equal(emoji.isWellFormed(), true);

  const named = sanitizeFilename(`${'\u65e5'.repeat(90)}.MP4`, 'mp4');
  assert.ok(bytes(named) <= LIMITS.MAX_FILENAME_LEAF_BYTES);
  assert.ok(named.endsWith('.mp4'));
  assert.equal(sanitizeFilename('Holiday.MP4', 'mp4'), 'Holiday.MP4');

  const nested = sanitizeFilename(`example.com/${'\u65e5'.repeat(90)}`, 'mp4', { allowFolders: true });
  assert.equal(nested, `example.com/${'\u65e5'.repeat(78)}.mp4`);
});

test('cleanMediaTitle removes a leading notification counter and nothing else', () => {
  assert.equal(cleanMediaTitle('(3) Alps in winter'), 'Alps in winter');
  assert.equal(cleanMediaTitle(' (20+) Alps '), 'Alps');
  for (const title of ['(500) Days of Summer', 'Alps (2)', '(3)Alps', '(new) Alps']) {
    assert.equal(cleanMediaTitle(title), title, title);
  }
  assert.equal(cleanMediaTitle(undefined), '');
});

test('resolveNamingTitle prefers the page title over an action or quality link text', () => {
  const labels = ['Download', 'TÉLÉCHARGER', 'te\u0301le\u0301charger', 'Play', ' Lire ', '1080p', 'HD', 'MP4', '1920x1080'];
  for (const label of labels) {
    assert.equal(resolveNamingTitle(label, '(2) Alps'), 'Alps', label);
  }
  for (const title of ['Download the map', 'Playground', 'HD footage', '(4) Sunset']) {
    assert.equal(resolveNamingTitle(title, 'Alps'), cleanMediaTitle(title), title);
  }
  assert.equal(resolveNamingTitle('', '(2) Alps'), 'Alps');
  assert.equal(resolveNamingTitle('Download', ''), '');
});

test('deriveFilenameStem reads a bare number as a quality only when it is a video height', () => {
  const cases = [
    ['001.mp4', '001'], ['2024.mp4', '2024'], ['0720.mp4', '0720'], ['720.mp4', '720p'],
    ['4320.mp4', '4320p'], ['999p.mp4', '999p']
  ];
  for (const [file, suffix] of cases) {
    assert.equal(nameOf(file, MEDIA_TYPES.VIDEO), `${ALPS_TITLE}_${suffix}`, file);
    assert.equal(nameOf(file, MEDIA_TYPES.STREAM), `${ALPS_TITLE}_${suffix}`, file);
  }
  for (const label of ['720', '1080p', '999p']) {
    assert.equal(resolveNamingTitle(label, 'Alps'), 'Alps', label);
  }
  for (const title of ['2024', '001']) {
    assert.equal(resolveNamingTitle(title, 'Alps'), title, title);
  }
});

test('the suffix of a long title survives sanitizing and the filename templates', () => {
  const longTitles = [
    'Les Alpes en hiver '.repeat(8).slice(0, 150),
    '\u65e5'.repeat(150),
    '\u{1F600}'.repeat(75)
  ];
  const templates = [FILENAME_TEMPLATES.DEFAULT, FILENAME_TEMPLATES.HOST_STEM, FILENAME_TEMPLATES.DATE_STEM];
  for (const title of longTitles) {
    for (const template of templates) {
      for (const [first, second] of [['1080p', '720p'], ['001', '002'], ['1', '2']]) {
        const finalName = (file) => sanitizeFilename(applyFilenameTemplate(template, {
          stem: nameOf(`${file}.mp4`, MEDIA_TYPES.VIDEO, title),
          pageUrl: 'https://www.example.com/watch'
        }), 'mp4');
        const one = finalName(first);
        const two = finalName(second);
        assert.notEqual(one, two, `${template} ${first}`);
        assert.ok(two.endsWith(`_${second.padStart(2, '0')}.mp4`), two);
        assert.equal(two.isWellFormed(), true);
      }
    }
  }
});

test('the title is cut only to make room for a suffix, without a dangling end', () => {
  const room = FILENAME_RULES.MAX_TITLE_WITH_SUFFIX_LENGTH - '_720p'.length;
  const title = `${'a'.repeat(room - 2)}. tail`;
  assert.equal(nameOf('720.mp4', MEDIA_TYPES.VIDEO, title), `${'a'.repeat(room - 2)}_720p`);
  assert.equal(nameOf('master.m3u8', MEDIA_TYPES.STREAM, title), title);
});

test('deriveFilenameStem keeps a short stem written outside ASCII', () => {
  const stemOf = (name) => deriveFilenameStem(`https://cdn.example.com/${encodeURIComponent(name)}.jpg`, 'Page');
  assert.equal(stemOf('\u732b'), '\u732b');
  assert.equal(stemOf('\u6771\u4eac'), '\u6771\u4eac');
  assert.equal(stemOf('ab'), 'Page');
});

test('deriveFilenameStem reads a query address full of slashes in linear time', () => {
  const url = `https://cdn.example.com/image?url=https://a.b/${'/'.repeat(100000)}x`;
  const started = Date.now();
  assert.equal(deriveFilenameStem(url, 'Page'), 'Page');
  // Linear work takes milliseconds and a quadratic scan well over ten seconds: the bound is very wide.
  assert.ok(Date.now() - started < 4000);
});

test('sanitizeFilename handles a long run of dots in linear time', () => {
  const started = Date.now();
  sanitizeFilename(`a${'.'.repeat(100000)}a`, 'jpg');
  // Linear work takes milliseconds and a quadratic scan many seconds: the bound is very wide.
  assert.ok(Date.now() - started < 4000);
});

test('buildPageFolderName handles a title and an address full of slashes in linear time', () => {
  const slashes = `${'/'.repeat(100000)}x`;
  const started = Date.now();
  buildPageFolderName(slashes, [`https://example.com/${slashes}`]);
  // Linear work takes milliseconds and a quadratic scan many seconds: the bound is very wide.
  assert.ok(Date.now() - started < 4000);
});

test('buildPageFolderName knows a long title for the address it was cut from', () => {
  const address = `example.com/${'segment/'.repeat(100)}end`;
  assert.equal(buildPageFolderName(address, [`https://${address}`]), '');
});

test('buildPageFolderName removes counters and play markers and cleans the rest', () => {
  for (const prefix of ['(3) ', '(12+) ', '(128) ', '[2] ', '\u25B6 ', '\u25B6\uFE0F (4) ']) {
    assert.equal(buildPageFolderName(`${prefix}Holiday photos`), 'Holiday_photos', JSON.stringify(prefix));
  }
  assert.equal(buildPageFolderName('(500) Days: of/Summer\\..'), 'Days_of_Summer');
  assert.equal(buildPageFolderName('CON'), '_CON');
});

test('buildPageFolderName cuts to the folder limit without a trailing separator or half a pair', () => {
  const head = 'a'.repeat(LIMITS.MAX_PAGE_FOLDER_LENGTH - 1);
  for (const tail of ['. tail', ' tail', '_tail', '\u{1F600}tail']) {
    assert.equal(buildPageFolderName(`${head}${tail}`), head, JSON.stringify(tail));
  }
});

test('buildPageFolderName defuses the endings a browser refuses on a folder', () => {
  assert.equal(buildPageFolderName('Shortcut.lnk'), 'Shortcut_lnk');
  assert.equal(buildPageFolderName('printer.LOCAL'), 'printer_LOCAL');
  assert.equal(buildPageFolderName('desk.scf'), 'desk_scf');
});

test('buildPageFolderName gives nothing for an unusable title', () => {
  const address = 'https://www.example.com/watch?v=1';
  for (const title of ['', '   ', '(3) ', '...', 'example.com/watch?v=1', 'www.example.com/watch?v=1', address]) {
    assert.equal(buildPageFolderName(title, [address]), '', JSON.stringify(title));
  }
});
