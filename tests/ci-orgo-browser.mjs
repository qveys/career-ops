// Test-only Orgo bridge: use the CI-installed Chromium for isolated fixtures.
// Production never imports this module unless a test explicitly sets ORGO_BROWSER_MODULE.
export async function launchOrgoBrowser({ playwright } = {}) {
  const { chromium } = playwright || await import('playwright');
  return chromium.launch({ headless: true });
}
