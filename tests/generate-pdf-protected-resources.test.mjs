/** Moving protected render scratch files must preserve local resource URLs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { SANDBOX_DATA_ROOT } from './helpers.mjs';
import { wrapBrowser } from './helpers/leak-probe-browser.mjs';
import { toolRequired } from './required-tools.mjs';
import { renderHtmlToPdf, RENDER_CSP, injectRenderCsp } from '../generate-pdf.mjs';

const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
  + '2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n%%EOF');

test('protected rendering writes the browser-normalized HTML only to private scratch', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async () => {
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-resource-stub-'));
  let transformed = false;
  const normalized = '<!doctype html><html><head><base href="file:///normalized/"></head><body>CV</body></html>';
  try {
    await renderHtmlToPdf('<p>CV</p>', join(root, 'cv.pdf'), {
      workspaceRoot: root, noClobber: true, format: 'a4',
      launchBrowser: async () => ({
        async newContext(options) {
          assert.equal(options.javaScriptEnabled, false);
          return {
            async newPage() { return {
              async route() {},
              async evaluate(_callback, value) {
                if (!value) return;
                assert.equal(value.baseHref, pathToFileURL(root + '/').href);
                assert.ok(value.html.includes('<p>CV</p>'));
                transformed = true;
                return normalized;
              },
              async setContent(html) {
                assert.equal(transformed, true);
                assert.equal(html, normalized);
              },
              async pdf() { return PDF; },
              async close() {},
            }; },
            async close() {},
          };
        },
        async close() {},
      }),
    });
    assert.deepEqual(readFileSync(join(root, 'cv.pdf')), PDF);
    // The scratch copy never lands in the workspace, and nothing is left behind.
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('.career-ops-')), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The two browser tests below show the result (nothing loads). This one pins
// each guard on its own, so losing the route rule or the CSP alone is caught
// even while the other guard still hides it from the rendered output.
// Documents of three shapes: the CSP tag must be injected whatever the input
// has (full document, <html> without <head>, bare fragment).
// The shapes are also rendered with different options (baseDir, inputPath, none):
// the guards must not depend on them.
const GUARD_DOCUMENTS = [
  ['full document', '<!doctype html><html><head></head><body><img src="photo.svg"><p>CV</p></body></html>', { baseDir: true }],
  ['<html> without <head>, no baseDir', '<html><body><img src="photo.svg"><p>CV</p></body></html>', {}],
  ['bare fragment', '<img src="photo.svg"><p>CV</p>', { baseDir: true }],
  ['<head> opening with <meta charset> and <base>', '<!doctype html><html><head><meta charset="utf-8"><base href="https://example.com/"><title>CV</title></head><body><img src="photo.svg"><p>CV</p></body></html>', { baseDir: true }],
  ['<head> carrying attributes, rendered from an input path', '<!doctype html><html lang="en"><head data-x="1" class="c"><title>CV</title></head><body><img src="photo.svg"><p>CV</p></body></html>', { inputPath: true }],
];
for (const noClobber of [false, true]) {
  for (const [shape, document, withOptions] of GUARD_DOCUMENTS) {
    test(`${noClobber ? 'protected' : 'ordinary'} render, ${shape}: the route refuses host files and the CSP allows data: only`, {
      skip: process.platform === 'win32' && 'Protected writes require POSIX',
    }, async () => {
      const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'render-guards-'));
      let routeHandler;
      let routePattern;
      let setHtml = '';
      const events = [];
      try {
        await renderHtmlToPdf(document, join(root, 'cv.pdf'), {
          workspaceRoot: root, ...(withOptions.baseDir ? { baseDir: root } : {}), ...(withOptions.inputPath ? { inputPath: join(root, 'cv-input.html') } : {}), noClobber, format: 'a4',
          launchBrowser: async () => ({
            async newContext() {
              return {
                async newPage() { return {
                  async route(pattern, handler) { events.push('route'); routePattern = pattern; routeHandler = handler; },
                  async evaluate(_callback, value) { return value ? value.html : undefined; },
                  async setContent(html) { events.push('setContent'); setHtml = html; },
                  async pdf() { return PDF; },
                  async close() {},
                }; },
                async close() {},
              };
            },
            async close() {},
          }),
        });
        assert.equal(typeof routeHandler, 'function', 'the render installs a request route');
        // Requests made while the document loads must already be covered.
        assert.deepEqual(events.filter((event) => event === 'route' || event === 'setContent'), ['route', 'setContent'], 'the route is installed before the document is set');
        assert.equal(routePattern, '**/*', 'the route covers every request, not a narrower pattern');
        // Every request must end in exactly one action: a continue() that goes
        // out before a later abort() has already sent the request.
        // The same URL arrives as a navigation, a stylesheet, an image and so on:
        // the decision must not depend on what the request is for.
        const KINDS = [[true, 'document'], [false, 'stylesheet'], [false, 'image'], [false, 'font'], [false, 'script'], [false, 'fetch'], [false, 'other']];
        const decide = (url, [navigation, type]) => {
          const actions = [];
          routeHandler({
            request: () => ({ url: () => url, isNavigationRequest: () => navigation, resourceType: () => type, frame: () => ({}) }),
            continue: () => { actions.push('continue'); },
            abort: () => { actions.push('abort'); },
          });
          return actions;
        };
        for (const url of [
          'file:///etc/passwd',
          `file://${join(root, 'photo.svg')}`,
          'FILE:///etc/passwd',
          'http://169.254.169.254/latest/meta-data/',
          'https://example.com/pixel.png',
          'https://example.com/data:image/png;base64,AAAA', // data: inside an https URL
          'filesystem:https://example.com/temporary/photo.png',
          'blob:https://example.com/00000000-0000-0000-0000-000000000000',
          'ftp://example.com/x',
        ]) for (const kind of KINDS) assert.deepEqual(decide(url, kind), ['abort'], `${url} (${kind[1]}) is refused, once`);
        for (const url of ['data:image/png;base64,AAAA', 'about:blank']) for (const kind of KINDS) assert.deepEqual(decide(url, kind), ['continue'], `${url} (${kind[1]}) is allowed, once`);
        // The CSP is the second layer. Read the policy the browser is given, from
        // the tag in the document passed to setContent, and compare it whole:
        // every directive and every source, case-folded (scheme names such as
        // FILE: are case-insensitive). A new directive or source must be a
        // deliberate change to this list, never a side effect.
        // Count every CSP tag whatever the order of its attributes, then read the
        // one that is there.
        const tags = [...setHtml.matchAll(/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi)];
        assert.equal(tags.length, 1, 'the document carries exactly one CSP tag');
        assert.ok(tags[0].index < setHtml.indexOf('<img'), 'the CSP tag comes before any resource');
        for (const earlier of ['<meta charset', '<base', '<title', '<link', '<style']) {
          const at = setHtml.toLowerCase().indexOf(earlier);
          assert.ok(at === -1 || tags[0].index < at, `the CSP tag comes before ${earlier}`);
        }
        const body = setHtml.search(/<body\b/i);
        assert.ok(body === -1 || tags[0].index < body, 'the CSP tag is not inside <body>');
        assert.ok(!/<!--(?:(?!-->)[\s\S])*Content-Security-Policy/i.test(setHtml.slice(0, tags[0].index + tags[0][0].length)), 'the CSP tag is not inside a comment');
        const content = /\bcontent\s*=\s*"([^"]*)"/i.exec(tags[0][0])?.[1];
        assert.equal(content, RENDER_CSP, 'the tag carries RENDER_CSP unchanged');
        // A browser applies the first occurrence of a repeated directive and
        // ignores the rest, so a repeat is refused here rather than folded into
        // a map that would keep the last one.
        const entries = content.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
          const [name, ...sources] = part.split(/\s+/);
          return [name.toLowerCase(), sources.map((source) => source.toLowerCase()).sort()];
        });
        const names = entries.map(([name]) => name);
        assert.deepEqual(names, [...new Set(names)], `no directive is repeated: ${names.join(', ')}`);
        assert.deepEqual(Object.fromEntries(entries), {
          'default-src': ["'none'"],
          'img-src': ['data:'],
          'font-src': ['data:'],
          'style-src': ["'unsafe-inline'", 'data:'],
          'frame-src': ["'none'"],
          'child-src': ["'none'"],
          'object-src': ["'none'"],
          'base-uri': ["'none'"],
          'form-action': ["'none'"],
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

// injectRenderCsp is called on its own, because the normal render reaches some of
// its branches only after the print-CSS step has already added a <head>.
test('injectRenderCsp puts exactly one CSP tag first, in every document shape', () => {
  const tag = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi;
  const shapes = {
    'head': ['<html><head><title>CV</title></head><body>body</body></html>', '<title'],
    'head with attributes': ['<html lang="en"><head data-x="1" class="c"><title>CV</title></head><body>body</body></html>', '<title'],
    'upper case tags': ['<HTML><HEAD><TITLE>CV</TITLE></HEAD><BODY>body</BODY></HTML>', '<title'],
    'doctype and head': ['<!doctype html><html><head><meta charset="utf-8"><base href="https://example.com/"></head><body>body</body></html>', '<meta charset'],
    '<html> without <head>': ['<html><body>body</body></html>', '<body'],
    '<html> with attributes, without <head>': ['<html lang="en" class="x"><body>body</body></html>', '<body'],
    'doctype and <html> without <head>': ['<!doctype html><html><body>body</body></html>', '<body'],
    'bare fragment': ['<p>body</p>', '<p'],
    'plain text': ['body', 'body'],
  };
  for (const [name, [html, firstContent]] of Object.entries(shapes)) {
    const out = injectRenderCsp(html);
    const tags = [...out.matchAll(tag)];
    assert.equal(tags.length, 1, `${name}: exactly one CSP tag`);
    assert.ok(tags[0].index < out.toLowerCase().indexOf(firstContent), `${name}: the tag comes before ${firstContent}`);
    assert.equal(/\bcontent\s*=\s*"([^"]*)"/i.exec(tags[0][0])?.[1], RENDER_CSP, `${name}: the tag carries RENDER_CSP`);
    assert.ok(out.includes('body'), `${name}: the document content is kept`);
  }
});

// End to end: a real Chromium renders a page whose every kind of subresource
// points at a local HTTP server that counts what it receives. Whatever the
// route or the CSP do internally, no request may reach that server. Each guard
// is also tried alone (the other one neutralised), so losing one cannot hide
// behind the other; a control run with both neutralised must reach the server,
// otherwise the probe would prove nothing.
// Playwright's page.route does not see a rel=prefetch request, so with the CSP
// bypassed that one request is expected; the CSP (default-src 'none') is what
// stops it, and the 'CSP only' regime below proves it does.
const ROUTE_BLIND = ['prefetch.bin'];
// (A meta refresh is left out on purpose: a blocked navigation replaces the page
// with an error page and fails the render itself, it does not leak.)
const LEAK_PATHS = ['sheet.css', 'import.css', 'font.woff2', 'bg.png', 'pic.svg', 'set.png', 'frame.html', 'object.svg',
  'embed.svg', 'video.mp4', 'poster.png', 'audio.mp3', 'script.js', 'icon.png', 'prefetch.bin'];
const leakDocuments = (origin) => {
  const u = (name) => `${origin}/${name}`;
  const head = `<link rel="stylesheet" href="${u('sheet.css')}"><style>@import url(${u('import.css')});`
    + ` @font-face { font-family: leak; src: url(${u('font.woff2')}); } body { background: url(${u('bg.png')}); font-family: leak; }</style>`
    + `<link rel="icon" href="${u('icon.png')}"><link rel="prefetch" href="${u('prefetch.bin')}">`
;
  const body = `<img src="${u('pic.svg')}"><img srcset="${u('set.png')} 1x"><iframe src="${u('frame.html')}"></iframe>`
    + `<object data="${u('object.svg')}"></object><embed src="${u('embed.svg')}"><video src="${u('video.mp4')}" poster="${u('poster.png')}"></video>`
    + `<audio src="${u('audio.mp3')}"></audio><script src="${u('script.js')}"></script><p>CV</p>`;
  return [
    ['full document, resources in <head>', `<!doctype html><html><head>${head}</head><body>${body}</body></html>`],
    ['bare fragment', `<style>@import url(${u('import.css')});</style>${body}`],
    ['<head> opening with <meta charset> and <base>', `<!doctype html><html><head><meta charset="utf-8"><base href="${origin}/">${head}</head><body>${body}</body></html>`],
    ['<head> carrying attributes', `<!doctype html><html lang="en"><head data-x="1" class="c">${head}</head><body>${body}</body></html>`],
  ];
};
const LEAK_REGIMES = [
  // [name, context gets bypassCSP, page.route is a no-op, the probe must see requests]
  ['both guards (production)', false, false, false],
  ['route only (CSP bypassed)', true, false, false],
  ['CSP only (route removed)', false, true, false],
  ['control: neither guard', true, true, true],
];
for (const noClobber of [false, true]) {
  for (const [regime, bypassCSP, dropRoute, expectLeak] of LEAK_REGIMES) {
    test(`${noClobber ? 'protected' : 'ordinary'} render, ${regime}: ${expectLeak ? 'the probe sees requests' : 'no request reaches a local server'}`, {
      skip: process.platform === 'win32' && 'Protected writes require POSIX',
    }, async (t) => {
      let browser;
      try { browser = await chromium.launch({ headless: true }); }
      catch (error) {
        if (toolRequired('browser')) throw error;
        t.skip(`Chromium unavailable: ${error.message.split('\n')[0]}`);
        return;
      }
      const seen = [];
      const server = createServer((req, res) => {
        seen.push(req.url.split('?')[0].slice(1));
        // A request the browser gives up on must not raise an unhandled error.
        req.on('error', () => {});
        res.on('error', () => {});
        res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
        res.end('x');
      });
      server.on('connection', (socket) => socket.on('error', () => {}));
      server.on('clientError', (_error, socket) => socket.destroy());
      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const origin = `http://127.0.0.1:${server.address().port}`;
      const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'leak-probe-'));
      let runs = 0;
      const regime = { bypassCSP, dropRoute };
      const outside = mkdtempSync(join(tmpdir(), 'leak-probe-outside-'));
      const bridge = fileURLToPath(new URL('./helpers/leak-probe-orgo-bridge.mjs', import.meta.url));
      // Every way into the renderer ends in the same renderInPage, so each one
      // is rendered: options the render branches on, the launcher production
      // code picks when none is injected, and the shared PDF browser.
      const ROUTES = [
        ['', {}, 'injected'],
        [', with a report number', { reportNum: '7', kind: 'cover' }, 'injected'],
        [', with an input path', { inputPath: join(root, 'cv-input.html') }, 'injected'],
        [', with no workspaceRoot option', { workspaceRoot: null }, 'injected'],
        [', with a baseDir outside the workspace', { baseDir: outside }, 'injected'],
        [', through the default launcher', {}, 'bridge'],
        // The shared painter is never used by a protected render (see renderHtmlToPdf).
        ...(noClobber ? [] : [[', through the shared PDF browser', {}, 'shared']]),
      ];
      const docs = leakDocuments(origin);
      // Every document shape through the plain route; every route on one full document.
      const plan = [...docs.map((doc) => [doc, ROUTES[0]]), ...ROUTES.slice(1).map((route) => [docs[0], route])];
      const saved = { regime: process.env.LEAK_PROBE_REGIME, module: process.env.ORGO_BROWSER_MODULE, shared: process.env.CAREER_OPS_PDF_SHARED, socket: process.env.CAREER_OPS_PDF_SOCKET, index: process.env.CAREER_OPS_PDF_INDEX, verify: process.env.CAREER_OPS_PDF_VERIFY };
      const restoreEnv = () => {
        for (const [key, value] of [['LEAK_PROBE_REGIME', saved.regime], ['ORGO_BROWSER_MODULE', saved.module], ['CAREER_OPS_PDF_SHARED', saved.shared], ['CAREER_OPS_PDF_SOCKET', saved.socket], ['CAREER_OPS_PDF_INDEX', saved.index], ['CAREER_OPS_PDF_VERIFY', saved.verify]]) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        delete globalThis.__leakProbeRegime;
      };
      try {
        for (const [[shape, html], [suffix, extra, launch]] of plan) {
          seen.length = 0;
          runs += 1; // noClobber refuses to replace an existing PDF: one file per render
          const options = { workspaceRoot: root, baseDir: root, noClobber, format: 'a4', ...extra };
          if (options.workspaceRoot === null) delete options.workspaceRoot;
          let painter;
          try {
            if (launch === 'injected') options.launchBrowser = async () => wrapBrowser(browser, regime);
            if (launch === 'bridge') {
              process.env.ORGO_BROWSER_MODULE = bridge;
              globalThis.__leakProbeRegime = regime;
            }
            if (launch === 'shared') {
              // The client starts the real painter process itself and hands it this
              // environment: its launcher is the probe bridge, with the same regime.
              const socketDir = realpathSync(mkdtempSync(join(tmpdir(), 'leak-probe-sock-')));
              chmodSync(socketDir, 0o755);
              painter = { dir: socketDir, socket: join(socketDir, 'pdf.sock') };
              Object.assign(process.env, {
                ORGO_BROWSER_MODULE: bridge, LEAK_PROBE_REGIME: JSON.stringify(regime),
                CAREER_OPS_PDF_SHARED: '1', CAREER_OPS_PDF_SOCKET: painter.socket,
                CAREER_OPS_PDF_INDEX: join(root, 'pdf-index.tsv'), CAREER_OPS_PDF_VERIFY: 'off',
              });
            }
            await renderHtmlToPdf(html, join(root, `cv-${runs}.pdf`), options);
          } finally {
            restoreEnv();
            if (painter) {
              // Stop the painter this run started, found by its own pid file.
              try { process.kill(Number(readFileSync(`${painter.socket}.pid`, 'utf8'))); } catch { /* already gone */ }
              rmSync(painter.dir, { recursive: true, force: true });
            }
          }
          const label = `${shape}${suffix}`;
          if (expectLeak) {
            assert.ok(seen.length >= 5, `${label}: with no guard the probe must see several requests, saw ${JSON.stringify(seen)}`);
            for (const name of ['sheet.css', 'pic.svg']) assert.ok(seen.includes(name) || shape === 'bare fragment' && name === 'sheet.css', `${label}: the probe sees ${name}`);
          } else {
            const leaked = bypassCSP && !dropRoute ? seen.filter((name) => !ROUTE_BLIND.includes(name)) : seen;
            assert.deepEqual(leaked, [], `${label}: requests reached the local server: ${JSON.stringify(seen)}`);
          }
        }
      } finally {
        await browser.close();
        // Keep-alive connections from a leaking render would hold close() open.
        server.closeAllConnections?.();
        await new Promise((resolveClose) => server.close(resolveClose));
        rmSync(root, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    });
  }
}

test('protected render never loads host files, whatever the base element says (Orgo policy)', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true }); }
  catch (error) {
    if (toolRequired('browser')) throw error;
    t.skip(`Chromium unavailable: ${error.message.split('\n')[0]}`);
    return;
  }
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-resources-'));
  const inputDir = join(root, 'input');
  // The Orgo browser cannot read host files and the render route aborts every
  // request that is not data: or about:. The files below exist on disk and
  // must still stay unloaded, for every base-element variant.
  const assets = join(inputDir, 'assets');
  const encodedAssets = join(inputDir, 'a&b');
  const resources = '<link rel="stylesheet" href="theme.css"><img id="photo" src="photo.svg"><p id="probe">CV</p>';
  const document = head => `<!doctype html><html><head>${head}</head><body>${resources}<script>window.ran = true</script></body></html>`;
  const cases = [
    ['default head', document(''), inputDir, 'CSS1Compat'],
    ['relative base resolves against the input directory', document('<base href="assets/">'), inputDir, 'CSS1Compat'],
    ['unquoted relative base resolves against the input directory', document('<base href=assets/>'), inputDir, 'CSS1Compat'],
    ['commented base', document('<!-- <base href="file:///missing/"> -->'), inputDir, 'CSS1Compat'],
    ['base-like raw text', document('<style>/* <base href="file:///missing/"> */</style>'), inputDir, 'CSS1Compat'],
    ['missing head and doctype', resources, inputDir, 'BackCompat'],
    ['encoded base attribute resolves against the input directory', document('<base href="a&amp;b/">'), inputDir, 'CSS1Compat'],
    ['the first base is removed like the ordinary render', document('<base href="assets/"><base href="file:///missing/">'), inputDir, 'CSS1Compat'],
    ['absolute base resolves against the input directory', document(`<base href="${pathToFileURL(assets + '/').href}">`), inputDir, 'CSS1Compat'],
  ];
  // Each directory holds a distinct stylesheet and image: had any of them
  // loaded, its colour or width would show which directory was read.
  const looks = new Map([
    [inputDir, { color: 'rgb(0, 128, 0)', width: 1 }],
    [assets, { color: 'rgb(0, 0, 128)', width: 2 }],
    [encodedAssets, { color: 'rgb(128, 0, 0)', width: 3 }],
  ]);
  try {
    for (const [dir, { color, width }] of looks) {
      mkdirSync(dir);
      writeFileSync(join(dir, 'theme.css'), `#probe { color: ${color}; }`);
      writeFileSync(join(dir, 'photo.svg'), `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}"><rect width="${width}" height="${width}" fill="red"/></svg>`);
    }
    for (const [index, [name, html, expectedDirectory, compatMode]] of cases.entries()) {
      await t.test(name, async () => {
        let observed;
        const output = join(root, `cv-${index}.pdf`);
        await renderHtmlToPdf(html, output, {
          workspaceRoot: root, baseDir: inputDir, noClobber: true, format: 'a4',
          launchBrowser: async () => ({
            async newContext(options) {
              const context = await browser.newContext(options);
              const newPage = context.newPage.bind(context);
              context.newPage = async () => {
                const page = await newPage();
                const pdf = page.pdf.bind(page);
                page.pdf = async options => {
                  observed = await page.evaluate(() => ({
                    base: document.baseURI,
                    image: document.querySelector('#photo').naturalWidth,
                    color: getComputedStyle(document.querySelector('#probe')).color,
                    compatMode: document.compatMode,
                    scriptRan: window.ran === true,
                  }));
                  return pdf(options);
                };
                return page;
              };
              return context;
            },
            async close() {}, // The suite owns this shared browser.
          }),
        });
        assert.ok(looks.has(expectedDirectory));
        assert.equal(observed.image, 0, 'the relative image is not loaded');
        assert.equal(observed.color, 'rgb(0, 0, 0)', 'the relative stylesheet is not applied');
        assert.equal(observed.compatMode, compatMode);
        assert.equal(observed.scriptRan, false);
        // The document is set in place, never navigated to a host file.
        assert.equal(observed.base, 'about:blank');
        assert.equal(readFileSync(output).subarray(0, 5).toString(), '%PDF-');
      });
    }
  } finally {
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a strict overflow draft is published through the protected writer', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async () => {
  // A page tree that counts three pages: --max-pages=1 with --strict-pages
  // rejects the render and keeps it as a sibling draft.
  const THREE_PAGES = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
    + '2 0 obj\n<< /Type /Pages /Count 3 >>\nendobj\n%%EOF');
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-overflow-'));
  try {
    await assert.rejects(
      () => renderHtmlToPdf('<p>CV</p>', join(root, 'cv.pdf'), {
        workspaceRoot: root, noClobber: true, format: 'a4', maxPages: 1, strictPages: true,
        launchBrowser: async () => ({
          async newContext(options) {
            assert.equal(options.javaScriptEnabled, false);
            return {
              async newPage() { return {
                async route() {},
                async evaluate(_callback, value) {
                  if (!value) return;
                  return '<!doctype html><html><head></head><body>CV</body></html>';
                },
                async goto() {}, async setContent() {}, async setContent() {},
                async pdf() { return THREE_PAGES; },
                async close() {},
              }; },
              async close() {},
            };
          },
          async close() {},
        }),
      }),
      /strict page budget/,
    );
    assert.equal(existsSync(join(root, 'cv.pdf')), false);
    assert.deepEqual(readFileSync(join(root, 'cv.overflow.pdf')), THREE_PAGES);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('protected rendering reports a manifest row it could not write', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async () => {
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-manifest-'));
  // data/pdf-index.tsv as a directory: the row cannot be written.
  mkdirSync(join(root, 'data', 'pdf-index.tsv'), { recursive: true });
  const marker = join(root, 'delivered');
  const previousMarker = process.env.CAREER_OPS_PDF_DELIVERY_MARKER;
  process.env.CAREER_OPS_PDF_DELIVERY_MARKER = marker;
  try {
    await assert.rejects(() => renderHtmlToPdf('<p>CV</p>', join(root, 'cv.pdf'), {
      workspaceRoot: root, noClobber: true, format: 'a4',
      launchBrowser: async () => ({
        async newContext() {
          return {
            async newPage() { return {
              async route() {},
              async evaluate(_callback, value) {
                if (!value) return;
                return '<!doctype html><html><head></head><body>CV</body></html>';
              },
              async goto() {}, async setContent() {},
              async pdf() { return PDF; },
              async close() {},
            }; },
            async close() {},
          };
        },
        async close() {},
      }),
    }), /data\/pdf-index\.tsv/);
    assert.deepEqual(readFileSync(join(root, 'cv.pdf')), PDF, 'the published PDF is kept for recovery');
    assert.equal(existsSync(marker), false, 'the delivery marker is not written for an incomplete registration');
  } finally {
    if (previousMarker === undefined) delete process.env.CAREER_OPS_PDF_DELIVERY_MARKER;
    else process.env.CAREER_OPS_PDF_DELIVERY_MARKER = previousMarker;
    rmSync(root, { recursive: true, force: true });
  }
});

test('protected styles rewrite CSS URL tokens only, with image-set() and xlink:href', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true }); }
  catch (error) {
    if (toolRequired('browser')) throw error;
    t.skip(`Chromium unavailable: ${error.message.split('\n')[0]}`);
    return;
  }
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-css-'));
  const inputDir = join(root, 'input');
  let scratch = '';
  try {
    mkdirSync(inputDir);
    for (const name of ['photo.png', 'photo2.png', 'photo image.png']) writeFileSync(join(inputDir, name), Buffer.from('x'));
    writeFileSync(join(inputDir, 'photo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="red"/></svg>');
    writeFileSync(join(inputDir, 'theme.css'), 'p { color: green; }');
    const html = `<!doctype html><html><head><style>
      #a { background-image: url(photo.png); }
      #b { content: "see url(photo.png)"; }
      /* url(photo.png) in a comment */
      #c { background-image: image-set("photo.png" 1x, "photo2.png" 2x); }
      #e { background-image: \\url(photo.png); }
      #f { background-image: \\75 rl(photo.png); }
      #g { background-image: url(photo\\20 image.png); }
      #h { color: red; } \\
      #nbsp { background-image: url("\\a0 photo.png"); }
      @\\69mport "theme.css";
      @import "theme.css";
    </style></head><body>
      <p id="a">a</p><p id="b">b</p>
      <div id="d" style="background-image: url(photo.png); content: 'url(photo.png)'"></div>
      <div id="crlf" style="background-image: u\\72&#13;&#10;l(photo2.png)"></div>
      <div id="crlfstr" style="background-image: url(&quot;photo\\&#13;&#10;.png&quot;)"></div>
      <img id="nbspimg" src="&#160;photo.png" width="1" height="1">
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
        <image id="img" xlink:href="photo.svg" width="1" height="1"/>
        <filter><feImage id="fei" xlink:href="photo.svg"/></filter>
      </svg>
    </body></html>`;
    await renderHtmlToPdf(html, join(root, 'cv.pdf'), {
      workspaceRoot: root, baseDir: inputDir, noClobber: true, format: 'a4',
      launchBrowser: async () => ({
        async newContext(options) {
          const context = await browser.newContext(options);
          const newPage = context.newPage.bind(context);
          context.newPage = async () => {
            const page = await newPage();
            const setContent = page.setContent.bind(page);
            page.setContent = async (html, options) => {
              scratch = html;
              return setContent(html, options);
            };
            return page;
          };
          return context;
        },
        async close() {},
      }),
    });
    const href = (name) => pathToFileURL(join(inputDir, name)).href;
    assert.ok(scratch.includes(`#nbsp { background-image: url("${href('\u00a0photo.png')}"); }`), 'a leading NBSP is part of the CSS url(), not trimmed away');
    assert.ok(scratch.includes(`<img id="nbspimg" src="${href('\u00a0photo.png')}"`), 'a leading NBSP in src is part of the path');
    assert.ok(scratch.includes(`#a { background-image: url("${href('photo.png')}"); }`), 'a relative url() is rewritten');
    assert.ok(scratch.includes('#b { content: "see url(photo.png)"; }'), 'a url( inside a string is not a URL token');
    assert.ok(scratch.includes('/* url(photo.png) in a comment */'), 'a url( inside a comment is not a URL token');
    assert.ok(scratch.includes(`image-set("${href('photo.png')}" 1x, "${href('photo2.png')}" 2x)`), 'image-set string candidates are rewritten');
    assert.ok(scratch.includes(`#e { background-image: \\url("${href('photo.png')}"); }`), 'an escaped identifier \\url( names the url() token and keeps its spelling');
    assert.ok(scratch.includes(`#f { background-image: \\75 rl("${href('photo.png')}"); }`), 'a hex-escaped identifier \\75 rl( names the url() token and keeps its spelling');
    assert.ok(scratch.includes(`@import "${href('theme.css')}";`), 'the @import string is rewritten');
    assert.ok(scratch.includes(`@\\69mport "${href('theme.css')}";`), 'an escaped @import keyword is decoded and keeps its spelling');
    assert.ok(scratch.includes(`^ url("${href('photo image.png')}")`) || scratch.includes(`url("${href('photo image.png')}")`), 'a hex escape in an unquoted url() keeps the space in the name');
    assert.ok(scratch.includes('#h { color: red; } \\\n'), 'a backslash before a newline does not stall the scanner');
    assert.ok(scratch.includes('u\\72') && scratch.includes(`(&quot;${href('photo2.png')}&quot;)`), 'a CRLF after a hex escape is consumed as one whitespace');
    assert.ok(scratch.includes(`<div id="crlfstr" style="background-image: url(&quot;${href('photo.png')}&quot;)"></div>`),
      'a backslash-CRLF line continuation inside a quoted url() is part of the string');
    assert.ok(scratch.includes(`style="background-image: url(&quot;${href('photo.png')}&quot;); content: 'url(photo.png)'"`), 'an inline style rewrites its url() and leaves the string alone');
    assert.ok(scratch.includes(`<image id="img" xlink:href="${href('photo.svg')}"`), 'an SVG <image> xlink:href is rewritten');
    assert.ok(scratch.includes(`<feImage id="fei" xlink:href="${href('photo.svg')}"`), 'an SVG <feImage> xlink:href is rewritten');
  } finally {
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary and protected renders both leave host files unloaded when the HTML has a base element', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true }); }
  catch (error) {
    if (toolRequired('browser')) throw error;
    t.skip(`Chromium unavailable: ${error.message.split('\n')[0]}`);
    return;
  }
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-vs-ordinary-'));
  const inputDir = join(root, 'input');
  const assets = join(inputDir, 'assets');
  try {
    for (const [dir, color, width] of [[inputDir, 'rgb(0, 128, 0)', 1], [assets, 'rgb(0, 0, 128)', 2]]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'theme.css'), `#probe { color: ${color}; }`);
      writeFileSync(join(dir, 'photo.svg'), `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}"><rect width="${width}" height="${width}" fill="red"/></svg>`);
    }
    const html = '<!doctype html><html><head><base href="assets/"><link rel="stylesheet" href="theme.css"></head>'
      + '<body><img id="photo" src="photo.svg"><p id="probe">CV</p></body></html>';
    const observe = async (noClobber, output) => {
      let observed;
      await renderHtmlToPdf(html, output, {
        workspaceRoot: root, baseDir: inputDir, noClobber, format: 'a4',
        launchBrowser: async () => ({
          async newContext(options) {
            const context = await browser.newContext(options);
            const newPage = context.newPage.bind(context);
            context.newPage = async () => {
              const page = await newPage();
              const pdf = page.pdf.bind(page);
              page.pdf = async options => {
                observed = await page.evaluate(() => ({
                  image: document.querySelector('#photo').naturalWidth,
                  color: getComputedStyle(document.querySelector('#probe')).color,
                }));
                return pdf(options);
              };
              return page;
            };
            return context;
          },
          async close() {},
        }),
      });
      return observed;
    };
    const ordinary = await observe(false, join(root, 'ordinary.pdf'));
    const protectedRun = await observe(true, join(root, 'protected.pdf'));
    assert.deepEqual(protectedRun, ordinary, 'both paths treat the base element the same way');
    assert.deepEqual(protectedRun, { image: 0, color: 'rgb(0, 0, 0)' }, 'no host file is loaded by either path');
  } finally {
    await browser.close();
    rmSync(root, { recursive: true, force: true });
  }
});


// Runs the page-side protected HTML rewriter without Chromium: the stub
// page.evaluate invokes the real callback with a minimal DOMParser exposing
// only <style> elements, which is all the CSS URL rewriter reads.
async function rewriteCssInProtectedRender(css, root, inputDir) {
  const styles = [];
  const PreviousDOMParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString(html) {
      styles.length = 0;
      for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) styles.push({ textContent: match[1] });
      return {
        querySelector: () => null,
        querySelectorAll: (selector) => (selector === 'style' ? styles : []),
        doctype: null,
        documentElement: {
          get outerHTML() {
            return '<html><head>'
              + styles.map((style) => `<style>${style.textContent}</style>`).join('')
              + '</head><body></body></html>';
          },
        },
      };
    }
  };
  let scratchHtml = '';
  try {
    await renderHtmlToPdf(`<!doctype html><html><body><style>${css}</style></body></html>`, join(root, 'cv.pdf'), {
      workspaceRoot: root, baseDir: inputDir, noClobber: true, format: 'a4',
      launchBrowser: async () => ({
        async newContext() {
          return {
            async newPage() { return {
              async route() {},
              async evaluate(callback, value) {
                if (value === undefined || value === null) return undefined;
                return await callback(value);
              },
              async setContent(html) { scratchHtml = html; },
              async pdf() { return PDF; },
              async close() {},
            }; },
            async close() {},
          };
        },
        async close() {},
      }),
    });
  } finally {
    if (PreviousDOMParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = PreviousDOMParser;
  }
  return scratchHtml;
}

test('protected CSS rewriting output is unchanged for balanced image-set and string/comment content', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async () => {
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-css-normal-'));
  const inputDir = join(root, 'input');
  mkdirSync(inputDir);
  const href = (name) => pathToFileURL(join(inputDir, name)).href;
  try {
    const html = await rewriteCssInProtectedRender([
      '#a { background-image: url(photo.png); }',
      '#b { content: \'see image-set("x.png" 1x)\'; }',
      '/* image-set(y.png) */',
      '#c { background-image: image-set("photo.png" 1x, url(photo2.png) 2x); }',
    ].join('\n'), root, inputDir);
    assert.ok(html.includes(`#a { background-image: url("${href('photo.png')}"); }`), 'url() is rewritten');
    assert.ok(html.includes('#b { content: \'see image-set("x.png" 1x)\'; }'), 'image-set( inside a string stays as written');
    assert.ok(html.includes('/* image-set(y.png) */'), 'image-set( inside a comment stays as written');
    assert.ok(html.includes(`#c { background-image: image-set("${href('photo.png')}" 1x, url("${href('photo2.png')}") 2x); }`),
      'balanced image-set() candidates are rewritten as before');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('protected CSS indexing skips /* inside an unquoted url() token', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async () => {
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-css-url-comment-'));
  const inputDir = join(root, 'input');
  mkdirSync(inputDir);
  const href = (name) => pathToFileURL(join(inputDir, name)).href;
  try {
    // CSS Syntax 3: inside an unquoted url(), `/*` is URL content, not a
    // comment start, so the group boundary scan must not stop there and
    // must still index the later image-set() group.
    const html = await rewriteCssInProtectedRender(
      'a { background: url(foo/*bar) }\nb { background: image-set("photo.png" 1x) }',
      root, inputDir);
    assert.ok(html.includes(`a { background: url("${href('foo/*bar')}") }`), '/* is URL content inside an unquoted url() token');
    assert.ok(html.includes(`b { background: image-set("${href('photo.png')}" 1x) }`), 'a later image-set() group is indexed after a url() holding /*');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('protected CSS image-set() splitting skips /* inside an unquoted url() token', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async () => {
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-css-image-set-url-comment-'));
  const inputDir = join(root, 'input');
  mkdirSync(inputDir);
  const href = (name) => pathToFileURL(join(inputDir, name)).href;
  try {
    // CSS Syntax 3: the `/*` inside an unquoted url() is URL content, so the
    // image-set() candidate splitter must not stop there and must rewrite the
    // string candidate that follows it.
    const html = await rewriteCssInProtectedRender(
      'a { background: image-set(url(foo/*bar) 1x, "photo.png" 2x) }',
      root, inputDir);
    assert.ok(html.includes(`a { background: image-set(url("${href('foo/*bar')}") 1x, "${href('photo.png')}" 2x) }`),
      'the string candidate after a url() holding /* is still rewritten');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('protected CSS rewriting handles many unmatched image-set( groups in linear time', {
  skip: process.platform === 'win32' && 'Protected writes require POSIX',
}, async () => {
  const root = mkdtempSync(join(SANDBOX_DATA_ROOT, 'protected-css-rescan-'));
  const inputDir = join(root, 'input');
  mkdirSync(inputDir);
  const href = (name) => pathToFileURL(join(inputDir, name)).href;
  // 40k unmatched opens (~440 KB): rescanning the suffix per open is
  // quadratic (tens of seconds); a single boundary scan stays well under 5 s.
  const css = 'a{background-image:image-set("ok.png" 1x)}'
    + 'image-set('.repeat(40000)
    + 'x{background-image:url(photo.png)}'
    + 'b{content:"image-set("}'
    + 'c{background-image:-webkit-image-set("ok.png" 2x)}';
  try {
    const startedAt = Date.now();
    const html = await rewriteCssInProtectedRender(css, root, inputDir);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 5000, `unmatched CSS groups were rescanned (${elapsed}ms)`);
    assert.ok(html.includes(`a{background-image:image-set("${href('ok.png')}" 1x)}`), 'the leading balanced image-set() is rewritten');
    assert.ok(html.includes(`c{background-image:-webkit-image-set("${href('ok.png')}" 2x)}`), 'the trailing balanced -webkit-image-set() is rewritten');
    assert.ok(html.includes(`x{background-image:url("${href('photo.png')}")}`), 'url() after the unmatched opens is still rewritten');
    assert.ok(html.includes('b{content:"image-set("}'), 'the string after the unmatched opens is unchanged');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
