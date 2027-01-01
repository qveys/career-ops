import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// A scanner for executable calls only; whitespace and comments between tokens
// are accepted. Test files are fixtures and may launch their own browsers.
const BROWSER_CALL = /\b(chromium|firefox|webkit)\s*\.\s*(launch|launchPersistentContext|connect|connectOverCDP)\s*\(/g;

function executableText(source) {
  // Mask comments and strings without joining tokens across them. Template
  // literals are masked too: they cannot execute a browser call by themselves.
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|`(?:\\[\s\S]|[^`])*`|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g, match => match.replace(/[^\n]/g, ' '));
}

function directCalls(source) {
  return [...executableText(source).matchAll(BROWSER_CALL)].map(match => `${match[1]}.${match[2]}`);
}

// The only production exception is the egress-guarded Playwright proxy:
// lib/hardened-chromium.mjs wraps target.launch/launchPersistentContext,
// never calls chromium.launch itself. No exemption is needed for it here.
test('tracked production files never launch or attach a browser directly', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.mjs', '*.js', '*.ts', '*.tsx'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 0);
  const violations = [];
  for (const file of files) {
    if (file.split('/').some(part => part === 'tests' || part === '__tests__') || /(?:^|\/)\S*\.test\.[cm]?[jt]sx?$/.test(file)) continue;
    for (const call of directCalls(readFileSync(`${ROOT}/${file}`, 'utf8'))) violations.push(`${file}: ${call}`);
  }
  assert.deepEqual(violations, [], `Direct browser calls:\n${violations.join('\n')}`);
});

test('guard detects a chromium.launch call in a production script, but not a comment', () => {
  assert.deepEqual(directCalls('// chromium.launch(\nconst x = 1;'), []);
  assert.deepEqual(directCalls('const x = chromium.launch( { headless: true });'), ['chromium.launch']);
});
