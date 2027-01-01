// Test-only. Wraps a real Chromium so that one render guard at a time can be
// neutralised, for the leak probe in generate-pdf-protected-resources.test.mjs:
//   bypassCSP: the context ignores the page's Content-Security-Policy, so only
//              the request route still stands between the page and the network;
//   dropRoute: page.route() becomes a no-op, so only the CSP does.
// Both false is the production behaviour; both true is the control that must leak.

export function wrapBrowser(browser, { bypassCSP = false, dropRoute = false } = {}, { closeReal = false } = {}) {
  return {
    async newContext(options) {
      const context = await browser.newContext({ ...options, ...(bypassCSP ? { bypassCSP: true } : {}) });
      if (dropRoute) {
        const newPage = context.newPage.bind(context);
        context.newPage = async () => {
          const page = await newPage();
          page.route = async () => {};
          return page;
        };
      }
      return context;
    },
    // A test that shares one browser closes it itself; a launcher hands the
    // browser to production code, which closes it.
    async close() { if (closeReal) await browser.close(); },
  };
}
