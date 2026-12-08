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

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_DIRS = ['src', 'tests', 'scripts'];
const SKIP_DIR_PATHS = new Set([path.join(ROOT_DIR, 'src', 'vendor')]);

/**
 * Recursively collects JavaScript files to syntax-check.
 * @param {string} dir
 * @returns {Array<string>}
 */
function collectJsFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) {
    return results;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIR_PATHS.has(fullPath)) {
        results.push(...collectJsFiles(fullPath));
      }
    } else if (entry.isFile() && /\.(js|mjs)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

const files = TARGET_DIRS.flatMap((rel) => collectJsFiles(path.join(ROOT_DIR, rel)));
let failed = false;

for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (res.status !== 0) {
    failed = true;
  }
}

/**
 * Single rule for a missing interpreter, shared by the Python, bash and pwsh checks: the check is
 * skipped (after a visible warning) locally and fails when the CI environment variable is set.
 * @returns {boolean} true when the missing interpreter is tolerated
 */
function missingInterpreterIsAllowed() {
  return !process.env.CI;
}

const PYTHON_MISSING_WARNING ='WARNING: no Python interpreter found (python3, python, py -3); companion/media_harvest_host.py was NOT syntax-checked.';

function checkPythonSyntax() {
  const pyScript = path.join(ROOT_DIR, 'companion', 'media_harvest_host.py');
  if (!fs.existsSync(pyScript)) {
    return true;
  }
  const parseExpr = "import ast, sys; ast.parse(open(sys.argv[1], encoding='utf-8').read(), filename=sys.argv[1])";
  for (const candidate of [['python3', []], ['python', []], ['py', ['-3']]]) {
    const probe = spawnSync(candidate[0], [...candidate[1], '--version'], { stdio: 'ignore' });
    if (probe.status === 0) {
      const res = spawnSync(candidate[0], [...candidate[1], '-B', '-c', parseExpr, pyScript], { stdio: 'inherit' });
      return res.status === 0;
    }
  }
  console.warn(PYTHON_MISSING_WARNING);
  return missingInterpreterIsAllowed();
}

const BASH_MISSING_WARNING = 'WARNING: bash not found; companion/install_companion.sh was NOT syntax-checked.';
const POWERSHELL_MISSING_WARNING = 'WARNING: pwsh not found; companion/install_companion.ps1 was NOT syntax-checked.';
const POWERSHELL_FILE_ENV = 'MH_SYNTAX_CHECK_FILE';
const POWERSHELL_PARSE_COMMAND = [
  '$errors = $null; $tokens = $null',
  `[System.Management.Automation.Language.Parser]::ParseFile($env:${POWERSHELL_FILE_ENV}, [ref]$tokens, [ref]$errors) | Out-Null`,
  'if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.ToString()) }; exit 1 }'
].join('; ');

/**
 * Runs one interpreter-based syntax check. A missing interpreter skips the check with a visible
 * warning locally and fails in CI, through the same rule as the Python check.
 * @param {string} script absolute path of the script to check
 * @param {string} command interpreter executable
 * @param {Array<string>} probeArgs arguments that exit 0 when the interpreter works
 * @param {Array<string>} checkArgs arguments that syntax-check the script
 * @param {string} missingWarning
 * @param {{env?: NodeJS.ProcessEnv, input?: Buffer}} [options] env for the child; input is fed on
 *   stdin (so no path crosses the interpreter boundary)
 * @returns {boolean} true when the check passed or was legitimately skipped
 */
function checkWithInterpreter(script, command, probeArgs, checkArgs, missingWarning, options = {}) {
  if (!fs.existsSync(script)) {
    return true;
  }
  const probe = spawnSync(command, probeArgs, { stdio: 'ignore' });
  if (probe.status !== 0) {
    console.warn(missingWarning);
    return missingInterpreterIsAllowed();
  }
  const spawnOptions = { stdio: 'inherit', env: options.env ?? process.env };
  if (options.input !== undefined) {
    spawnOptions.input = options.input;
    spawnOptions.stdio = ['pipe', 'inherit', 'inherit'];
  }
  const res = spawnSync(command, checkArgs, spawnOptions);
  return res.status === 0;
}

function checkBashSyntax() {
  // The script is fed on stdin: on Windows, "bash" can resolve to the WSL launcher, which mangles a
  // Windows path argument ("No such file or directory"). Bytes on stdin avoid any path translation.
  const script = path.join(ROOT_DIR, 'companion', 'install_companion.sh');
  if (!fs.existsSync(script)) {
    return true;
  }
  return checkWithInterpreter(script, 'bash', ['--version'], ['-n'], BASH_MISSING_WARNING, {
    input: fs.readFileSync(script)
  });
}

function checkPowerShellSyntax() {
  const script = path.join(ROOT_DIR, 'companion', 'install_companion.ps1');
  return checkWithInterpreter(
    script,
    'pwsh',
    ['-NoProfile', '-Command', 'exit 0'],
    ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_PARSE_COMMAND],
    POWERSHELL_MISSING_WARNING,
    { env: { ...process.env, [POWERSHELL_FILE_ENV]: script } }
  );
}

// Run every check (no short-circuit) so one run reports all problems.
for (const check of [checkPythonSyntax, checkBashSyntax, checkPowerShellSyntax]) {
  if (!check()) {
    failed = true;
  }
}

if (failed) {
  process.exit(1);
}

console.log(`Syntax check passed for ${files.length} files and companion scripts.`);
