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
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_SOURCE = fileURLToPath(new URL('../scripts/check_syntax.mjs', import.meta.url));
const VALID_SH = '#!/usr/bin/env bash\necho ok\n';
const BROKEN_SH = '#!/usr/bin/env bash\nif then fi (\n';
const VALID_PS1 = 'Write-Output "ok"\n';
const BROKEN_PS1 = 'if ( { Write-Output "broken"\n';

function hasInterpreter(command, args) {
  return spawnSync(command, args, { stdio: 'ignore' }).status === 0;
}

/** Builds a throwaway repository root holding the script under test and the given companion files. */
function makeRoot(companionFiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-syntax-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'companion'));
  fs.copyFileSync(SCRIPT_SOURCE, path.join(root, 'scripts', 'check_syntax.mjs'));
  for (const [name, content] of Object.entries(companionFiles)) {
    fs.writeFileSync(path.join(root, 'companion', name), content);
  }
  return root;
}

function runCheck(root, env) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'check_syntax.mjs')], { encoding: 'utf8', env });
}

function envWith(overrides) {
  const env = { ...process.env, ...overrides };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete env[key];
    }
  }
  return env;
}

test('valid companion installers pass the syntax check', (t) => {
  if (!hasInterpreter('bash', ['--version']) || !hasInterpreter('pwsh', ['-NoProfile', '-Command', 'exit 0'])) {
    t.skip('bash or pwsh unavailable');
    return;
  }
  const root = makeRoot({ 'install_companion.sh': VALID_SH, 'install_companion.ps1': VALID_PS1 });
  try {
    const res = runCheck(root, envWith({ CI: undefined }));
    assert.equal(res.status, 0, res.stdout + res.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a broken install_companion.sh fails the syntax check', (t) => {
  if (!hasInterpreter('bash', ['--version'])) {
    t.skip('bash unavailable');
    return;
  }
  const root = makeRoot({ 'install_companion.sh': BROKEN_SH });
  try {
    const res = runCheck(root, envWith({ CI: undefined }));
    assert.notEqual(res.status, 0);
    // Must fail because of the syntax error itself, not because bash could not find the file.
    assert.match(res.stderr, /syntax error/i);
    assert.doesNotMatch(res.stderr, /No such file or directory/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a broken install_companion.ps1 fails the syntax check', (t) => {
  if (!hasInterpreter('pwsh', ['-NoProfile', '-Command', 'exit 0'])) {
    t.skip('pwsh unavailable');
    return;
  }
  const root = makeRoot({ 'install_companion.ps1': BROKEN_PS1 });
  try {
    assert.notEqual(runCheck(root, envWith({ CI: undefined })).status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing interpreters warn locally and fail when CI is true', () => {
  const root = makeRoot({ 'install_companion.sh': VALID_SH, 'install_companion.ps1': VALID_PS1 });
  // An empty directory as PATH hides bash, pwsh and python; node is launched by absolute path.
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-emptybin-'));
  try {
    const local = runCheck(root, envWith({ PATH: emptyBin, Path: emptyBin, CI: undefined }));
    assert.equal(local.status, 0, local.stdout + local.stderr);
    assert.match(local.stderr, /bash not found/);
    assert.match(local.stderr, /pwsh not found/);

    const ci = runCheck(root, envWith({ PATH: emptyBin, Path: emptyBin, CI: 'true' }));
    assert.notEqual(ci.status, 0);
    assert.match(ci.stderr, /bash not found/);
    assert.match(ci.stderr, /pwsh not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
});
