// openSession must close the Orgo browser when setup fails after launch, and a
// full bridge must report the still-open applications without closing them.
//
// Run (from web/): node --experimental-strip-types --test tests/lib/apply-open-session-cleanup.test.mjs

import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "../helpers/web-ts-alias-loader.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const stubUrl = pathToFileURL(join(here, "../fixtures/playwright-launch-stub.mjs")).href;
const root = join(here, "..", "..", "..");

register(
  `data:text/javascript,${encodeURIComponent(`
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "playwright-core" || (specifier.endsWith("/lib/browser-launch.mjs") && (context.parentURL || "").includes("/web/src/lib/apply/session"))) {
        return { url: ${JSON.stringify(stubUrl)}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `)}`,
  import.meta.url,
);

const playwright = await import("playwright-core");
if (!playwright.chromium?.launch?.refusedByTest) {
  throw new Error("Refusing to run: playwright-core was not stubbed, so openSession could launch Chrome.");
}

const { setHostResolver } = await import(pathToFileURL(join(root, "liveness-browser.mjs")).href);
const { openSession } = await import("../../src/lib/apply/session.ts");
const { POST } = await import("../../src/app/api/apply/session/route.ts");

test("an exception after launch closes the browser and its context", async () => {
  const restore = setHostResolver(async () => ["93.184.216.34"]);
  let browserClosed = 0;
  let contextClosed = 0;
  globalThis.__applyLaunchAttempts = 0;
  globalThis.__applyCareerPage = async () => ({
    async newContext() {
      return {
        async route() {},
        async routeWebSocket() {},
        setDefaultTimeout() {},
        async newPage() {
          throw new Error("boom after launch");
        },
        async close() {
          contextClosed += 1;
        },
      };
    },
    async close() {
      browserClosed += 1;
    },
  });
  try {
    await assert.rejects(openSession("https://careers.acme.test/role"), /boom after launch/);
    assert.equal(globalThis.__applyLaunchAttempts, 1);
    assert.equal(contextClosed, 1, "context must be closed when setup throws");
    assert.equal(browserClosed, 1, "browser must be closed when setup throws");
  } finally {
    delete globalThis.__applyCareerPage;
    restore?.();
  }
});

test("session_busy reports still-open applications without closing them", async () => {
  const restore = setHostResolver(async () => ["93.184.216.34"]);
  const map = (globalThis.__coApplySessions ??= new Map());
  const open = {
    id: "still-open",
    url: "https://careers.acme.test/role",
    title: "Acme — Role",
    fields: [],
    browser: {},
    context: {},
    page: {},
    frame: {},
    createdAt: Date.now(),
    expiresAt: Date.now() + 60 * 60_000,
  };
  map.set(open.id, open);
  globalThis.__applyCareerPage = async () => {
    const err = new Error("session impossible: nombre maximal de sessions atteint");
    err.code = "session_busy";
    throw err;
  };
  try {
    const res = await POST(
      new Request("http://fixture.invalid/api/apply/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://careers.acme.test/role" }),
      }),
    );
    const body = await res.json();
    assert.equal(res.status, 409);
    assert.equal(body.code, "session_busy");
    assert.deepEqual(
      body.openSessions.map((s) => ({ id: s.id, title: s.title, url: s.url })),
      [{ id: "still-open", title: "Acme — Role", url: "https://careers.acme.test/role" }],
    );
    assert.equal(map.has("still-open"), true, "the open application must not be closed automatically");
  } finally {
    delete globalThis.__applyCareerPage;
    map.delete(open.id);
    restore?.();
  }
});
