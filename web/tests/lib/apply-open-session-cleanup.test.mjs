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
const { closeSession, openSession } = await import("../../src/lib/apply/session.ts");
const { POST } = await import("../../src/app/api/apply/session/route.ts");
const { POST: closeRoute } = await import("../../src/app/api/apply/close/route.ts");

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
  delete globalThis.__coApplyClosedAt;
  globalThis.__applyLaunchAttempts = 0;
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
    assert.equal(globalThis.__applyLaunchAttempts, 1, "with no recent close, a full bridge is refused at once");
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

function busyError() {
  return Object.assign(new Error("nombre maximal de sessions atteint"), { code: "session_busy" });
}

test("a launch right after a close waits for Orgo to free the slot", async () => {
  const restore = setHostResolver(async () => ["93.184.216.34"]);
  const map = (globalThis.__coApplySessions ??= new Map());
  let closed = 0;
  const closable = { async close() { closed += 1; } };
  map.set("closing", { id: "closing", context: closable, browser: closable, expiresAt: Date.now() + 60_000 });
  delete globalThis.__coApplyClosedAt;
  globalThis.__applyLaunchAttempts = 0;
  globalThis.__applyCareerPage = async () => {
    if (globalThis.__applyLaunchAttempts < 3) throw busyError();
    return { async newContext() { throw new Error("launched"); }, async close() {} };
  };
  try {
    await closeSession("closing");
    assert.equal(closed, 2);
    await assert.rejects(openSession("https://careers.acme.test/role"), /launched/);
    assert.equal(globalThis.__applyLaunchAttempts, 3);
  } finally {
    delete globalThis.__applyCareerPage;
    delete globalThis.__coApplyClosedAt;
    map.delete("closing");
    restore?.();
  }
});

// Runs openSession on a mocked clock: each step moves it by one retry delay.
async function launchOnMockedClock(t, { closedAgoMs, error, onStep }) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  globalThis.__coApplyClosedAt = Date.now() - closedAgoMs;
  globalThis.__applyLaunchAttempts = 0;
  globalThis.__applyCareerPage = async () => { throw error; };
  const restore = setHostResolver(async () => ["93.184.216.34"]);
  const startedAt = Date.now();
  let failure;
  const run = openSession("https://careers.acme.test/role").catch((e) => { failure = e; });
  try {
    for (let step = 0; !failure && step < 200; step += 1) {
      const seen = globalThis.__applyLaunchAttempts;
      for (let i = 0; i < 2000 && !failure && globalThis.__applyLaunchAttempts === seen; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        if (seen > 0 && i >= 20) break;
      }
      if (failure) break;
      onStep?.();
      t.mock.timers.tick(500);
    }
    assert.ok(failure, "the launch must end up refused");
    await run;
    assert.equal(failure.code, error.code);
    return { attempts: globalThis.__applyLaunchAttempts, waitedMs: Date.now() - startedAt };
  } finally {
    delete globalThis.__applyCareerPage;
    delete globalThis.__coApplyClosedAt;
    restore?.();
    t.mock.timers.reset();
  }
}

test("an old close does not delay the refusal", async (t) => {
  const { attempts } = await launchOnMockedClock(t, { closedAgoMs: 15_000, error: busyError() });
  assert.equal(attempts, 1);
});

test("only a busy bridge is retried", async (t) => {
  const error = Object.assign(new Error("stopped"), { code: "desktop_stopped" });
  const { attempts } = await launchOnMockedClock(t, { closedAgoMs: 0, error });
  assert.equal(attempts, 1);
});

test("other windows closing meanwhile cannot extend the wait past 15 s", async (t) => {
  const { attempts, waitedMs } = await launchOnMockedClock(t, {
    closedAgoMs: 0,
    error: busyError(),
    onStep: () => { globalThis.__coApplyClosedAt = Date.now(); },
  });
  assert.ok(attempts > 5, `expected several retries, got ${attempts}`);
  assert.ok(waitedMs <= 15_500, `waited ${waitedMs} ms`);
});

test("a failed close is reported and keeps the application listed", async () => {
  const map = (globalThis.__coApplySessions ??= new Map());
  const close = (id) => closeRoute(new Request("http://fixture.invalid/api/apply/close", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: id }),
  }));
  let connected = true;
  const session = {
    id: "stuck",
    context: { async close() {} },
    browser: { async close() { throw new Error("close failed"); }, isConnected: () => connected },
    expiresAt: Date.now() + 60_000,
  };
  map.set("stuck", session);
  try {
    const failed = await close("stuck");
    assert.equal(failed.status, 502);
    assert.equal(map.get("stuck"), session);
    connected = false;
    const gone = await close("stuck");
    assert.equal(gone.status, 200, "a browser that is already gone counts as closed");
    assert.equal(map.has("stuck"), false);
  } finally {
    map.delete("stuck");
    delete globalThis.__coApplyClosedAt;
  }
});
