import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..', '..');
const workflowPath = join(repoRoot, '.github', 'workflows', 'test.yml');

// Try to load yaml parser from setup-cli package
let YAML = null;
try {
  const req = createRequire(join(repoRoot, 'packages', 'setup-cli', 'package.json'));
  YAML = req('yaml');
} catch (e) {
  // Parser not available, will use raw text checks
}

// Read the workflow file
let rawText = '';
let yamlExists = false;
if (existsSync(workflowPath)) {
  yamlExists = true;
  rawText = readFileSync(workflowPath, 'utf-8');
}

// Parse YAML if parser is available and file exists
let parsed = null;
if (YAML && yamlExists) {
  try {
    parsed = YAML.parse(rawText);
  } catch (e) {
    // Parsing failed, will rely on text checks
  }
}

test('YAML parses without error', { skip: !YAML || !yamlExists }, () => {
  assert.ok(parsed, 'YAML should parse successfully');
});

test('Job "test" exists with strategy fail-fast false', { skip: !parsed }, () => {
  const jobs = parsed.jobs || {};
  assert.ok(jobs.test, 'Job "test" should exist');
  const failFast = jobs.test.strategy?.['fail-fast'];
  assert.equal(failFast, false, 'fail-fast should be false');
});

test('Matrix os values exactly include ubuntu-24.04, macos-14, windows-2022', { skip: !parsed }, () => {
  const jobs = parsed.jobs || {};
  const matrix = jobs.test?.strategy?.matrix;
  assert.ok(matrix, 'Matrix should exist');
  const osValues = matrix.os || [];
  assert.deepEqual(
    osValues.sort(),
    ['macos-14', 'ubuntu-24.04', 'windows-2022'].sort(),
    'Matrix os should have exactly these three values'
  );
});

test('Matrix node values exactly include 22 and 24 as strings', { skip: !parsed }, () => {
  const jobs = parsed.jobs || {};
  const matrix = jobs.test?.strategy?.matrix;
  assert.ok(matrix, 'Matrix should exist');
  const nodeValues = matrix.node || [];
  assert.deepEqual(
    nodeValues.map(String).sort(),
    ['22', '24'].sort(),
    'Matrix node should have exactly these two values'
  );
});

test('Job "test" timeout-minutes is 40', { skip: !parsed }, () => {
  const jobs = parsed.jobs || {};
  const timeoutMinutes = jobs.test?.['timeout-minutes'];
  assert.equal(timeoutMinutes, 40, 'timeout-minutes should be 40');
});

test('Job "test" env contains required variables', { skip: !parsed }, () => {
  const jobs = parsed.jobs || {};
  const env = jobs.test?.env || {};
  
  assert.equal(env.NEXUS_TEST, '1', 'NEXUS_TEST should be "1"');
  assert.equal(env.NEXUS_SECRET_STORE, 'memory', 'NEXUS_SECRET_STORE should be "memory"');
  assert.equal(env.FORCE_COLOR, '0', 'FORCE_COLOR should be "0"');
  assert.equal(env.FIREWORKS_API_KEY, '', 'FIREWORKS_API_KEY should be empty string');
  
  // Check TMP and TEMP keys exist (they may have conditional expressions)
  assert.ok('TMP' in env, 'TMP key should exist');
  assert.ok('TEMP' in env, 'TEMP key should exist');
  
  // Verify Windows-conditional expression in raw text
  if (yamlExists) {
    assert.ok(
      rawText.includes("runner.os == 'Windows'") || 
      rawText.includes('runner.os == "Windows"'),
      'Raw YAML should contain Windows conditional check'
    );
    assert.ok(
      rawText.includes('C:\\t') || rawText.includes('C:/t'),
      'Raw YAML should contain C:\\t path'
    );
  }
});

test('Raw YAML contains required text patterns', { skip: !yamlExists }, () => {
  assert.ok(rawText.includes('core.autocrlf false'), 'Should contain core.autocrlf false');
  assert.ok(rawText.includes('npm ci --ignore-scripts'), 'Should contain npm ci --ignore-scripts');
  assert.ok(rawText.includes('actions/upload-artifact'), 'Should contain actions/upload-artifact');
  assert.ok(rawText.includes('packages/setup-cli/tmp/'), 'Should contain packages/setup-cli/tmp/');
  assert.ok(rawText.includes('test-output.log'), 'Should contain test-output.log');
});

test('Skip budget requirements', { skip: !yamlExists }, () => {
  assert.ok(rawText.includes('400'), 'Should contain budget value 400');
  assert.ok(rawText.includes('420'), 'Should contain budget value 420');
  assert.ok(rawText.includes('windows-2022'), 'Should mention windows-2022');
  assert.ok(rawText.includes('budget=420'), 'Should contain budget=420 associated with windows');
  assert.ok(rawText.includes('# SKIP'), 'Should contain # SKIP for grep pattern');
});

test('Job "windows-native" exists and has required steps', { skip: !parsed }, () => {
  const jobs = parsed.jobs || {};
  const windowsNative = jobs['windows-native'];
  assert.ok(windowsNative, 'Job "windows-native" should exist');
  
  // Check it runs on windows-2022
  const runsOn = windowsNative['runs-on'];
  assert.equal(runsOn, 'windows-2022', 'Should run on windows-2022');
  
  // Check steps via raw text since step structure can vary
  if (yamlExists) {
    assert.ok(
      rawText.includes('where.exe bash') || rawText.includes('where bash'),
      'Should check for bash using where.exe or where'
    );
    assert.ok(rawText.includes('install.ps1'), 'Should reference install.ps1');
    assert.ok(rawText.includes('-DryRun'), 'Should have -DryRun flag');
    assert.ok(rawText.includes('-Home'), 'Should have -Home parameter');
    assert.ok(rawText.includes('-LauncherDir'), 'Should have -LauncherDir parameter');
    assert.ok(rawText.includes('-NoPath'), 'Should have -NoPath flag');
    assert.ok(rawText.includes('-NoProfile'), 'Should have -NoProfile flag');
    assert.ok(rawText.includes('nexus.cmd --version'), 'Should run nexus.cmd --version');
    assert.ok(rawText.includes('nexus.ps1 --version'), 'Should run nexus.ps1 --version');
    assert.ok(
      rawText.includes('shell: cmd') || rawText.includes('shell: pwsh'),
      'Should specify shell (cmd or pwsh)'
    );
    assert.ok(rawText.includes('CLEAN_PATH'), 'Should have PATH strip step with CLEAN_PATH');
  }
});

test('Trigger configuration', { skip: !yamlExists }, () => {
  assert.ok(
    rawText.includes('push:') || rawText.includes('[push'),
    'Should contain push trigger'
  );
  assert.ok(
    rawText.includes('pull_request:') || rawText.includes('pull_request'),
    'Should contain pull_request trigger'
  );
});