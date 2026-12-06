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

import {
  AUDIO_EXTENSIONS,
  DEFAULT_FILENAMES,
  DOWNLOAD_CATEGORIES,
  DOWNLOAD_FOLDER_SETTING_KEYS,
  IMAGE_EXTENSIONS,
  MEDIA_TYPES,
  STREAM_SAVER_PICKER,
  SUBTITLE_EXTENSIONS,
  VIDEO_EXTENSIONS
} from '../config/constants.js';

const VALID_CATEGORIES = new Set(Object.values(DOWNLOAD_CATEGORIES));
const ANIMATED_EXTENSION = DEFAULT_FILENAMES.GIF_EXT;
const TRANSPORT_STREAM_EXTENSION = DEFAULT_FILENAMES.HLS_TS_EXT;
const IMAGE_EXTENSION_SET = new Set(IMAGE_EXTENSIONS);
const AUDIO_EXTENSION_SET = new Set(AUDIO_EXTENSIONS);
const SUBTITLE_EXTENSION_SET = new Set(SUBTITLE_EXTENSIONS);
const VIDEO_EXTENSION_SET = new Set([...VIDEO_EXTENSIONS, TRANSPORT_STREAM_EXTENSION]);

/**
 * Maps a lower-cased file extension to a download category, or '' when unknown.
 * @param {string} ext
 * @returns {string}
 */
function categoryFromExtension(ext) {
  if (ext === ANIMATED_EXTENSION) {
    return DOWNLOAD_CATEGORIES.ANIMATED;
  }
  if (IMAGE_EXTENSION_SET.has(ext)) {
    return DOWNLOAD_CATEGORIES.IMAGE;
  }
  if (AUDIO_EXTENSION_SET.has(ext)) {
    return DOWNLOAD_CATEGORIES.AUDIO;
  }
  if (SUBTITLE_EXTENSION_SET.has(ext)) {
    return DOWNLOAD_CATEGORIES.SUBTITLE;
  }
  if (VIDEO_EXTENSION_SET.has(ext)) {
    return DOWNLOAD_CATEGORIES.VIDEO;
  }
  return '';
}

/**
 * Resolves the download category of a media item.
 * @param {{ hint?: string, audioOnly?: boolean, ext?: string, mediaType?: string }} [info]
 * @returns {string} A DOWNLOAD_CATEGORIES value, or '' when unknown.
 */
export function resolveDownloadCategory({ hint = '', audioOnly = false, ext = '', mediaType = '' } = {}) {
  if (VALID_CATEGORIES.has(hint)) {
    return hint;
  }
  if (audioOnly) {
    return DOWNLOAD_CATEGORIES.AUDIO;
  }
  const extCategory = categoryFromExtension(String(ext || '').toLowerCase());
  if (extCategory === DOWNLOAD_CATEGORIES.VIDEO && mediaType === MEDIA_TYPES.AUDIO) {
    return DOWNLOAD_CATEGORIES.AUDIO;
  }
  if (extCategory) {
    return extCategory;
  }
  switch (mediaType) {
    case MEDIA_TYPES.VIDEO:
    case MEDIA_TYPES.STREAM:
      return DOWNLOAD_CATEGORIES.VIDEO;
    case MEDIA_TYPES.IMAGE:
      return DOWNLOAD_CATEGORIES.IMAGE;
    case MEDIA_TYPES.AUDIO:
      return DOWNLOAD_CATEGORIES.AUDIO;
    case MEDIA_TYPES.SUBTITLE:
      return DOWNLOAD_CATEGORIES.SUBTITLE;
    default:
      return '';
  }
}

/**
 * Returns the common category of an archive's entries, or '' when mixed or empty.
 * @param {string[]} categories
 * @returns {string}
 */
export function resolveArchiveCategory(categories) {
  if (!Array.isArray(categories) || categories.length === 0) {
    return '';
  }
  const first = categories[0];
  if (!first || !categories.every((category) => category === first)) {
    return '';
  }
  return first;
}

/**
 * Returns the configured download subfolder for a category, or ''.
 * @param {object | null | undefined} settings
 * @param {string} category
 * @returns {string}
 */
export function getDownloadFolder(settings, category) {
  const key = DOWNLOAD_FOLDER_SETTING_KEYS[category];
  const value = key && settings ? settings[key] : '';
  return typeof value === 'string' ? value : '';
}

/**
 * Prefixes a filename with a download subfolder when one is set.
 * @param {string} filename
 * @param {string} folder
 * @returns {string}
 */
export function applyDownloadFolder(filename, folder) {
  return folder ? `${folder}/${filename}` : filename;
}

/**
 * Returns File System Access picker options for the stream saver, or null when no video folder is set.
 * @param {object | null | undefined} settings
 * @returns {{ startIn: string, id: string } | null}
 */
export function getStreamSaverPickerOptions(settings) {
  if (!settings || !settings.downloadFolderVideo) {
    return null;
  }
  return { startIn: STREAM_SAVER_PICKER.START_IN, id: STREAM_SAVER_PICKER.ID };
}
