import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Reads a file and throws a clear error when it is missing.
 */
function readRequiredFile(relativePath) {
  const fullPath = path.join(repoRoot, relativePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Required file not found: ${relativePath}`);
  }
  return fs.readFileSync(fullPath, 'utf8');
}

test('RELEASE.md exists, is non-empty, and names the three change classes', () => {
  const content = readRequiredFile('docs/RELEASE.md');
  assert.ok(content.length > 0, 'docs/RELEASE.md must be non-empty');
  assert.ok(content.includes('major'), 'RELEASE.md must mention "major" change class');
  assert.ok(content.includes('minor'), 'RELEASE.md must mention "minor" change class');
  assert.ok(content.includes('patch'), 'RELEASE.md must mention "patch" change class');
});

test('RELEASE.md states supported versions', () => {
  const content = readRequiredFile('docs/RELEASE.md');
  assert.ok(content.includes('Windows 10'), 'RELEASE.md must mention Windows 10');
  assert.ok(content.includes('Windows 11'), 'RELEASE.md must mention Windows 11');
  assert.ok(content.includes('PowerShell 5.1'), 'RELEASE.md must mention PowerShell 5.1');
  assert.ok(content.includes('Node.js 22'), 'RELEASE.md must mention Node.js 22');
});

test('RELEASE.md contains the hosted installer URL', () => {
  const content = readRequiredFile('docs/RELEASE.md');
  assert.ok(
    content.includes('https://nexus.fireworks.ai/install.ps1'),
    'RELEASE.md must contain the hosted installer URL'
  );
});

test('RELEASE.md contains the signing gate rule', () => {
  const content = readRequiredFile('docs/RELEASE.md');
  assert.ok(
    content.includes('NEXUS_WINDOWS_SIGNING_P12_BASE64'),
    'RELEASE.md must mention the signing secret name'
  );
  assert.ok(content.includes('signtool'), 'RELEASE.md must mention signtool');
});

test('RELEASE.md contains the failed-hash-check rule', () => {
  const content = readRequiredFile('docs/RELEASE.md');
  assert.ok(content.includes('SHA256SUMS'), 'RELEASE.md must mention SHA256SUMS');
  assert.ok(content.includes('old install'), 'RELEASE.md must mention "old install"');
  assert.ok(content.includes('partial download'), 'RELEASE.md must mention "partial download"');
});

test('README.md contains SmartScreen warnings and M15 Windows heading', () => {
  const content = readRequiredFile('README.md');
  assert.ok(content.includes('SmartScreen'), 'README.md must mention SmartScreen');
  assert.ok(content.includes('Mark-of-the-Web'), 'README.md must mention Mark-of-the-Web');
  assert.ok(content.includes('Unblock-File'), 'README.md must mention Unblock-File');
  assert.ok(content.includes('ExecutionPolicy'), 'README.md must mention ExecutionPolicy');
  assert.ok(content.includes('## Windows'), 'README.md must still contain the M15 Windows heading');
});

test('release.yml contains signing gate condition and required references', () => {
  const content = readRequiredFile('.github/workflows/release.yml');

  // Check for the exact signing gate expression
  assert.ok(
    content.includes("secrets.NEXUS_WINDOWS_SIGNING_P12_BASE64 != ''"),
    'release.yml must contain the signing gate condition'
  );

  // Check that signtool is mentioned
  assert.ok(content.includes('signtool'), 'release.yml must reference signtool');

  // Check that the gate expression appears inside an if: line
  const lines = content.split('\n');
  const hasGateInIfLine = lines.some(line =>
    line.includes('if:') &&
    line.includes("secrets.NEXUS_WINDOWS_SIGNING_P12_BASE64 != ''")
  );
  assert.ok(hasGateInIfLine, 'The signing gate must appear in an if: line');

  // Check for tag trigger
  assert.ok(content.includes('tags:'), 'release.yml must have a tags trigger');

  // Check for script references
  assert.ok(
    content.includes('scripts/release/build-release.mjs'),
    'release.yml must reference build-release.mjs'
  );
  assert.ok(
    content.includes('scripts/release/write-checksums.mjs'),
    'release.yml must reference write-checksums.mjs'
  );

  // Check for windows-native
  assert.ok(content.includes('windows-native'), 'release.yml must mention windows-native');
});

test('release workflow does not sign unconditionally', () => {
  const content = readRequiredFile('.github/workflows/release.yml');
  const lines = content.split('\n');

  // Find the gate line index
  const gateLineIndex = lines.findIndex(line =>
    line.includes('if:') &&
    line.includes("secrets.NEXUS_WINDOWS_SIGNING_P12_BASE64 != ''")
  );

  assert.ok(gateLineIndex !== -1, 'Must have at least one if: line with the secret gate');

  // Find all lines containing signtool
  const signtoolLines = [];
  lines.forEach((line, index) => {
    if (line.includes('signtool')) {
      signtoolLines.push(index);
    }
  });

  // Assert that every signtool occurrence is after the gate line
  signtoolLines.forEach(index => {
    assert.ok(
      index > gateLineIndex,
      `signtool at line ${index + 1} must appear after the gate at line ${gateLineIndex + 1}`
    );
  });

  // Assert that there is a comment or step name mentioning skipping when unsigned
  const hasSkipMention = lines.some(line =>
    line.toLowerCase().includes('skip') ||
    line.toLowerCase().includes('unsigned')
  );
  assert.ok(
    hasSkipMention,
    'Workflow must mention skipping or unsigned status somewhere'
  );
});
