// session.ts launches through lib/browser-launch.mjs and lib/career-ops
// imports playwright-core for real. This stands in for both in the apply tests
// so a missing refusal fails the assertion instead of opening Chrome or calling
// the Orgo bridge.
globalThis.__applyLaunchAttempts = globalThis.__applyLaunchAttempts || 0;

function stubLaunch() {
  globalThis.__applyLaunchAttempts += 1;
  if (typeof globalThis.__applyCareerPage === "function") return globalThis.__applyCareerPage();
  throw new Error("stub: chrome was not launched");
}

export const chromium = {
  launch: Object.assign(async function launch() { return stubLaunch(); }, { refusedByTest: true }),
};

export async function launchCareerOpsBrowser() {
  return stubLaunch();
}
