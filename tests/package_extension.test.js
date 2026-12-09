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
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { packageExtension, parseCliArguments } from '../scripts/package_extension.mjs';

function readZipEntryUtf8(zipBuf, targetName) {
  let offset = 0;
  while (offset + 30 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    if (name === targetName) {
      const payload = zipBuf.subarray(dataStart, dataStart + compSize);
      const raw = method === 8 ? zlib.inflateRawSync(payload) : payload;
      return raw.toString('utf8');
    }
    offset = dataStart + compSize;
  }
  throw new Error(`Missing ZIP entry: ${targetName}`);
}

test('packageExtension builds valid isolated Chromium and Firefox MV3 archives', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-pkg-'));
  try {
    const result = packageExtension({ outDir: tmpDir });

    assert.equal(result.version, pkg.version);
    assert.ok(result.fileCount >= 30, `Expected at least 30 files in extension package, got ${result.fileCount}`);
    assert.ok(result.byteLength > 10000, `Expected zip byteLength > 10KB, got ${result.byteLength}`);
    assert.match(result.sha256, /^[a-f0-9]{64}$/);
    assert.ok(fs.existsSync(result.zipFilePath), `Expected zip file at ${result.zipFilePath}`);

    const buffer = fs.readFileSync(result.zipFilePath);
    // Standard zip file begins with PK\x03\x04
    assert.equal(buffer[0], 0x50);
    assert.equal(buffer[1], 0x4b);
    assert.equal(buffer[2], 0x03);
    assert.equal(buffer[3], 0x04);

    const chromeManifest = JSON.parse(readZipEntryUtf8(buffer, 'manifest.json'));
    assert.equal(chromeManifest.minimum_chrome_version, '116');
    assert.equal(typeof chromeManifest.background.service_worker, 'string');
    assert.equal(Object.hasOwn(chromeManifest.background, 'page'), false);

    const ffResult = packageExtension({ target: 'firefox', outDir: tmpDir });
    assert.equal(ffResult.target, 'firefox');
    assert.ok(fs.existsSync(ffResult.zipFilePath));
    const ffManifest = JSON.parse(readZipEntryUtf8(fs.readFileSync(ffResult.zipFilePath), 'manifest.json'));
    assert.equal(ffManifest.browser_specific_settings.gecko.strict_min_version, '128.0');
    assert.deepEqual(ffManifest.browser_specific_settings.gecko.data_collection_permissions, { required: ['none'] });
    assert.equal(Object.hasOwn(ffManifest, 'minimum_chrome_version'), false);
    assert.equal(ffManifest.permissions.includes('sidePanel'), false);
    assert.equal(ffManifest.permissions.includes('offscreen'), false);
    assert.equal(ffManifest.permissions.includes('tabCapture'), false);
    assert.deepEqual(ffManifest.background, { page: 'src/background/background.html' });
    const ffZip = fs.readFileSync(ffResult.zipFilePath);
    const bgHtml = readZipEntryUtf8(ffZip, 'src/background/background.html');
    const srcAttrs = [...bgHtml.matchAll(/\ssrc="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(srcAttrs.length > 0);
    for (const src of srcAttrs) {
      const resolved = path.posix.normalize(path.posix.join('src/background', src));
      assert.doesNotThrow(() => readZipEntryUtf8(ffZip, resolved), `Missing ${resolved} referenced by background.html`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function readZipEntries(zipBuf) {
  const entries = new Map();
  let offset = 0;
  while (offset + 30 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x04034b50) {
    const method = zipBuf.readUInt16LE(offset + 8);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const payload = zipBuf.subarray(dataStart, dataStart + compSize);
    entries.set(name, method === 8 ? zlib.inflateRawSync(payload) : Buffer.from(payload));
    offset = dataStart + compSize;
  }
  return entries;
}

function listZipEntryNames(zipBuf) {
  return [...readZipEntries(zipBuf).keys()];
}

function readZipEntryBuffer(zipBuf, targetName) {
  const entry = readZipEntries(zipBuf).get(targetName);
  if (!entry) {
    throw new Error(`Missing ZIP entry: ${targetName}`);
  }
  return entry;
}

const FIXTURE_MANIFEST = {
  manifest_version: 3,
  name: 'Fixture',
  version: '9.9.9',
  minimum_chrome_version: '116',
  permissions: ['sidePanel', 'storage'],
  background: { service_worker: 'src/background/sw.js' },
  side_panel: { default_path: 'src/sidepanel/index.html' }
};

const FIXTURE_FILES = {
  'manifest.json': `${JSON.stringify(FIXTURE_MANIFEST, null, 2)}\n`,
  '_locales/en/messages.json': '{\n  "name": { "message": "Fixture" }\n}\n',
  'assets/a.txt': 'asset\n',
  'src/a.js': 'export const a = 1;\nexport const b = 2;\n'
};

function writeFixtureFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function makeGitEnv(emptyConfigPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) {
      delete env[key];
    }
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfigPath,
    GIT_AUTHOR_NAME: 'Test',
    GIT_COMMITTER_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_EMAIL: 'test@example.invalid'
  };
}

/**
 * Creates a hermetic temp repository with one commit built from plumbing
 * (no `git commit`, so no global hook can run).
 */
function createTempRepo(cleanups) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-repo-'));
  cleanups.push(base);
  const emptyConfig = path.join(base, 'empty.gitconfig');
  fs.writeFileSync(emptyConfig, '');
  const rootDir = path.join(base, 'repo');
  fs.mkdirSync(rootDir);
  const env = makeGitEnv(emptyConfig);
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd: rootDir,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
  git('init', '-q');
  writeFixtureFiles(rootDir, FIXTURE_FILES);
  git('add', '-A');
  const tree = git('write-tree');
  const commit = git('commit-tree', tree, '-m', 'fixture');
  git('update-ref', 'HEAD', commit);
  return { rootDir, outDir: path.join(base, 'out'), git };
}

function cleanupAll(cleanups) {
  for (const dir of cleanups) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

test('git mode: untracked files are not archived', () => {
  const cleanups = [];
  try {
    const { rootDir, outDir } = createTempRepo(cleanups);
    writeFixtureFiles(rootDir, { 'src/untracked.js': 'export const x = 1;\n' });
    const result = packageExtension({ rootDir, outDir, requireGit: true });
    const names = listZipEntryNames(fs.readFileSync(result.zipFilePath));
    assert.deepEqual(names, ['_locales/en/messages.json', 'assets/a.txt', 'manifest.json', 'src/a.js']);
    assert.equal(result.version, '9.9.9');
  } finally {
    cleanupAll(cleanups);
  }
});

test('git mode: CRLF rewrite of a tracked file does not change the archive', () => {
  const cleanups = [];
  try {
    const { rootDir, outDir } = createTempRepo(cleanups);
    const before = packageExtension({ rootDir, outDir, requireGit: true });
    const beforeBytes = fs.readFileSync(before.zipFilePath);

    const crlf = FIXTURE_FILES['src/a.js'].replace(/\n/g, '\r\n');
    fs.writeFileSync(path.join(rootDir, 'src', 'a.js'), crlf);
    fs.writeFileSync(path.join(rootDir, 'manifest.json'), FIXTURE_FILES['manifest.json'].replace(/\n/g, '\r\n'));

    const after = packageExtension({ rootDir, outDir, requireGit: true });
    const afterBytes = fs.readFileSync(after.zipFilePath);

    assert.equal(readZipEntryBuffer(afterBytes, 'src/a.js').toString('utf8'), FIXTURE_FILES['src/a.js']);
    assert.equal(readZipEntryBuffer(afterBytes, 'manifest.json').toString('utf8'), FIXTURE_FILES['manifest.json']);
    assert.ok(beforeBytes.equals(afterBytes));
    assert.equal(sha256Of(beforeBytes), sha256Of(afterBytes));
    assert.equal(before.sha256, after.sha256);
  } finally {
    cleanupAll(cleanups);
  }
});

test('git mode: unstaged and staged-but-uncommitted changes are ignored', () => {
  const cleanups = [];
  try {
    const { rootDir, outDir, git } = createTempRepo(cleanups);

    fs.writeFileSync(path.join(rootDir, 'src', 'a.js'), 'unstaged change\n');
    let archive = fs.readFileSync(packageExtension({ rootDir, outDir, requireGit: true }).zipFilePath);
    assert.equal(readZipEntryBuffer(archive, 'src/a.js').toString('utf8'), FIXTURE_FILES['src/a.js']);

    fs.writeFileSync(path.join(rootDir, 'assets', 'a.txt'), 'staged change\n');
    git('add', 'assets/a.txt');
    archive = fs.readFileSync(packageExtension({ rootDir, outDir, requireGit: true }).zipFilePath);
    assert.equal(readZipEntryBuffer(archive, 'assets/a.txt').toString('utf8'), FIXTURE_FILES['assets/a.txt']);
    assert.equal(readZipEntryBuffer(archive, 'src/a.js').toString('utf8'), FIXTURE_FILES['src/a.js']);
  } finally {
    cleanupAll(cleanups);
  }
});

test('git mode: Firefox target transforms the HEAD manifest', () => {
  const cleanups = [];
  try {
    const { rootDir, outDir } = createTempRepo(cleanups);
    const result = packageExtension({ rootDir, outDir, target: 'firefox', requireGit: true });
    assert.equal(result.target, 'firefox');
    assert.equal(result.version, '9.9.9');
    const manifest = JSON.parse(readZipEntryUtf8(fs.readFileSync(result.zipFilePath), 'manifest.json'));
    assert.deepEqual(manifest.permissions, ['storage']);
    assert.equal(Object.hasOwn(manifest, 'side_panel'), false);
    assert.equal(Object.hasOwn(manifest, 'minimum_chrome_version'), false);
    assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, '128.0');
    assert.deepEqual(manifest.background, { page: 'src/background/background.html' });
  } finally {
    cleanupAll(cleanups);
  }
});

test('fallback: non-git directory is packaged from disk with a warning', () => {
  const cleanups = [];
  const originalWarn = console.warn;
  const warnings = [];
  try {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-nogit-'));
    cleanups.push(base);
    const rootDir = path.join(base, 'plain');
    fs.mkdirSync(rootDir);
    writeFixtureFiles(rootDir, FIXTURE_FILES);

    console.warn = (...args) => { warnings.push(args.join(' ')); };
    const result = packageExtension({ rootDir, outDir: path.join(base, 'out') });
    console.warn = originalWarn;

    assert.ok(warnings.some((line) => line.includes('git')), `Expected a git warning, got: ${warnings.join('|')}`);
    const archive = fs.readFileSync(result.zipFilePath);
    assert.deepEqual(listZipEntryNames(archive), ['_locales/en/messages.json', 'assets/a.txt', 'manifest.json', 'src/a.js']);
    assert.equal(readZipEntryBuffer(archive, 'src/a.js').toString('utf8'), FIXTURE_FILES['src/a.js']);
  } finally {
    console.warn = originalWarn;
    cleanupAll(cleanups);
  }
});

test('requireGit: true throws when git is unavailable', () => {
  const cleanups = [];
  try {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-nogit-'));
    cleanups.push(base);
    const rootDir = path.join(base, 'plain');
    fs.mkdirSync(rootDir);
    writeFixtureFiles(rootDir, FIXTURE_FILES);
    assert.throws(
      () => packageExtension({ rootDir, outDir: path.join(base, 'out'), requireGit: true }),
      /git is required/
    );
  } finally {
    cleanupAll(cleanups);
  }
});

test('an unsupported target is rejected before anything is written', () => {
  const outDir = path.join(os.tmpdir(), 'mh-pkg-unknown-target-never-created');
  assert.throws(() => packageExtension({ target: 'safari', outDir }), /Unsupported --target "safari"/);
  assert.throws(() => packageExtension({ target: '', outDir }), /Unsupported --target/);
  assert.equal(fs.existsSync(outDir), false);
});

test('CLI: --target=firefox and --target firefox both select the Firefox target', () => {
  assert.deepEqual(parseCliArguments(['--target=firefox']), { target: 'firefox', requireGit: false });
  assert.deepEqual(parseCliArguments(['--target', 'firefox', '--require-git']), { target: 'firefox', requireGit: true });
  assert.deepEqual(parseCliArguments([]), { target: 'chromium', requireGit: false });
});

test('CLI: an unknown argument exits non-zero with a clear message', () => {
  assert.throws(() => parseCliArguments(['--tagret=firefox']), /Unknown argument "--tagret=firefox"/);
  const scriptPath = fileURLToPath(new URL('../scripts/package_extension.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [scriptPath, '--bogus'], { encoding: 'utf8' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Unknown argument "--bogus"/);
  assert.equal(res.stdout, '');
});

test('CLI: an unknown or empty --target exits non-zero with a clear message', () => {
  const scriptPath = fileURLToPath(new URL('../scripts/package_extension.mjs', import.meta.url));
  for (const args of [['--target', 'safari'], ['--target']]) {
    const res = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `expected failure for ${args.join(' ')}`);
    assert.match(res.stderr, /Unsupported --target/);
    assert.match(res.stderr, /chromium, firefox/);
    assert.equal(res.stdout, '');
  }
});
