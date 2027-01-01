// Test-only Orgo bridge for the leak probe: what ORGO_BROWSER_MODULE points at
// when production code must launch the browser itself (no injected launcher).
// It starts a real Chromium and applies the guard regime the test put in
// globalThis.__leakProbeRegime, or, in a process this test started (the shared
// PDF browser), the one in LEAK_PROBE_REGIME.
import { wrapBrowser } from './leak-probe-browser.mjs';

export async function launchOrgoBrowser({ playwright } = {}) {
  const { chromium } = playwright || await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const regime = globalThis.__leakProbeRegime || JSON.parse(process.env.LEAK_PROBE_REGIME || '{}');
  return wrapBrowser(browser, regime, { closeReal: true });
}
