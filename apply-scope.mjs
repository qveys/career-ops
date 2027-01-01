import { realpathSync } from 'node:fs';
import { isAbsolute, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { findReportNames } from './lib/output-names.mjs';
import { pathIsInsideCanonical } from './tracker-utils.mjs';

export class ApplyScopeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ApplyScopeError';
  }
}

const LAUNCH_KEYS = new Set(['headless', 'visible', 'purpose', 'profile', 'ttlS', 'timeout']);
const MAX_TIMER_MS = 2_147_483_647;

function realOrLexical(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function projectRoot() {
  return dirname(fileURLToPath(import.meta.url));
}

export function allowedRoots() {
  const code = projectRoot();
  const data = getCareerOpsRoot();
  if (realOrLexical(data) === realOrLexical(code)) return [code];
  return [code, data];
}

export function resolveInsideProject(root, candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0')) {
    throw new ApplyScopeError('Apply refused a path outside the project.');
  }
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);
  if (!pathIsInsideCanonical(abs, root)) {
    throw new ApplyScopeError('Apply refused a path outside the project.');
  }
  return abs;
}

function insideAnyRoot(candidate) {
  let last = new ApplyScopeError('Apply refused a path outside the project.');
  for (const root of allowedRoots()) {
    try {
      return resolveInsideProject(root, candidate);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

export function freshLaunchOptions(requested = {}) {
  if (requested == null || typeof requested !== 'object' || Array.isArray(requested)) {
    throw new ApplyScopeError('Apply refused to attach to an existing browser.');
  }
  for (const key of Object.keys(requested)) {
    if (!LAUNCH_KEYS.has(key)) {
      throw new ApplyScopeError('Apply refused to attach to an existing browser.');
    }
  }
  if (requested.purpose != null && requested.purpose !== 'public-navigation' && requested.purpose !== 'local-render') {
    throw new ApplyScopeError('Apply refused invalid Orgo browser purpose.');
  }
  if (requested.ttlS !== undefined && !(Number.isInteger(requested.ttlS) && requested.ttlS > 0 && requested.ttlS <= 3600)) {
    throw new ApplyScopeError('Apply refused out-of-range Orgo ttlS (1..3600).');
  }
  if (requested.timeout !== undefined && (typeof requested.timeout !== 'number' || !Number.isFinite(requested.timeout) || requested.timeout < 0 || requested.timeout > MAX_TIMER_MS)) {
    throw new ApplyScopeError('Apply refused out-of-range browser launch timeout.');
  }
  // Apply forms open on hermes-desktop via Orgo. Local chromium.launch / CDP attach are refused.
  const options = {
    purpose: requested.purpose || 'public-navigation',
    visible: requested.visible !== undefined ? Boolean(requested.visible) : requested.headless === false || requested.headless === undefined,
    headless: requested.headless !== undefined ? Boolean(requested.headless) : false,
    profile: typeof requested.profile === 'string' && requested.profile.trim() ? requested.profile.trim() : 'talent',
  };
  if (requested.ttlS !== undefined) options.ttlS = requested.ttlS;
  if (requested.timeout !== undefined) options.timeout = requested.timeout;
  return options;
}

export const HEADED_APPLY_LAUNCH = freshLaunchOptions({
  headless: false,
  visible: true,
  purpose: 'public-navigation',
  ttlS: 3600,
});

export const BUNDLED_HEADED_LAUNCH = freshLaunchOptions({
  headless: false,
  visible: true,
  purpose: 'public-navigation',
});

export function defaultLaunchOptions() {
  return freshLaunchOptions({ headless: false, visible: true, purpose: 'public-navigation' });
}

export function locateApplyReport(dataRoot, ref, io) {
  if (typeof ref !== 'string' || ref.trim() === '') return { ok: false, reason: 'missing' };
  const looksLikePath = /[\\/]/.test(ref) || isAbsolute(ref);
  if (looksLikePath) {
    const file = resolveInsideProject(dataRoot, ref);
    if (!io.exists(file)) return { ok: false, reason: 'missing' };
    return { ok: true, path: file };
  }
  const wanted = Number(ref.trim());
  if (!Number.isInteger(wanted) || wanted < 0) return { ok: false, reason: 'missing' };
  const reportsDir = resolveInsideProject(dataRoot, 'reports');
  const names = io.list(reportsDir);
  // Only real reports count. A reservation sentinel (`NNN-RESERVED.md`), a scan
  // digest (`2026-11-01.md`) and a backup (`NNN-acme-2026-01-01.md.bak`) are not
  // reports: counting one made a number that named one report read as shared.
  const matches = findReportNames(wanted, names);
  if (matches.length === 0) return { ok: false, reason: 'missing' };
  // Two reports can carry one number (verify-pipeline.mjs Check 9 warns about
  // exactly that). Picking the first would draft application answers from
  // another role's evaluation, so the number names nothing until the caller
  // says which file it meant — the same refusal `tracker.mjs delete --num` and
  // set-status.mjs apply to a shared number.
  if (matches.length > 1) return { ok: false, reason: 'ambiguous', candidates: matches };
  return { ok: true, path: resolveInsideProject(dataRoot, join('reports', matches[0])) };
}

function printUsage() {
  console.log('Usage: node apply-scope.mjs <root|check-path|launch-options>');
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  const badUsage = (msg) => {
    if (msg) console.error(msg);
    console.error('Usage: node apply-scope.mjs <root|check-path|launch-options>');
    process.exit(2);
  };
  if (args.includes('--help') || args.includes('-h')) {
    if (args.length !== 1) badUsage('unexpected argument with --help');
    printUsage();
    process.exit(0);
  }
  const [cmd, arg] = args;
  try {
    if (cmd === 'root') {
      if (args.length !== 1) badUsage('root takes no extra arguments');
      for (const root of allowedRoots()) console.log(root);
    } else if (cmd === 'check-path') {
      if (args.length !== 2) badUsage('check-path requires a single path argument');
      console.log(insideAnyRoot(arg));
    } else if (cmd === 'launch-options') {
      if (args.length !== 1) badUsage('launch-options takes no extra arguments');
      console.log(JSON.stringify(defaultLaunchOptions()));
    } else {
      badUsage();
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
