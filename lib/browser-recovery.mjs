// Shared browser-disconnect detection for long sequential Playwright batches.
// Orgo enforces a session TTL even with a long request: a bridge session can
// disappear mid-loop. Callers must reopen and retry the in-flight offer rather
// than record an unverified offer as verified.

export const ORGO_LONG_SESSION_TTL_S = 3600;

const DISCONNECT_CODES = new Set([
  'desktop_stopped',
  'bridge_closed',
  'bridge_unreachable',
  'browser_closed',
  'target_closed',
  'session_closed',
]);

const DISCONNECT_RE = /Target (?:page, context or browser )?(?:has been )?closed|Target closed|Browser has been closed|browser has been closed|Session closed|Session closed or timed out|Connection closed|WebSocket (?:connection )?closed|browser disconnected|bridge (?:is )?closed/i;

export function isBrowserUsable(browser) {
  if (!browser) return false;
  if (typeof browser.isConnected === 'function') {
    try {
      return browser.isConnected() !== false;
    } catch {
      return false;
    }
  }
  return true;
}

export function isBrowserDisconnected(browser, err) {
  const code = err && typeof err === 'object' ? err.code : undefined;
  if (typeof code === 'string' && (DISCONNECT_CODES.has(code) || /disconnect|closed|desktop_stopped|bridge/i.test(code))) return true;
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (message && DISCONNECT_RE.test(message)) return true;
  return browser != null && typeof browser.isConnected === 'function' && !isBrowserUsable(browser);
}

export async function closeBrowserQuietly(browser) {
  if (!browser || typeof browser.close !== 'function') return;
  try {
    await browser.close();
  } catch {
    /* already disconnected */
  }
}

/**
 * Holds one long-lived browser for concurrent callers. A disconnected handle is
 * replaced once; concurrent callers waiting on the same failure share one
 * relaunch instead of multiplying Orgo sessions.
 */
export function createReconnectableBrowser(launch) {
  let current = null;
  let pending = null;

  async function openFresh() {
    const old = current;
    current = null;
    await closeBrowserQuietly(old);
    const fresh = await launch();
    current = fresh;
    return fresh;
  }

  async function ensure() {
    if (current && isBrowserUsable(current)) return current;
    if (!pending) {
      pending = openFresh().finally(() => { pending = null; });
    }
    return pending;
  }

  function invalidate(browser) {
    if (!browser || browser === current) current = null;
  }

  async function close() {
    const old = current;
    current = null;
    await closeBrowserQuietly(old);
  }

  return {
    ensure,
    invalidate,
    close,
    get current() { return current; },
  };
}
