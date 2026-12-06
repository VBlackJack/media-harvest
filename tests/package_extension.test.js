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
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { packageExtension } from '../scripts/package_extension.mjs';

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
