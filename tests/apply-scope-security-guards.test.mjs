// tests/apply-scope-security-guards.test.mjs — Orgo-only apply launch options
// and regression tests for apply-scope.mjs guardrails, timeout bounds and CLI arity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApplyScopeError, freshLaunchOptions } from '../apply-scope.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(ROOT, 'apply-scope.mjs');

test('freshLaunchOptions refuses local Chrome/CDP knobs and invalid Orgo options', () => {
  for (const options of [
    { args: ['--no-sandbox'] },
    { args: ['--window-size=1280,940'] },
    { channel: 'chrome' },
    { executablePath: '/usr/bin/google-chrome' },
    { chromiumSandbox: false },
    { purpose: 'other' },
    { ttlS: 0 },
    { ttlS: 3601 },
    { timeout: -1 },
    { timeout: Number.NaN },
    { timeout: Number.POSITIVE_INFINITY },
    { timeout: 2_147_483_648 },
    { timeout: '5000' },
  ]) {
    assert.throws(() => freshLaunchOptions(options), ApplyScopeError, `expected reject for ${JSON.stringify(options)}`);
  }

  const safe = freshLaunchOptions({ headless: true, visible: false, timeout: 15_000, ttlS: 3600 });
  assert.equal(safe.headless, true);
  assert.equal(safe.visible, false);
  assert.equal(safe.timeout, 15_000);
  assert.equal(safe.ttlS, 3600);
  assert.equal(safe.purpose, 'public-navigation');
  assert.equal(safe.profile, 'talent');
  assert.equal(Object.hasOwn(safe, 'args'), false);
});

test('freshLaunchOptions blocks sandbox-disabling, web-security, proxy, NUL/non-string args, and invalid timeouts', () => {
  for (const args of [
    ['--no-sandbox'],
    ['--disable-setuid-sandbox'],
    ['--disable-namespace-sandbox'],
    ['--disable-web-security'],
    ['--allow-file-access-from-files'],
    ['--allow-running-insecure-content'],
    ['--ignore-certificate-errors'],
    ['--proxy-server=http://127.0.0.1:8080'],
    ['--proxy-pac-url=http://127.0.0.1/pac'],
    ['--host-resolver-rules=MAP * 127.0.0.1'],
    ['--host-rules=MAP * 127.0.0.1'],
    ['--js-flags=--expose-gc'],
    ['  --no-sandbox  '],
    ['--foo\u0000bar'],
    [''],
    [123],
  ]) {
    assert.throws(() => freshLaunchOptions({ args }), ApplyScopeError, `expected reject for args=${JSON.stringify(args)}`);
  }

  for (const timeout of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, '5000']) {
    assert.throws(() => freshLaunchOptions({ timeout }), ApplyScopeError, `expected reject for timeout=${String(timeout)}`);
  }
});

test('apply-scope CLI enforces exact arity and rejects --help combined with extra arguments', () => {
  for (const args of [
    ['--help', '--bogus'],
    ['root', '--help'],
    ['root', 'extra'],
    ['launch-options', 'extra'],
    ['check-path'],
    ['check-path', 'a', 'b'],
    ['bogus'],
    [],
  ]) {
    const res = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(res.status, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${res.status}`);
    assert.match(res.stderr, /Usage: node apply-scope\.mjs/);
  }

  const help = spawnSync(process.execPath, [SCRIPT, '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node apply-scope\.mjs/);
});
