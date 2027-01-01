import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// Keep escapes in the literal branches disjoint from the other characters.
const TOKEN = /\/\*[^]*?\*\/|\/\/[^\n]*|`(?:\\[\s\S]|[^`\\])*`|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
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

function executableText(source) {
  // Preserve ${...} expressions rather than blanking the entire template.
  let out = '', i = 0;
  while (i < source.length) {
    const chunk = source.slice(i);
    if (chunk.startsWith('`')) {
      out += ' ';
      i++;
      while (i < source.length) {
        if (source[i] === '\\') { out += '  '; i += 2; continue; }
        if (source[i] === '`') { out += ' '; i++; break; }
        if (source[i] === '$' && source[i + 1] === '{') {
          out += '  '; i += 2;
          let depth = 1;
          const start = i;
          while (i < source.length && depth) {
            if (source[i] === '{') depth++;
            if (source[i] === '}') depth--;
            i++;
          }
          out += executableText(source.slice(start, i - 1)) + ' ';
          continue;
        }
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    const match = chunk.match(/^(?:\/\*[^]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/);
    if (match) {
      out += match[0].replace(/[^\n]/g, ' ');
      i += match[0].length;
    } else { out += source[i]; i++; }
  }
  return out;
}

function violations(source) {
  const code = executableText(source);
  const calls = [...code.matchAll(CALL)].map(m => `${m[1] || m[3]}.${m[2] || m[4]}`);
  // Bracket property literals were masked as strings; restore only the
  // identifiers within brackets, never arbitrary quoted content.
  const bracketCode = source.replace(/\/\*[^]*?\*\/|\/\/[^\n]*|`(?:\\[\s\S]|[^`\\])*`/g, match => match.replace(/[^\n]/g, ' '));
  const BRACKET_CALL = /\b(chromium|firefox|webkit)\s*\[\s*["'](launch|launchPersistentContext|connect|connectOverCDP)["']\s*\]\s*(?:\?\.)?\s*\(/g;
  for (const m of bracketCode.matchAll(BRACKET_CALL)) calls.push(`${m[1]}.${m[2]}`);
  // Imports need their string specifiers: strip comments and template bodies,
  // not quoted module names. Type-only imports are excluded below.
  const importCode = source.replace(/\/\*[^]*?\*\/|\/\/[^\n]*/g, match => match.replace(/[^\n]/g, ' '));
  const imports = [...importCode.matchAll(IMPORT)].filter(m => {
    const preceding = importCode.slice(Math.max(0, m.index - 120), m.index);
    return !/\bimport\s+type\b|\bexport\s+type\b|\bimport\s*\{[^}]*\btype\s+\w+(?:\s*,\s*type\s+\w+)*\s*\}\s*$/.test(preceding);
  }).map(m => m[1]);
  return { calls, imports };
}

test('tracked production files never launch/attach a browser or import Playwright directly', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.mjs', '*.js', '*.ts', '*.tsx'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 0);
  const findings = [];
  for (const file of files) {
    if (file.split('/').some(part => part === 'tests' || part === '__tests__') || /(?:^|\/)\S*\.test\.[cm]?[jt]sx?$/.test(file)) continue;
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
});
