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

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { FIREFOX_BACKGROUND_PAGE_PATH } from '../src/config/constants.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const INCLUDE_ROOTS = ['_locales', 'assets', 'src'];
const SUPPORTED_TARGETS = ['chromium', 'firefox'];
const DEFAULT_TARGET = 'chromium';
const MANIFEST_NAME = 'manifest.json';
const ALLOWED_FILE_MODES = new Set(['100644', '100755']);
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const GIT_ENV_VARS_TO_DROP = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES'
];

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let j = 0; j < 8; j += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

/**
 * Computes standard 32-bit CRC checksum for a Buffer.
 * @param {Buffer} buffer
 * @returns {number}
 */
function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Recursively collects file entries from a directory.
 * @param {string} dir
 * @param {string} baseRel
 * @returns {Array<{ relPath: string, absPath: string }>}
 */
function collectFiles(dir, baseRel = '') {
  const entries = [];
  if (!fs.existsSync(dir)) {
    return entries;
  }
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const itemRel = baseRel ? `${baseRel}/${item.name}` : item.name;
    const absPath = path.join(dir, item.name);
    if (item.isDirectory()) {
      entries.push(...collectFiles(absPath, itemRel));
    } else if (item.isFile()) {
      entries.push({ relPath: itemRel, absPath });
    }
  }
  return entries;
}

/**
 * Encodes a collection of files into a standard ZIP archive Buffer.
 * @param {Array<{ zipPath: string, data: Buffer }>} files
 * @returns {Buffer}
 */
function createZipBuffer(files) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const file of files) {
    const rawData = file.data;
    const rawCrc = crc32(rawData);
    const uncompressedSize = rawData.length;

    const deflated = zlib.deflateRawSync(rawData);
    const useDeflate = deflated.length < uncompressedSize;
    const compressedData = useDeflate ? deflated : rawData;
    const compressionMethod = useDeflate ? 8 : 0;
    const compressedSize = compressedData.length;

    const nameBuffer = Buffer.from(file.zipPath, 'utf8');

    // Local file header (30 bytes + name length)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);         // version needed to extract (2.0)
    localHeader.writeUInt16LE(0, 6);          // general purpose bit flag
    localHeader.writeUInt16LE(compressionMethod, 8);
    localHeader.writeUInt16LE(0, 10);         // last mod file time
    localHeader.writeUInt16LE(0, 12);         // last mod file date
    localHeader.writeUInt32LE(rawCrc, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuffer.length, 26);
    localHeader.writeUInt16LE(0, 28);         // extra field length

    const localRecord = Buffer.concat([localHeader, nameBuffer, compressedData]);
    localChunks.push(localRecord);

    // Central directory header (46 bytes + name length)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4);          // version made by
    centralHeader.writeUInt16LE(20, 6);          // version needed
    centralHeader.writeUInt16LE(0, 8);           // flag
    centralHeader.writeUInt16LE(compressionMethod, 10);
    centralHeader.writeUInt16LE(0, 12);          // time
    centralHeader.writeUInt16LE(0, 14);          // date
    centralHeader.writeUInt32LE(rawCrc, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt16LE(0, 30);          // extra field length
    centralHeader.writeUInt16LE(0, 32);          // comment length
    centralHeader.writeUInt16LE(0, 34);          // disk number start
    centralHeader.writeUInt16LE(0, 36);          // internal file attributes
    centralHeader.writeUInt32LE(0, 38);          // external file attributes
    centralHeader.writeUInt32LE(offset, 42);     // relative offset of local header

    centralChunks.push(Buffer.concat([centralHeader, nameBuffer]));
    offset += localRecord.length;
  }

  const centralDirBuffer = Buffer.concat(centralChunks);
  const centralDirOffset = offset;
  const centralDirSize = centralDirBuffer.length;

  // End of central directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);                     // disk number
  eocd.writeUInt16LE(0, 6);                     // disk with start of central dir
  eocd.writeUInt16LE(files.length, 8);          // total entries on this disk
  eocd.writeUInt16LE(files.length, 10);         // total entries
  eocd.writeUInt32LE(centralDirSize, 12);       // size of central directory
  eocd.writeUInt32LE(centralDirOffset, 16);     // offset of start of central dir
  eocd.writeUInt16LE(0, 20);                    // zip comment length

  return Buffer.concat([...localChunks, centralDirBuffer, eocd]);
}

/**
 * Builds an environment for git child processes that ignores any repository
 * selection inherited from the caller (hooks, worktrees, CI wrappers).
 * @returns {NodeJS.ProcessEnv}
 */
function buildGitEnv() {
  const env = { ...process.env };
  for (const name of GIT_ENV_VARS_TO_DROP) {
    delete env[name];
  }
  return env;
}

/**
 * Reads the packaged file set (manifest.json plus the include roots) from the
 * HEAD tree of the repository rooted at rootDir, never from the working tree.
 * Returns null when git is unavailable (missing binary, not a repository root,
 * no HEAD). Throws for real errors (unsupported file mode, missing blob).
 * @param {string} rootDir
 * @returns {Array<{ zipPath: string, data: Buffer }> | null}
 */
function readTrackedFiles(rootDir) {
  const env = buildGitEnv();
  let listing;
  try {
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], {
      cwd: rootDir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    if (prefix.trim() !== '') {
      return null;
    }
    listing = execFileSync(
      'git',
      ['ls-tree', '-r', '-z', 'HEAD', '--', ...INCLUDE_ROOTS, MANIFEST_NAME],
      {
        cwd: rootDir,
        env,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        stdio: ['ignore', 'pipe', 'pipe']
      }
    );
  } catch {
    return null;
  }

  const records = [];
  for (const line of listing.split('\0')) {
    if (!line) {
      continue;
    }
    const tab = line.indexOf('\t');
    if (tab < 0) {
      throw new Error(`Unexpected git ls-tree record: ${line}`);
    }
    const [mode, type, sha] = line.slice(0, tab).split(' ');
    const zipPath = line.slice(tab + 1);
    const underRoot = INCLUDE_ROOTS.some((root) => zipPath.startsWith(`${root}/`));
    if (zipPath !== MANIFEST_NAME && !underRoot) {
      continue;
    }
    if (!ALLOWED_FILE_MODES.has(mode) || type !== 'blob') {
      throw new Error(`Unsupported git file mode ${mode} (${type}) for ${zipPath}; only regular files can be packaged`);
    }
    records.push({ zipPath, sha });
  }

  if (!records.some((record) => record.zipPath === MANIFEST_NAME)) {
    throw new Error('manifest.json is not tracked in HEAD');
  }
  if (!records.some((record) => record.zipPath !== MANIFEST_NAME)) {
    throw new Error(`No files tracked in HEAD under ${INCLUDE_ROOTS.join(', ')}`);
  }

  const output = execFileSync('git', ['cat-file', '--batch'], {
    cwd: rootDir,
    env,
    input: `${records.map((record) => record.sha).join('\n')}\n`,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const files = [];
  let pos = 0;
  for (const record of records) {
    const newline = output.indexOf(0x0a, pos);
    if (newline < 0) {
      throw new Error(`Truncated git cat-file output for ${record.zipPath}`);
    }
    const header = output.toString('latin1', pos, newline).split(' ');
    if (header[0] !== record.sha || header[1] === 'missing' || header[1] !== 'blob') {
      throw new Error(`Cannot read blob ${record.sha} for ${record.zipPath}: ${header.join(' ')}`);
    }
    const size = Number(header[2]);
    const start = newline + 1;
    if (!Number.isInteger(size) || size < 0 || start + size > output.length) {
      throw new Error(`Invalid blob size in git cat-file output for ${record.zipPath}`);
    }
    files.push({ zipPath: record.zipPath, data: Buffer.from(output.subarray(start, start + size)) });
    pos = start + size + 1;
  }
  return files;
}

/**
 * Reads the packaged file set from the working tree (fallback when git is
 * unavailable).
 * @param {string} rootDir
 * @returns {Array<{ zipPath: string, data: Buffer }>}
 */
function readWorkingTreeFiles(rootDir) {
  const manifestPath = path.join(rootDir, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    throw new Error('Missing manifest.json');
  }
  const files = [{ zipPath: MANIFEST_NAME, data: fs.readFileSync(manifestPath) }];
  for (const root of INCLUDE_ROOTS) {
    for (const file of collectFiles(path.join(rootDir, root), root)) {
      files.push({
        zipPath: file.relPath.replace(/\\/g, '/'),
        data: fs.readFileSync(file.absPath)
      });
    }
  }
  return files;
}

/**
 * Packages the extension into a distributable zip archive.
 */
export function packageExtension(options = {}) {
  const target = options.target === undefined ? DEFAULT_TARGET : options.target;
  if (!SUPPORTED_TARGETS.includes(target)) {
    throw new Error(`Unsupported --target "${target}"; expected one of: ${SUPPORTED_TARGETS.join(', ')}`);
  }
  const outDir = options.outDir || DIST_DIR;
  const rootDir = options.rootDir || ROOT_DIR;
  const requireGit = options.requireGit === true;

  let zipEntries = readTrackedFiles(rootDir);
  if (zipEntries === null) {
    if (requireGit) {
      throw new Error(`git is required to package from HEAD, but no usable repository root was found at ${rootDir}`);
    }
    console.warn(
      'WARNING: git is unavailable or the root is not a repository; packaging from the working tree, '
      + 'the archive may differ from the CI release build'
    );
    zipEntries = readWorkingTreeFiles(rootDir);
  }

  // Version and Firefox transform use the exact manifest bytes that are archived.
  const manifestEntry = zipEntries.find((entry) => entry.zipPath === MANIFEST_NAME);
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));
  const version = manifest.version || '1.0.0';

  if (target === 'firefox') {
    const CHROME_ONLY_PERMISSIONS = new Set(['sidePanel', 'offscreen', 'tabCapture']);
    const ffManifest = {
      ...manifest,
      permissions: Array.isArray(manifest.permissions)
        ? manifest.permissions.filter((perm) => !CHROME_ONLY_PERMISSIONS.has(perm))
        : [],
      browser_specific_settings: {
        gecko: {
          id: 'media-harvest@julienbombled.dev',
          strict_min_version: '128.0',
          data_collection_permissions: { required: ['none'] }
        }
      },
      background: {
        page: FIREFOX_BACKGROUND_PAGE_PATH
      }
    };
    delete ffManifest.side_panel;
    delete ffManifest.minimum_chrome_version;
    manifestEntry.data = Buffer.from(`${JSON.stringify(ffManifest, null, 2)}\n`, 'utf8');
  }

  zipEntries.sort((a, b) => a.zipPath.localeCompare(b.zipPath, 'en'));

  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const zipBuffer = createZipBuffer(zipEntries);
  const suffix = target === 'firefox' ? '-firefox' : '';
  const zipFileName = `media-harvest-v${version}${suffix}.zip`;
  const zipFilePath = path.join(outDir, zipFileName);
  fs.writeFileSync(zipFilePath, zipBuffer);

  const hash = crypto.createHash('sha256').update(zipBuffer).digest('hex');

  console.log(`Packaged ${zipEntries.length} files (${target}) -> ${zipFilePath}`);
  console.log(`Size: ${(zipBuffer.length / 1024).toFixed(1)} KB`);
  console.log(`SHA-256: ${hash}`);

  return {
    target,
    version,
    zipFilePath,
    fileCount: zipEntries.length,
    byteLength: zipBuffer.length,
    sha256: hash
  };
}

/**
 * Parses the command line: `--target <name>`, `--target=<name>` and `--require-git`.
 * An unknown argument is refused instead of being ignored.
 * @param {string[]} args Arguments after the script name.
 * @returns {{ target: string, requireGit: boolean }}
 */
export function parseCliArguments(args) {
  let target = DEFAULT_TARGET;
  let requireGit = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--require-git') {
      requireGit = true;
    } else if (arg === '--target') {
      target = args[i + 1] ?? '';
      i++;
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    } else {
      throw new Error(`Unknown argument "${arg}"; expected --target <name>, --target=<name> or --require-git`);
    }
  }
  return { target, requireGit };
}

if (process.argv[1] && process.argv[1].endsWith('package_extension.mjs')) {
  try {
    const { target, requireGit } = parseCliArguments(process.argv.slice(2));
    packageExtension({ target, requireGit });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
