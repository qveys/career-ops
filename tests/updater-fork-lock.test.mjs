import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const run = (cwd, bin, args) => spawnSync(bin, args, { cwd, encoding: 'utf8', env: { ...process.env, CAREER_OPS_UPDATE_IN_WORKTREE: '1' } });
const git = (cwd, ...args) => {
  const result = run(cwd, 'git', args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

test('fork marker blocks mutating updater commands before any git write', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-fork-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ['update-system.mjs', 'VERSION', '.orgo-managed']) copyFileSync(join(ROOT, file), join(dir, file));
  git(dir, 'init', '-b', 'main');
  git(dir, 'add', '--', 'update-system.mjs', 'VERSION', '.orgo-managed');
  git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  assert.ok(git(dir, 'ls-files', '--error-unmatch', '.orgo-managed'));
  const before = { head: git(dir, 'rev-parse', 'HEAD'), refs: git(dir, 'show-ref'), status: git(dir, 'status', '--porcelain'), files: ['update-system.mjs', 'VERSION', '.orgo-managed'].map(f => readFileSync(join(dir, f), 'utf8')) };
  for (const args of [[], ['--force'], ['--channel', 'main'], ['--commit-on-branch'], ['--force', '--channel', 'main', '--commit-on-branch']]) {
    const check = run(dir, process.execPath, ['update-system.mjs', 'check', ...args]);
    assert.equal(check.status, 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout), { status: 'managed-by-fork', local: '2.0.0' });
    for (const cmd of ['apply', 'rollback', 'dismiss']) {
      const result = run(dir, process.execPath, ['update-system.mjs', cmd, '--confirm', ...args]);
      assert.equal(result.status, 1, `${cmd} ${args.join(' ')}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /Nothing was changed/);
      assert.match(result.stderr, /upstream release tag through a PR/);
      assert.equal(git(dir, 'rev-parse', 'HEAD'), before.head);
      assert.equal(git(dir, 'show-ref'), before.refs);
      assert.equal(git(dir, 'status', '--porcelain'), before.status);
      assert.deepEqual(['update-system.mjs', 'VERSION', '.orgo-managed'].map(f => readFileSync(join(dir, f), 'utf8')), before.files);
      assert.equal(existsSync(join(dir, '.update-lock')), false);
    }
  }
  const status = run(dir, process.execPath, ['update-system.mjs', 'status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /^career-ops v2\.0\.0/);
  rmSync(join(dir, '.orgo-managed'));
  const normal = run(dir, process.execPath, ['update-system.mjs', 'status']);
  assert.equal(normal.status, 0, normal.stderr);
  assert.equal(normal.stdout, status.stdout);
  const withoutMarker = run(dir, process.execPath, ['update-system.mjs', 'rollback']);
  assert.equal(withoutMarker.status, 1);
  assert.doesNotMatch(withoutMarker.stderr, /managed by a fork/);
  assert.match(withoutMarker.stderr, /backup|rollback|Nothing to roll back/i);
});
