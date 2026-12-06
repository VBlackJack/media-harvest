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
import { DOWNLOAD_CATEGORIES, STREAM_SAVER_PICKER } from '../src/config/constants.js';
import {
  applyDownloadFolder,
  getDownloadFolder,
  getStreamSaverPickerOptions,
  resolveArchiveCategory,
  resolveDownloadCategory
} from '../src/shared/download_folders.js';

const C = DOWNLOAD_CATEGORIES;

test('resolveDownloadCategory covers the category matrix', () => {
  assert.equal(resolveDownloadCategory({ hint: C.SUBTITLE, ext: 'mp4', audioOnly: true }), C.SUBTITLE);
  assert.equal(resolveDownloadCategory({ hint: 'bogus', ext: 'mp4' }), C.VIDEO);
  assert.equal(resolveDownloadCategory({ audioOnly: true, ext: 'webm' }), C.AUDIO);
  assert.equal(resolveDownloadCategory({ mediaType: 'audio', ext: 'webm' }), C.AUDIO);
  assert.equal(resolveDownloadCategory({ ext: 'GIF' }), C.ANIMATED);
  assert.equal(resolveDownloadCategory({ ext: 'webp' }), C.IMAGE);
  assert.equal(resolveDownloadCategory({ ext: 'png' }), C.IMAGE);
  assert.equal(resolveDownloadCategory({ ext: 'mp3' }), C.AUDIO);
  assert.equal(resolveDownloadCategory({ ext: 'vtt' }), C.SUBTITLE);
  assert.equal(resolveDownloadCategory({ ext: 'srt' }), C.SUBTITLE);
  assert.equal(resolveDownloadCategory({ ext: 'ts' }), C.VIDEO);
  assert.equal(resolveDownloadCategory({ ext: 'mp4' }), C.VIDEO);
  assert.equal(resolveDownloadCategory({ ext: 'zip' }), '');
  assert.equal(resolveDownloadCategory({ ext: 'bin' }), '');
  assert.equal(resolveDownloadCategory({ mediaType: 'stream' }), C.VIDEO);
  assert.equal(resolveDownloadCategory({ mediaType: 'video', ext: 'bin' }), C.VIDEO);
  assert.equal(resolveDownloadCategory({ mediaType: 'image' }), C.IMAGE);
  assert.equal(resolveDownloadCategory({ mediaType: 'audio' }), C.AUDIO);
  assert.equal(resolveDownloadCategory({ mediaType: 'subtitle', ext: 'bin' }), C.SUBTITLE);
  assert.equal(resolveDownloadCategory({}), '');
  assert.equal(resolveDownloadCategory(), '');
});

test('resolveArchiveCategory returns only a common non-empty category', () => {
  assert.equal(resolveArchiveCategory([C.IMAGE, C.IMAGE, C.IMAGE]), C.IMAGE);
  assert.equal(resolveArchiveCategory([C.IMAGE, C.VIDEO]), '');
  assert.equal(resolveArchiveCategory(['', '']), '');
  assert.equal(resolveArchiveCategory([]), '');
});

test('getDownloadFolder reads the per-category setting', () => {
  const settings = { downloadFolderVideo: 'Media/Videos', downloadFolderImage: '' };
  assert.equal(getDownloadFolder(settings, C.VIDEO), 'Media/Videos');
  assert.equal(getDownloadFolder(settings, C.IMAGE), '');
  assert.equal(getDownloadFolder(settings, C.AUDIO), '');
  assert.equal(getDownloadFolder(settings, 'bogus'), '');
  assert.equal(getDownloadFolder(null, C.VIDEO), '');
});

test('applyDownloadFolder prefixes only when a folder is set', () => {
  assert.equal(applyDownloadFolder('clip.mp4', 'Videos'), 'Videos/clip.mp4');
  assert.equal(applyDownloadFolder('clip.mp4', 'a/b'), 'a/b/clip.mp4');
  assert.equal(applyDownloadFolder('clip.mp4', ''), 'clip.mp4');
});

test('getStreamSaverPickerOptions depends on the video folder only', () => {
  assert.deepEqual(
    getStreamSaverPickerOptions({ downloadFolderVideo: 'Videos' }),
    { startIn: STREAM_SAVER_PICKER.START_IN, id: STREAM_SAVER_PICKER.ID }
  );
  assert.equal(getStreamSaverPickerOptions({ downloadFolderVideo: '' }), null);
  assert.equal(getStreamSaverPickerOptions({ downloadFolderImage: 'Pics' }), null);
  assert.equal(getStreamSaverPickerOptions(null), null);
});
