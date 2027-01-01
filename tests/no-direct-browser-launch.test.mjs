import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CALL = /\b(chromium|firefox|webkit)\s*(?:\?\.|\.\s*)(launch|launchPersistentContext|connect|connectOverCDP)\s*(?:\?\.)?\s*\(|\b(chromium|firefox|webkit)\s*\[\s*["'](launch|launchPersistentContext|connect|connectOverCDP)["']\s*\]\s*(?:\?\.)?\s*\(/g;
const IMPORT = /\b(?:from\s*["']|import\s*\(\s*["']|import\s*["']|require\s*\(\s*["'])(playwright(?:-core)?)(?:\/[\w/-]+)?["']/g;
// Named production imports: the hardened proxy wraps all remote navigation,
// doctor is diagnostic-only, test-all is a test runner, and the Playwright
// config is consumed by the test runner. No other runtime imports are allowed.
const ALLOWED_IMPORTS = new Map([
  ['lib/hardened-chromium.mjs', 'egress-filtered proxy'],
  ['doctor.mjs', 'installation diagnosis'],
  ['test-all.mjs', 'test runner browser preflight'],
  ['playwright.cv.config.mjs', 'visual test configuration'],
]);

function violations(source) {
  // Keep strings and templates intact: a stray quote must not hide a later call.
  const callCode = source.replace(/^\s*(?:\/\/|\/\*|\*)[^\n]*/gm, '');
  const calls = [...callCode.matchAll(CALL)].map(m => `${m[1] || m[3]}.${m[2] || m[4]}`);
  // Imports need their string specifiers: strip comments and template bodies,
  // not quoted module names. Type-only imports are excluded below.
  const importCode = source.replace(/\/\*[^]*?\*\/|\/\/[^\n]*/g, match => match.replace(/[^\n]/g, ' '));
  const imports = [...importCode.matchAll(IMPORT)].filter(m => {
    const declaration = importCode.slice(Math.max(0, importCode.lastIndexOf('import ', m.index), importCode.lastIndexOf('export ', m.index)), m.index);
    return !/^(?:import|export)\s+type\b/.test(declaration)
      && !/^(?:import|export)\s*\{\s*(?:type\s+\w+\s*,\s*)*type\s+\w+\s*\}\s*$/.test(declaration);
  }).map(m => m[1]);
  return { calls, imports };
}

function productionFiles() {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.mjs', '*.js', '*.ts', '*.tsx'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 0);
  return files.filter(file => !file.split('/').some(part => part === 'tests' || part === '__tests__') && !/(?:^|\/)\S*\.test\.[cm]?[jt]sx?$/.test(file));
}

test('tracked production files never launch/attach a browser or import Playwright directly', () => {
  const findings = [];
  for (const file of productionFiles()) {
    const { calls, imports } = violations(readFileSync(`${ROOT}/${file}`, 'utf8'));
    for (const call of calls) findings.push(`${file}: ${call}`);
    for (const name of imports) if (!ALLOWED_IMPORTS.has(file)) findings.push(`${file}: import ${name}`);
  }
  assert.deepEqual(findings, [], `Direct browser usage:\n${findings.join('\n')}`);
});

test('scanner catches optional, bracket and template calls and real imports', () => {
  const name = ['chromium', 'launch'].join('.');
  for (const source of [
    `const x = ${name}( );`,
    `const x = chromium?.${'launch'}( );`,
    `const x = chromium["${'launch'}"]( );`,
    'const x = `${chromium.' + 'launch()}' + '`;',
  ]) assert.deepEqual(violations(source).calls, [name]);
  assert.deepEqual(violations('/* chromium.' + 'launch() */ // firefox.connect()'), { calls: [], imports: [] });
  assert.deepEqual(violations("import { chromium } from 'playwright';").imports, ['playwright']);
  assert.deepEqual(violations("import type { Page } from 'playwright-core';").imports, []);
  assert.deepEqual(violations("import { type Page, type Browser } from 'playwright-core';").imports, []);
  assert.deepEqual(violations("import { x, type Y } from './types';\nimport { chromium } from 'playwright';").imports, ['playwright']);
});

test('every production file detects an appended call and forbidden import in memory', () => {
  const call = ['chromium', 'launch'].join('.');
  const appended = `\n${call}({});\nimport { chromium } from 'playwright';\n`;
  for (const file of productionFiles()) {
    const { calls, imports } = violations(readFileSync(`${ROOT}/${file}`, 'utf8') + appended);
    assert.ok(calls.includes(call), `${file}: appended call was hidden`);
    assert.ok(imports.includes('playwright'), `${file}: appended import was hidden`);
  }
});
