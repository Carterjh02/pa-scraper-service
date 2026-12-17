import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { randomUUID } from 'node:crypto';

// Standalone diagnostic: no application imports, credentials or storage writes.
const HOME = 'https://www.pamartinfl.gov/';
const root = path.resolve('audit-output', `martin-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}`);
const MAX_ASSET = 10 * 1024 * 1024;
const MAX_TOTAL = 100 * 1024 * 1024;
const events = [], interactions = [], snapshots = [], network = [];
const pending = new Set(), pageIds = new WeakMap();
let nextPage = 0, nextCapture = 0, nextAsset = 0, totalBytes = 0;
let browser, context, terminal, stopping = false, finishReason = 'completed';
const now = () => new Date().toISOString();
const pageId = p => pageIds.get(p) ?? null;
const errorText = e => String(e);
const sensitive = /(?:token|secret|password|passwd|authorization|api[-_]?key|session|credential|cookie|csrf|xsrf)/i;
const authPath = /\/(?:login|logon|sign[-_]?in|oauth|auth|authenticate|token|logout)(?:[/?#]|$)/i;
function safeUrl(value) {
  try {
    const u = new URL(value);
    for (const key of [...u.searchParams.keys()]) if (sensitive.test(key)) u.searchParams.delete(key);
    u.username = ''; u.password = '';
    return u.href;
  } catch { return String(value ?? ''); }
}
function log(type, data = {}) { events.push({ at: now(), type, ...data }); }
const writeJson = (filename, value) => fs.writeFile(path.join(root, filename), JSON.stringify(value, null, 2));
function track(task) {
  pending.add(task);
  task.then(() => pending.delete(task), e => { pending.delete(task); log('capture-error', { error: errorText(e) }); });
}
async function drain(ms = 8000) {
  const deadline = Date.now() + ms;
  while (pending.size && Date.now() < deadline) {
    let timer;
    try {
      await Promise.race([Promise.allSettled([...pending]), new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]);
    } finally { clearTimeout(timer); }
  }
}
async function saveIndex() {
  await Promise.all([
    writeJson('navigation-events.json', events),
    writeJson('interactions.json', interactions),
    writeJson('network-responses.json', network),
    writeJson('snapshots.json', snapshots),
    writeJson('audit-summary.json', { county: 'Martin', startUrl: HOME, updatedAt: now(), finishReason, tabsSeen: nextPage, captures: nextCapture, interactions: interactions.length, networkResponses: network.length, networkAssetBytes: totalBytes, pendingCaptures: pending.size })
  ]);
}
function attach(p) {
  if (pageIds.has(p)) return;
  const id = ++nextPage;
  pageIds.set(p, id);
  log('tab-opened', { tab: id, url: safeUrl(p.url()) });
  console.log(`\n[Tab ${id} opened] ${safeUrl(p.url())}`);
  p.opener().then(opener => { if (opener) log('popup-opener', { tab: id, openerTab: pageId(opener) }); }).catch(() => {});
  p.on('popup', popup => { attach(popup); log('popup', { openerTab: id, tab: pageId(popup) }); });
  p.on('framenavigated', frame => log('navigation', { tab: id, main: frame === p.mainFrame(), url: safeUrl(frame.url()), frameName: frame.name() }));
  p.on('pageerror', e => log('page-error', { tab: id, error: errorText(e) }));
  p.on('crash', () => log('page-crash', { tab: id }));
  p.on('close', () => { log('tab-closed', { tab: id, url: safeUrl(p.url()) }); if (!stopping) console.log(`\n[Tab ${id} closed] Closed pages cannot be captured again.`); });
  p.on('download', d => log('download', { tab: id, url: safeUrl(d.url()), suggestedFilename: d.suggestedFilename() }));
}
function attachNetwork() {
  context.on('requestfailed', req => log('request-failed', { url: safeUrl(req.url()), method: req.method(), resourceType: req.resourceType(), error: req.failure()?.errorText }));
  context.on('response', response => {
    if (stopping) return;
    const req = response.request(), type = req.resourceType();
    const ct = response.headers()['content-type'] || '';
    if (!['document', 'xhr', 'fetch', 'image'].includes(type) && !/image\/|application\/pdf|sketch|drawing/i.test(ct + response.url())) return;
    let tab = null, frameUrl = null;
    try { const frame = req.frame(); tab = pageId(frame.page()); frameUrl = safeUrl(frame.url()); } catch { /* early navigation or service worker */ }
    const item = { at: now(), tab, frameUrl, url: safeUrl(response.url()), method: req.method(), resourceType: type, status: response.status(), contentType: ct, redirectedFrom: req.redirectedFrom() ? safeUrl(req.redirectedFrom().url()) : null };
    network.push(item);
    // Public diagnostic only. Do not record headers, cookies, auth payloads or login responses.
    if (authPath.test(response.url()) || /(?:token|secret|password|api[-_]?key)=/i.test(response.url())) { item.skipped = 'authentication-related URL'; return; }
    if (['xhr', 'fetch'].includes(type)) {
      const post = req.postData();
      if (post && post.length <= 30000 && !sensitive.test(post)) item.postData = post;
    }
    if (!response.ok() || !(/image\/|json|xml|html|application\/pdf|text\/plain/i.test(ct) || ['xhr', 'fetch', 'image'].includes(type))) return;
    if (Number(response.headers()['content-length'] || 0) > MAX_ASSET || totalBytes >= MAX_TOTAL) { item.skipped = 'size limit'; return; }
    track((async () => {
      try {
        const bytes = await response.body();
        if (bytes.length > MAX_ASSET || totalBytes + bytes.length > MAX_TOTAL) { item.skipped = 'size limit'; return; }
        // Avoid storing obvious authentication responses returned by unrelated endpoints.
        if (/json|text\/plain/i.test(ct) && /"(?:access_token|refresh_token|password|client_secret)"\s*:/i.test(bytes.toString('utf8'))) { item.skipped = 'authentication data'; return; }
        const ext = /image\/png/i.test(ct) ? 'png' : /image\/jpe?g/i.test(ct) ? 'jpg' : /image\/gif/i.test(ct) ? 'gif' : /image\/svg/i.test(ct) ? 'svg' : /image\/webp/i.test(ct) ? 'webp' : /json/i.test(ct) ? 'json' : /html/i.test(ct) ? 'html' : /xml/i.test(ct) ? 'xml' : /pdf/i.test(ct) ? 'pdf' : /text\//i.test(ct) ? 'txt' : 'bin';
        totalBytes += bytes.length;
        const file = `network-assets/${String(++nextAsset).padStart(4, '0')}.${ext}`;
        await fs.writeFile(path.join(root, file), bytes);
        item.file = file; item.bytes = bytes.length;
      } catch (e) { item.captureError = errorText(e); }
    })());
  });
}

async function installInteractionRecorder() {
  await context.exposeBinding('__martinAuditRecord', ({ page, frame }, data) => {
    const record = { id: interactions.length + 1, at: now(), tab: pageId(page), pageUrl: safeUrl(data.documentUrl || page.url()), frameUrl: safeUrl(data.documentUrl || frame.url()), ...data };
    delete record.documentUrl;
    interactions.push(record);
    console.log(`\n[Action ${record.id} | Tab ${record.tab}] ${record.type}: ${record.selector} ${String(record.text || '').slice(0, 80)}`);
  });
  await context.addInitScript(() => {
    const privateField = e => e.matches('input[type=password],input[type=hidden]') || /password|token|secret|credential|csrf|xsrf/i.test(`${e.id} ${e.getAttribute('name') || ''}`);
    const selector = el => {
      const parts = [];
      for (let node = el; node instanceof Element; node = node.parentElement) {
        if (node.id) {
          const id = '#' + CSS.escape(node.id);
          if (document.querySelectorAll(id).length === 1) { parts.unshift(id); break; }
        }
        const tag = CSS.escape(node.localName);
        const siblings = node.parentElement ? [...node.parentElement.children].filter(s => s.localName === node.localName) : [node];
        parts.unshift(tag + (siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : ''));
      }
      return parts.join(' > ');
    };
    function describe(el) {
      if (!el || privateField(el)) return null;
      const candidates = [selector(el)];
      for (const name of ['name', 'data-testid', 'aria-label', 'title', 'role']) {
        const val = el.getAttribute(name);
        if (val) candidates.push(`${CSS.escape(el.localName)}[${name}="${CSS.escape(val)}"]`);
      }
      return { selector: candidates[0], candidates: [...new Set(candidates)].map(css => ({ css, matches: (() => { try { return document.querySelectorAll(css).length; } catch { return null; } })() })), tag: el.tagName, text: (el.innerText || el.textContent || '').trim().slice(0, 500), attributes: Object.fromEntries([...el.attributes].filter(a => !/token|secret|password|csrf|xsrf/i.test(a.name)).map(a => [a.name, a.value.slice(0, 2000)])), outerHTML: el.outerHTML.slice(0, 10000) };
    }
    const report = event => {
      if (event.type === 'keydown' && event.key !== 'Enter') return;
      const raw = event.composedPath().find(n => n instanceof Element);
      if (!raw || privateField(raw)) return;
      const el = raw.closest('a,button,input,textarea,select,label,[role=button],[role=link],[role=tab],[role=option],[onclick],[ng-click],[data-ng-click],tr,[role=row],li') || raw;
      if (privateField(el)) return;
      const row = raw.closest('tr,[role=row]');
      const form = el.closest('form');
      const target = describe(el);
      if (!target) return;
      window.__martinAuditRecord({
        type: event.type, key: event.type === 'keydown' ? event.key : undefined, documentUrl: location.href,
        ...target, rawTarget: describe(raw), parent: describe(el.parentElement), row: describe(row),
        formSelector: form ? selector(form) : null,
        value: ['change', 'keydown'].includes(event.type) && 'value' in el ? String(el.value).slice(0, 1000) : undefined,
        selectedText: el.matches('select') ? el.selectedOptions[0]?.text : undefined,
      }).catch(() => {});
    };
    for (const type of ['click', 'change', 'submit', 'keydown']) document.addEventListener(type, report, true);
  });
}

async function snapshot(p, directory, entry) {
  if (p.isClosed()) return;
  const id = pageId(p);
  const tabDir = path.join(directory, `tab-${String(id).padStart(2, '0')}`);
  await fs.mkdir(tabDir, { recursive: true });
  const tab = { tab: id, url: safeUrl(p.url()), title: await p.title().catch(() => ''), frames: [] };
  entry.tabs.push(tab);
  console.log(`  Capturing tab ${id}: ${tab.title || tab.url}`);
  // Do not wait for networkidle: maps and other pages can keep polling indefinitely.
  await p.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
  for (const [i, frame] of p.frames().entries()) {
    const prefix = `frame-${String(i).padStart(2, '0')}`;
    const info = { prefix, url: safeUrl(frame.url()), name: frame.name(), main: frame === p.mainFrame() };
    tab.frames.push(info);
    try {
      const inventory = await frame.evaluate(() => {
        const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
        const describe = e => ({ tag: e.tagName, id: e.id, name: e.getAttribute('name'), className: e.getAttribute('class'), type: e.getAttribute('type'), role: e.getAttribute('role'), text: (e.innerText || e.textContent || '').trim().slice(0, 500), ariaLabel: e.getAttribute('aria-label'), title: e.getAttribute('title'), href: e.matches('a') ? e.getAttribute('href') : null, visible: visible(e) });
        const src = value => value?.startsWith('data:') ? { inline: true, length: value.length, prefix: value.slice(0, 60) } : value;
        return {
          text: document.body?.innerText || '', title: document.title,
          controls: [...document.querySelectorAll('input:not([type=hidden]):not([type=password]),select,textarea,button,a,[role=button],[role=link],[role=tab],[onclick]')].slice(0, 4000).map(describe),
          grids: [...document.querySelectorAll('table,[role=grid]')].slice(0, 150).map(e => ({ ...describe(e), rows: [...e.querySelectorAll('tr,[role=row]')].slice(0, 1000).map(row => ({ text: row.innerText, cells: [...row.querySelectorAll('td,th,[role=cell],[role=gridcell]')].map(c => c.innerText) })) })),
          images: [...document.images].map(e => ({ ...describe(e), src: src(e.getAttribute('src')), currentSrc: src(e.currentSrc), dataSrc: src(e.getAttribute('data-src')), alt: e.alt, width: e.naturalWidth, height: e.naturalHeight, nearbyText: (e.parentElement?.innerText || '').slice(0, 300) })),
          svgs: [...document.querySelectorAll('svg')].map(e => ({ ...describe(e), viewBox: e.getAttribute('viewBox') })),
          canvases: [...document.querySelectorAll('canvas')].map(e => ({ ...describe(e), width: e.width, height: e.height })),
          embedded: [...document.querySelectorAll('iframe,object,embed')].map(e => ({ ...describe(e), src: src(e.getAttribute('src') || e.getAttribute('data')) })),
          backgroundImages: [...document.querySelectorAll('body *')].map(e => ({ e, bg: getComputedStyle(e).backgroundImage })).filter(({ bg }) => bg && bg !== 'none').slice(0, 300).map(({ e, bg }) => ({ ...describe(e), background: src(bg) })),
          scripts: [...document.scripts].map(e => ({ id: e.id, type: e.type, src: e.getAttribute('src'), inlineLength: e.src ? 0 : e.textContent.length }))
        };
      });
      const { text, ...assets } = inventory;
      await fs.writeFile(path.join(tabDir, `${prefix}.txt`), text, 'utf8');
      await fs.writeFile(path.join(tabDir, `${prefix}-inventory.json`), JSON.stringify(assets, null, 2));
      // Full rendered DOM contains inline JSON and selectors. Use ordinary public properties only.
      await fs.writeFile(path.join(tabDir, `${prefix}.html`), await frame.content(), 'utf8');
      const canvas = frame.locator('canvas');
      const count = Math.min(await canvas.count(), 15);
      for (let n = 0; n < count; n++) {
        try {
          const png = await canvas.nth(n).evaluate(e => e.width * e.height <= 8000000 ? e.toDataURL('image/png') : null, undefined, { timeout: 3000 });
          if (png?.startsWith('data:image/png;base64,')) await fs.writeFile(path.join(tabDir, `${prefix}-canvas-${n}.png`), Buffer.from(png.split(',')[1], 'base64'));
        } catch (e) { log('canvas-unavailable', { tab: id, frame: i, index: n, error: errorText(e) }); }
      }
    } catch (e) { info.captureError = errorText(e); log('frame-capture-error', { tab: id, frame: i, error: errorText(e) }); }
  }
  try { await p.screenshot({ path: path.join(tabDir, 'page.png'), fullPage: true, timeout: 15000 }); }
  catch (e) { tab.screenshotError = errorText(e); }
}
async function capture(label) {
  const number = ++nextCapture;
  const name = `${String(number).padStart(3, '0')}-${label.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 55) || 'capture'}`;
  const directory = path.join(root, name);
  await fs.mkdir(directory, { recursive: true });
  const entry = { number, label, directory: name, at: now(), tabs: [] };
  snapshots.push(entry);
  const pages = context.pages().filter(p => !p.isClosed());
  console.log(`\n[Capture ${number}] ${label} (${pages.length} open tab(s))`);
  // Capture all tabs/windows, including the original property and municipality popup.
  for (const p of pages) {
    try { await snapshot(p, directory, entry); } catch (e) { log('tab-capture-error', { tab: pageId(p), error: errorText(e) }); }
  }
  await drain(3000);
  await saveIndex();
  console.log(`[Saved] ${name} | ${interactions.length} recorded actions`);
}

await fs.mkdir(path.join(root, 'network-assets'), { recursive: true });
try {
  browser = await chromium.launch({ headless: false });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: false });
  context.on('page', attach);
  attachNetwork();
  await installInteractionRecorder();
  const page = await context.newPage();
  await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => { log('initial-navigation-error', { error: errorText(e) }); console.warn('Initial page did not fully load; use the open browser to retry.'); });
  await capture('home');
  console.log(`\nMARTIN COUNTY MANUAL AUDIT\nOutput: ${root}\nUse an ordinary public property. Do not sign in or enter private credentials.\n1. Perform ONE action in Chromium (open search, submit, select a row, open a tab, etc.).\n2. Let the new page or section load. Return to the VS Code TERMINAL and press ENTER.\n3. Repeat for every page and each property detail section.\n4. When the municipality opens in another tab/window, leave BOTH open and press ENTER.\n5. Capture the building sketch and any relevant tabs or pagination.\n6. Type done in the terminal to save and close the audit. Do not close Chromium manually.\nENTER = capture all open tabs | label = named capture | done = final capture and exit\n`);
  terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  terminal.on('SIGINT', () => { finishReason = 'interrupted'; terminal.close(); });
  while (true) {
    let input;
    try { input = (await terminal.question('After the next browser action, press Enter (or type a label / done): ')).trim(); }
    catch { finishReason = 'terminal closed'; break; }
    if (input.toLowerCase() === 'done') { await capture('final'); break; }
    await capture(input || `step-${nextCapture + 1}`);
  }
} catch (e) {
  finishReason = 'error'; log('fatal-error', { error: errorText(e) }); console.error('Audit error:', e); process.exitCode = 1;
} finally {
  stopping = true;
  terminal?.close();
  await drain(8000);
  if (browser) await browser.close().catch(e => log('browser-close-error', { error: errorText(e) }));
  await drain(3000);
  await saveIndex();
  console.log(`\nAudit saved to:\n${root}\nZIP this folder and send it back for review.`);
}
