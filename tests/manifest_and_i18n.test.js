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
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'local']);

test('manifest.json references existing files and valid MV3 structure', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)));
  assert.ok(manifest.options_ui && manifest.options_ui.page);
  assert.ok(fs.existsSync(path.join(ROOT, manifest.options_ui.page)));
  assert.ok(fs.existsSync(path.join(ROOT, 'src/vendor/mux-mp4.min.js')));

  for (const cs of manifest.content_scripts || []) {
    for (const file of [...(cs.js || []), ...(cs.css || [])]) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), `Missing content script file: ${file}`);
    }
  }

  for (const iconPath of Object.values(manifest.icons)) {
    const absIcon = path.join(ROOT, iconPath);
    assert.ok(fs.existsSync(absIcon), `Missing icon: ${iconPath}`);
    const header = fs.readFileSync(absIcon).subarray(0, 4);
    assert.deepEqual(Array.from(header), [0x89, 0x50, 0x4e, 0x47]);
  }
});

test('en and fr locale files have matching valid Chrome i18n keys used by popup.html', () => {
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'));
  const fr = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/fr/messages.json'), 'utf8'));

  const enKeys = Object.keys(en).sort();
  const frKeys = Object.keys(fr).sort();
  assert.deepEqual(enKeys, frKeys);

  for (const key of enKeys) {
    assert.match(key, /^[a-zA-Z0-9_@]+$/);
    assert.ok(en[key].message.length > 0, `Empty en message for ${key}`);
    assert.ok(fr[key].message.length > 0, `Empty fr message for ${key}`);
  }

  const htmlPaths = ['src/popup/popup.html', 'src/options/options.html', 'src/saver/stream_saver.html'];
  for (const relHtml of htmlPaths) {
    const html = fs.readFileSync(path.join(ROOT, relHtml), 'utf8');
    const htmlKeys = [...html.matchAll(/data-i18n(?:-title|-aria|-placeholder)?="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(htmlKeys.length > 0, `No i18n keys found in ${relHtml}`);
    for (const key of htmlKeys) {
      assert.ok(Object.hasOwn(en, key), `Missing i18n key in en (${relHtml}): ${key}`);
      assert.ok(Object.hasOwn(fr, key), `Missing i18n key in fr (${relHtml}): ${key}`);
    }
  }

  const popupHtml = fs.readFileSync(path.join(ROOT, 'src/popup/popup.html'), 'utf8');
  assert.equal(popupHtml.includes('aria-selected'), false);
  assert.equal(popupHtml.includes('role="tab"'), false);
  assert.ok(popupHtml.includes('aria-pressed="true"'));

  const scanJsFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'vendor') {
          out.push(...scanJsFiles(full));
        }
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        out.push(full);
      }
    }
    return out;
  };

  const jsKeysChecked = [];
  for (const jsFile of scanJsFiles(path.join(ROOT, 'src'))) {
    const code = fs.readFileSync(jsFile, 'utf8');
    const rel = path.relative(ROOT, jsFile).replace(/\\/g, '/');
    for (const match of code.matchAll(/\b(?:t|msg|translateFn|translate)\(\s*'([a-zA-Z0-9_]+)'/g)) {
      const key = match[1];
      jsKeysChecked.push(key);
      assert.ok(Object.hasOwn(en, key), `Missing JS i18n key in en (${rel}): ${key}`);
      assert.ok(Object.hasOwn(fr, key), `Missing JS i18n key in fr (${rel}): ${key}`);
    }
  }
  assert.ok(jsKeysChecked.length > 15, 'Expected JS i18n key validation to scan t()/msg() calls');
});

// Allowlist: tab, LF, CR, printable ASCII, plus the French accented letters in use.
// The ligatures (oe, ae) are deliberately absent: they are not AZERTY accents.
const ALLOWED_NON_ASCII = new Set([...'àâäçéèêëîïôöùûüÿÀÂÄÇÉÈÊËÎÏÔÖÙÛÜŸ'].map((ch) => ch.codePointAt(0)));
const ASCII_ONLY_PATTERNS = [/^docs\/release-notes\/[^/]+\.md$/, /^CHANGELOG\.md$/];
const BINARY_SNIFF_BYTES = 8192;
const GUARD_SKIP_DIRS = new Set(['.git', '.claude', 'dist', 'node_modules', 'coverage', 'local']);

// Remedy table: only improves the failure message, never grants permission.
const TYPOGRAPHY_REMEDIES = new Map([
  [0x2010, '-'], [0x2011, '-'], [0x2012, '-'], [0x2013, '-'], [0x2014, '-'], [0x2212, '-'],
  [0x2018, "'"], [0x2019, "'"], [0x201c, '"'], [0x201d, '"'],
  [0x00ab, '"'], [0x00bb, '"'], [0x201e, '"'],
  [0x2026, '...'],
  [0x00a0, ' '], [0x202f, ' '], [0x2009, ' '], [0x200b, ''], [0xfeff, ''],
  [0x0152, 'OE'], [0x0153, 'oe'], [0x00c6, 'AE'], [0x00e6, 'ae']
]);

function isAllowedCodePoint(cp) {
  return cp === 0x09 || cp === 0x0a || cp === 0x0d || (cp >= 0x20 && cp <= 0x7e) || ALLOWED_NON_ASCII.has(cp);
}

function listGuardCandidates() {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const files = out.split('\0').filter(Boolean).map((rel) => rel.replaceAll('\\', '/'));
    if (files.length > 0) {
      return files;
    }
  } catch {
    // git unavailable: fall back to a filesystem walk below.
  }
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!GUARD_SKIP_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name));
        }
      } else if (entry.isFile()) {
        found.push(path.relative(ROOT, path.join(dir, entry.name)).replaceAll('\\', '/'));
      }
    }
  };
  walk(ROOT);
  return found;
}

function isBinaryBuffer(buffer) {
  return buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function describeCodePoint(cp) {
  const hex = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
  const remedy = TYPOGRAPHY_REMEDIES.get(cp);
  return remedy === undefined ? hex : `${hex} (suggest ASCII ${JSON.stringify(remedy)})`;
}

test('every scanned text file contains only ASCII plus French accented letters (recursively)', () => {
  const scannedFiles = [];
  const violations = [];

  for (const rel of listGuardCandidates()) {
    if (rel.split('/').some((segment) => GUARD_SKIP_DIRS.has(segment))) {
      continue;
    }
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      continue;
    }
    const buffer = fs.readFileSync(full);
    if (isBinaryBuffer(buffer)) {
      continue;
    }
    scannedFiles.push(rel);
    const asciiOnly = ASCII_ONLY_PATTERNS.some((pattern) => pattern.test(rel));
    const lines = buffer.toString('utf8').split('\n');
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      let col = 0;
      for (const ch of lines[lineIdx]) {
        col += 1;
        const cp = ch.codePointAt(0);
        const ok = asciiOnly ? (cp === 0x09 || cp === 0x0d || (cp >= 0x20 && cp <= 0x7e)) : isAllowedCodePoint(cp);
        if (!ok) {
          violations.push(`${rel}:${lineIdx + 1}:${col} ${describeCodePoint(cp)}${asciiOnly ? ' [ASCII-only file]' : ''}`);
        }
      }
    }
  }

  assert.deepEqual(violations, [], `Forbidden characters found:\n${violations.join('\n')}`);

  const mustScan = [
    'src/shared/media_classifier.js',
    '_locales/fr/messages.json',
    'companion/media_harvest_host.py',
    'companion/install_companion.ps1',
    'companion/install_companion.sh',
    'docs/fr/ARCHITECTURE.md',
    'docs/release-notes/v1.3.1.md'
  ];
  for (const rel of mustScan) {
    assert.ok(scannedFiles.includes(rel), `Recursive typography guard must reach ${rel}`);
  }
  assert.ok(
    scannedFiles.some((rel) => rel.startsWith('docs/fr/release-notes/')),
    'Typography guard must reach docs/fr/release-notes/'
  );
  assert.ok(
    scannedFiles.some((rel) => rel.startsWith('src/content/')),
    'Typography guard must reach src/content/'
  );
  assert.equal(
    scannedFiles.some((rel) => rel.startsWith('.claude/') || rel.startsWith('dist/')),
    false,
    'Typography guard must not scan .claude/ or dist/'
  );
});

test('host access banner i18n keys exist with non-empty messages in en and fr', () => {
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'));
  const fr = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/fr/messages.json'), 'utf8'));
  const keys = [
    'popup_host_access_message',
    'popup_host_access_grant',
    'popup_status_host_access_granted',
    'popup_status_host_access_denied',
    'popup_status_host_access_error'
  ];
  for (const key of keys) {
    for (const [lang, bundle] of [['en', en], ['fr', fr]]) {
      assert.ok(Object.hasOwn(bundle, key), `Missing ${key} in ${lang}`);
      assert.ok(bundle[key].message.trim().length > 0, `Empty ${key} in ${lang}`);
    }
  }
});

test('no locale file defines the same message key twice', () => {
  // JSON.parse keeps the last definition silently, so the raw text is scanned.
  for (const lang of ['en', 'fr']) {
    const raw = fs.readFileSync(path.join(ROOT, `_locales/${lang}/messages.json`), 'utf8');
    const keys = [...raw.matchAll(/^ {2}"([A-Za-z0-9_@]+)"\s*:/gm)].map((match) => match[1]);
    assert.equal(new Set(keys).size, Object.keys(JSON.parse(raw)).length, `the scan sees every ${lang} key`);
    const seen = new Set();
    const duplicates = keys.filter((key) => seen.size === seen.add(key).size);
    assert.deepEqual(duplicates, [], `duplicate keys in ${lang}`);
  }
});
