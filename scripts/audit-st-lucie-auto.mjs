import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';

// Standalone diagnostic. No app imports, production changes or Supabase access.
// Optional first argument: the current public St. Lucie search URL.
const START_URL = process.argv[2] || 'https://apps.paslc.gov/property-search/real-estate/basic-site-address';
const parsedStart = new URL(START_URL);
if (!['http:', 'https:'].includes(parsedStart.protocol)) throw new Error('Use a public HTTP(S) URL.');
const root = path.resolve('audit-output', `st-lucie-auto-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}`);
const MAX_ASSET = 20 * 1024 * 1024;
const MAX_ASSETS = 150 * 1024 * 1024;
const MAX_CAPTURES = 200;
const SETTLE_MS = 650;
const FOLLOWUP_MS = 2700;
const sensitive = /password|passwd|secret|credential|authorization|access[-_]?token|refresh[-_]?token|api[-_]?key|csrf|xsrf|cookie|session/i;
const authPath = /\/(?:login|logon|sign[-_]?in|oauth2?|auth|authenticate|token|logout)(?:[/?#]|$)/i;
const events = [], actions = [], network = [], captures = [], downloads = [];
const pages = new Map(), tasks = new Set(), assetByHash = new Map();
let browser, context, terminal, stopping = false, pageCounter = 0, captureCounter = 0, assetCounter = 0, assetBytes = 0, downloadBytes = 0;
let finishReason = 'completed';
const now = () => new Date().toISOString();
const err = e => String(e);
function safeUrl(value) {
  try {
    const u = new URL(value);
    u.username = ''; u.password = '';
    for (const key of [...u.searchParams.keys()]) if (sensitive.test(key) || /^(token|code)$/i.test(key)) u.searchParams.delete(key);
    return u.href;
  } catch { return String(value ?? ''); }
}
function journal(file, data) {
  try { appendFileSync(path.join(root, file), JSON.stringify(data) + '\n', 'utf8'); }
  catch (e) { console.warn('Could not append audit journal:', err(e)); }
}
function event(type, data = {}) {
  const entry = { at: now(), type, ...data };
  events.push(entry); journal('navigation-events.jsonl', entry);
}
function track(promise) {
  tasks.add(promise);
  promise.then(() => tasks.delete(promise), e => { tasks.delete(promise); event('capture-error', { error: err(e) }); });
  return promise;
}
async function drain(ms = 20000) {
  const end = Date.now() + ms;
  while (tasks.size && Date.now() < end) {
    let timer;
    await Promise.race([Promise.allSettled([...tasks]), new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, end - Date.now())); })]);
    clearTimeout(timer);
  }
}
const json = (name, value) => fs.writeFile(path.join(root, name), JSON.stringify(value, null, 2), 'utf8');
function pageId(p) { return pages.get(p)?.id ?? null; }
function authUrl(url) { return authPath.test(url) || /[?&#](?:access_token|refresh_token|password|client_secret|api_key)=/i.test(url); }

// Debounce snapshots per tab; keep every action/navigation event separately.
// One follow-up capture catches slower SPA rendering and sketch requests.
function schedule(p, reason, { follow = false, important = false } = {}) {
  const state = pages.get(p);
  if (!state || stopping || p.isClosed()) return;
  if (important) state.activity = Date.now();
  state.reasons.add(reason);
  state.firstPending ||= Date.now();
  if (state.timer) clearTimeout(state.timer);
  const delay = Math.max(0, Math.min(SETTLE_MS, 1800 - (Date.now() - state.firstPending)));
  state.timer = setTimeout(() => {
    state.timer = null; state.firstPending = 0;
    runPending(p, state);
  }, delay);
  if (follow) {
    clearTimeout(state.followTimer);
    state.followTimer = setTimeout(() => { state.followTimer = null; schedule(p, 'settled-followup'); }, FOLLOWUP_MS);
  }
}
function runPending(p, state) {
  if (p.isClosed() || state.running || !state.reasons.size) return;
  const reasons = [...state.reasons]; state.reasons.clear();
  state.running = track(snapshot(p, state, reasons).finally(() => {
    state.running = null;
    if (state.reasons.size && !state.timer && !stopping) runPending(p, state);
  }));
}
// A Record Card can be an ordinary popup, a PDF viewer, or a file download.
// BrowserContext page events cover new tabs AND separate Chromium windows.
function recordDownload(p, download) {
  const record = { at: now(), tab: pageId(p), url: safeUrl(download.url()), suggestedFilename: download.suggestedFilename() };
  downloads.push(record);
  event('download-started', record);
  track((async () => {
    try {
      const ext = path.extname(record.suggestedFilename).toLowerCase();
      if (authUrl(download.url()) || authUrl(p.url()) || !['.pdf','.png','.jpg','.jpeg','.webp','.svg','.gif'].includes(ext)) {
        record.skipped = 'Only public record-card PDFs and image files are retained';
        await download.cancel(); return;
      }
      const local = await download.path(); // Wait for Chromium to finish writing the public file.
      if (!local) throw new Error(await download.failure() || 'No download file');
      const { size } = await fs.stat(local);
      if (size > MAX_ASSET || downloadBytes + size > MAX_ASSETS) { record.skipped = 'download size limit'; return; }
      const relative = `downloads/${String(downloads.indexOf(record) + 1).padStart(3,'0')}${ext}`;
      downloadBytes += size;
      await download.saveAs(path.join(root, relative));
      record.file = relative; record.bytes = size;
      console.log(`[Download saved | Tab ${record.tab}] ${relative}`);
    } catch (e) { record.error = err(e); }
    finally { event('download-finished', record); }
  })());
}

function attach(p) {
  if (pages.has(p)) return;
  const state = { id: ++pageCounter, reasons: new Set(), timer: null, followTimer: null, running: null, firstPending: 0, activity: Date.now(), lastHash: null };
  pages.set(p, state);
  event('tab-opened', { tab: state.id, url: safeUrl(p.url()) });
  console.log(`[Tab ${state.id} opened] ${safeUrl(p.url())}`);
  p.opener().then(opener => { if (opener) event('popup-opener', { tab: state.id, openerTab: pageId(opener) }); }).catch(() => {});
  p.on('popup', child => { attach(child); event('popup', { tab: state.id, childTab: pageId(child) }); console.log(`[Popup | Tab ${state.id} -> Tab ${pageId(child)}] Chromium is recording the new window.`); });
  p.on('download', download => recordDownload(p, download));
  p.on('framenavigated', frame => {
    // The init script normally runs first; this fallback also handles initial blank popup documents.
    track(frame.evaluate(installPageRecorder).catch(() => {}));
    event('navigation', { tab: state.id, main: frame === p.mainFrame(), url: safeUrl(frame.url()), frameName: frame.name() });
    schedule(p, frame === p.mainFrame() ? 'navigation' : 'frame-navigation', { follow: true, important: true });
  });
  p.on('domcontentloaded', () => {
    track(p.mainFrame().evaluate(installPageRecorder).catch(() => {}));
    schedule(p, 'dom-ready', { follow: true, important: true });
  });
  p.on('load', () => schedule(p, 'load', { follow: true, important: true }));
  p.on('pageerror', e => event('page-error', { tab: state.id, error: err(e) }));
  p.on('crash', () => event('page-crash', { tab: state.id }));
  p.on('close', () => {
    clearTimeout(state.timer); clearTimeout(state.followTimer);
    event('tab-closed', { tab: state.id, url: safeUrl(p.url()), pendingReasons: [...state.reasons] });
    if (!stopping) console.log(`[Tab ${state.id} closed] Previously saved captures are retained.`);
  });
  track(p.mainFrame().evaluate(installPageRecorder).catch(() => {}));
  schedule(p, 'tab-opened', { follow: true, important: true });
}

async function installRecorder() {
  await context.exposeBinding('__paslcAuditAction', ({ page, frame }, data) => {
    if (stopping || authUrl(data.url || frame.url())) return;
    const { url, ...details } = data;
    const state = pages.get(page);
    if (!state) return;
    if (details.type === 'dom-update' || details.type === 'spa-navigation') {
      if (details.type === 'spa-navigation') event('spa-navigation', { tab: state.id, url: safeUrl(url) });
      schedule(page, details.type, { important: details.type === 'spa-navigation', follow: details.type === 'spa-navigation' });
      return;
    }
    const record = { id: actions.length + 1, at: now(), tab: state.id, frameUrl: safeUrl(url || frame.url()), ...details };
    actions.push(record); journal('interactions.jsonl', record);
    console.log(`[Action ${record.id} | Tab ${state.id}] ${record.type}: ${record.selector || ''} ${String(record.text || '').slice(0, 90)}`);
    if (record.type === 'click' && /^record\s+card$/i.test(String(record.text || '').trim())) console.log('  Record Card clicked. Leave the resulting window open until its [Saved ...] message appears.');
    schedule(page, `action-${record.id}-${record.type}`, { follow: true, important: true });
  });
  await context.addInitScript(installPageRecorder);
}

function installPageRecorder() {
    if (window.__paslcRecorderDocument === document) return;
    window.__paslcRecorderDocument = document;
    const privateField = el => el?.matches?.('input[type=password],input[type=hidden]') || /password|passwd|secret|token|credential|csrf|xsrf/i.test(`${el?.id || ''} ${el?.getAttribute?.('name') || ''}`);
    const selector = el => {
      const parts = [];
      for (let n = el; n instanceof Element; n = n.parentElement) {
        if (n.id) {
          const id = '#' + CSS.escape(n.id);
          if (document.querySelectorAll(id).length === 1) { parts.unshift(id); break; }
        }
        const tag = CSS.escape(n.localName);
        const siblings = n.parentElement ? [...n.parentElement.children].filter(e => e.localName === n.localName) : [n];
        parts.unshift(tag + (siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(n) + 1})` : ''));
      }
      return parts.join(' > ');
    };
    const describe = el => {
      if (!(el instanceof Element) || privateField(el)) return null;
      const candidates = [selector(el)];
      for (const name of ['name','data-testid','data-test','data-cy','aria-label','title','placeholder','role','href']) {
        const val = el.getAttribute(name);
        if (val && val.length <= 250 && !/token|secret|password|credential/i.test(val)) candidates.push(`${CSS.escape(el.localName)}[${name}="${CSS.escape(val)}"]`);
      }
      const text = (el.innerText || el.textContent || '').trim().slice(0, 500);
      const role = el.getAttribute('role') || (el.matches('button,input[type=button],input[type=submit]') ? 'button' : el.matches('a[href]') ? 'link' : null);
      const accessibleName = (el.getAttribute('aria-label') || text || el.getAttribute('title') || '').trim().slice(0, 250);
      const roleHint = role && accessibleName ? { role, name: accessibleName, exact: true } : undefined;
      return { roleHint, selector: candidates[0], candidates: [...new Set(candidates)].map(css => ({ css, matches: (() => { try { return document.querySelectorAll(css).length; } catch { return null; } })() })), tag: el.tagName, text, attributes: Object.fromEntries([...el.attributes].filter(a => !/token|secret|password|credential|csrf|xsrf/i.test(a.name)).map(a => [a.name, a.value.slice(0, 1000)])), outerHTML: el.outerHTML.slice(0, 12000) };
    };
    let activity = Date.now();
    const send = data => { try { window.__paslcAuditAction({ url: location.href, ...data }).catch(() => {}); } catch {} };
    const record = e => {
      if (e.type === 'keydown' && e.key !== 'Enter') return;
      const raw = e.composedPath().find(n => n instanceof Element);
      if (!raw || privateField(raw)) return;
      const el = raw.closest('a,button,input,textarea,select,label,[role=button],[role=link],[role=tab],[role=option],[role=row],[onclick],[ng-click],[data-ng-click],tr,li,form') || raw;
      const target = describe(el); if (!target) return;
      const row = raw.closest('tr,[role=row]');
      activity = Date.now();
      send({ type: e.type, key: e.type === 'keydown' ? e.key : undefined, ...target,
        rawTarget: describe(raw), parent: describe(el.parentElement), row: describe(row),
        value: ['change','keydown','submit'].includes(e.type) && 'value' in el ? String(el.value).slice(0, 1000) : undefined,
        selectedText: el.matches('select') ? el.selectedOptions[0]?.text : undefined });
    };
    for (const type of ['click','change','submit','keydown']) document.addEventListener(type, record, true);
    // Observe SPA route changes even when they do not cause a full navigation.
    for (const method of ['pushState','replaceState']) {
      const original = history[method];
      history[method] = function(...args) { const before = location.href; const result = original.apply(this, args); if (before !== location.href) { activity = Date.now(); send({ type: 'spa-navigation' }); } return result; };
    }
    for (const type of ['popstate','hashchange']) window.addEventListener(type, () => { activity = Date.now(); send({ type: 'spa-navigation' }); });
    // Capture asynchronously updated grids and detail panels, not continuous map animations.
    let lastUpdate = 0;
    const observer = new MutationObserver(records => {
      const t = Date.now();
      if (t - activity > 12000 || t - lastUpdate < 1000) return;
      if (!records.some(r => r.type === 'characterData' || r.addedNodes.length || r.removedNodes.length)) return;
      lastUpdate = t; send({ type: 'dom-update' });
    });
    observer.observe(document, { subtree: true, childList: true, characterData: true });
}

function installNetwork() {
  // Separate request journal also records popup navigations that begin before a Page is attached.
  context.on('request', req => {
    if (stopping || !['document','xhr','fetch'].includes(req.resourceType())) return;
    let tab = null, frameUrl;
    try { tab = pageId(req.frame().page()); frameUrl = safeUrl(req.frame().url()); } catch {}
    const record = { at: now(), tab, frameUrl, url: safeUrl(req.url()), method: req.method(), resourceType: req.resourceType(), navigation: req.isNavigationRequest(), redirectedFrom: req.redirectedFrom() ? safeUrl(req.redirectedFrom().url()) : null };
    if (!authUrl(req.url()) && !(frameUrl && authUrl(frameUrl))) {
      const post = req.postData();
      if (post && post.length <= 30000 && !sensitive.test(post)) record.postData = post;
    }
    journal('network-requests.jsonl', record);
  });
  context.on('requestfailed', req => event('request-failed', { url: safeUrl(req.url()), method: req.method(), resourceType: req.resourceType(), error: req.failure()?.errorText }));
  context.on('response', response => {
    if (stopping) return;
    const req = response.request(), resourceType = req.resourceType(), contentType = response.headers()['content-type'] || '';
    const rawUrl = response.url();
    if (!['document','xhr','fetch','image'].includes(resourceType) && !/image\/|application\/pdf|sketch|drawing/i.test(contentType + rawUrl)) return;
    let p, frameUrl;
    try { const frame = req.frame(); p = frame.page(); frameUrl = safeUrl(frame.url()); } catch {}
    const record = { id: network.length + 1, at: now(), tab: p ? pageId(p) : null, frameUrl, url: safeUrl(rawUrl), method: req.method(), resourceType, status: response.status(), contentType, redirectedFrom: req.redirectedFrom() ? safeUrl(req.redirectedFrom().url()) : null };
    network.push(record);
    if (p && ['xhr','fetch','document'].includes(resourceType) && Date.now() - (pages.get(p)?.activity || 0) < 15000) schedule(p, `response-${record.id}`);
    if (authUrl(rawUrl) || (frameUrl && authUrl(frameUrl))) { record.skipped = 'authentication-related URL'; return; }
    if (['xhr','fetch','document'].includes(resourceType)) {
      const post = req.postData();
      if (post && post.length <= 30000 && !sensitive.test(post)) record.postData = post;
    }
    // Keep metadata for map tiles/telemetry but do not spend the body budget on them.
    if (/\/(?:tile|tiles|vectortile|vector-tile)\//i.test(new URL(rawUrl).pathname) || /(?:google-analytics\.com|doubleclick\.net|googletagmanager\.com)/i.test(rawUrl)) { record.skipped = 'map tile or telemetry body'; return; }
    if (!response.ok() || Number(response.headers()['content-length'] || 0) > MAX_ASSET || assetBytes >= MAX_ASSETS) { record.skipped = 'HTTP status or size limit'; return; }
    track((async () => {
      try {
        const bytes = await response.body();
        if (bytes.length > MAX_ASSET || assetBytes + bytes.length > MAX_ASSETS) { record.skipped = 'size limit'; return; }
        if (/json|text\//i.test(contentType) && /"(?:access_token|refresh_token|password|client_secret)"\s*:/i.test(bytes.toString('utf8'))) { record.skipped = 'authentication data'; return; }
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (assetByHash.has(hash)) { record.file = assetByHash.get(hash); record.bytes = bytes.length; return; }
        const ext = /image\/png/i.test(contentType) ? 'png' : /image\/jpe?g/i.test(contentType) ? 'jpg' : /image\/svg/i.test(contentType) ? 'svg' : /image\/webp/i.test(contentType) ? 'webp' : /image\/gif/i.test(contentType) ? 'gif' : /json/i.test(contentType) ? 'json' : /html/i.test(contentType) ? 'html' : /pdf/i.test(contentType) ? 'pdf' : /xml/i.test(contentType) ? 'xml' : /text\//i.test(contentType) ? 'txt' : 'bin';
        const file = `network-assets/${String(++assetCounter).padStart(5,'0')}.${ext}`;
        assetBytes += bytes.length;
        await fs.writeFile(path.join(root, file), bytes);
        assetByHash.set(hash, file); record.file = file; record.bytes = bytes.length;
      } catch (e) { record.captureError = err(e); }
    })());
  });
}

async function snapshot(p, state, reasons, force = false) {
  if (p.isClosed() || authUrl(p.url())) return;
  if (captureCounter >= MAX_CAPTURES) { event('snapshot-limit', { tab: state.id, reasons }); return; }
  const at = now(), url = safeUrl(p.url());
  const frameData = [];
  // Read the rendered DOM, text, controls and asset sources together, before taking screenshots.
  for (const [i, frame] of p.frames().entries()) {
    if (authUrl(frame.url())) continue;
    const item = { index: i, main: frame === p.mainFrame(), url: safeUrl(frame.url()), name: frame.name() };
    try {
      item.data = await frame.evaluate(() => {
        const describe = e => ({ tag: e.tagName, id: e.id, name: e.getAttribute('name'), className: e.getAttribute('class'), role: e.getAttribute('role'), type: e.getAttribute('type'), text: (e.innerText || e.textContent || '').trim().slice(0, 500), ariaLabel: e.getAttribute('aria-label'), title: e.getAttribute('title'), placeholder: e.getAttribute('placeholder'), href: e.getAttribute('href'), visible: e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' });
        const source = s => s?.startsWith('data:') ? { inline: true, length: s.length, prefix: s.slice(0, 80) } : s;
        return { html: document.documentElement?.outerHTML || '', text: document.body?.innerText || '', title: document.title,
          controls: [...document.querySelectorAll('input:not([type=password]):not([type=hidden]),select,textarea,button,a,[role=button],[role=tab],[role=option],[onclick]')].slice(0, 3000).map(describe),
          grids: [...document.querySelectorAll('table,[role=grid]')].slice(0, 100).map(e => ({ ...describe(e), rows: [...e.querySelectorAll('tr,[role=row]')].slice(0, 1000).map(r => ({ text: r.innerText, cells: [...r.querySelectorAll('td,th,[role=cell],[role=gridcell]')].map(c => c.innerText) })) })),
          images: [...document.images].map(e => ({ ...describe(e), src: source(e.getAttribute('src')), currentSrc: source(e.currentSrc), dataSrc: source(e.getAttribute('data-src')), alt: e.alt, width: e.naturalWidth, height: e.naturalHeight })),
          svgs: [...document.querySelectorAll('svg')].slice(0, 200).map(e => ({ ...describe(e), viewBox: e.getAttribute('viewBox') })),
          canvases: [...document.querySelectorAll('canvas')].slice(0, 15).map(e => ({ ...describe(e), width: e.width, height: e.height })),
          embedded: [...document.querySelectorAll('iframe,object,embed')].map(e => ({ ...describe(e), src: source(e.getAttribute('src') || e.getAttribute('data')) })),
          scripts: [...document.scripts].map(e => ({ id: e.id, src: e.getAttribute('src'), type: e.type })) };
      });
    } catch (e) { item.error = err(e); }
    frameData.push(item);
  }
  if (!frameData.some(f => f.data)) { event('snapshot-unavailable', { tab: state.id, url, reasons }); return; }
  const fingerprint = createHash('sha256').update(JSON.stringify(frameData.map(f => [f.url, f.data?.html, f.data?.text]))).digest('hex');
  if (!force && state.lastHash === fingerprint) { event('snapshot-unchanged', { tab: state.id, url, reasons }); return; }
  const number = ++captureCounter;
  const directory = `captures/${String(number).padStart(3,'0')}-tab-${String(state.id).padStart(2,'0')}`;
  const dest = path.join(root, directory);
  await fs.mkdir(dest, { recursive: true });
  const entry = { number, at, tab: state.id, url, reasons, actionThrough: actions.length, directory, frames: [] };
  captures.push(entry);
  for (const f of frameData) {
    const { data, ...info } = f;
    const prefix = `frame-${String(f.index).padStart(2,'0')}`;
    entry.frames.push({ ...info, prefix });
    if (!data) continue;
    const { html, text, ...inventory } = data;
    await fs.writeFile(path.join(dest, `${prefix}.html`), html, 'utf8');
    await fs.writeFile(path.join(dest, `${prefix}.txt`), text, 'utf8');
    await fs.writeFile(path.join(dest, `${prefix}-inventory.json`), JSON.stringify(inventory, null, 2));
  }
  // Full-page screenshot, and canvas exports when available. A fast navigation can interrupt these.
  try {
    if (safeUrl(p.url()) === url) await p.screenshot({ path: path.join(dest, 'page.png'), fullPage: true, timeout: 6000 });
    else entry.screenshotError = 'Page navigated before screenshot; DOM captured earlier.';
  } catch (e) { entry.screenshotError = err(e); }
  if (!p.isClosed() && safeUrl(p.url()) === url) {
    for (const f of frameData.filter(f => f.data?.canvases.length)) {
      const frame = p.frames()[f.index];
      if (!frame || safeUrl(frame.url()) !== f.url) continue;
      for (let i = 0; i < f.data.canvases.length; i++) {
        try {
          const png = await frame.locator('canvas').nth(i).evaluate(c => c.width * c.height <= 8000000 ? c.toDataURL('image/png') : null, undefined, { timeout: 1500 });
          if (png?.startsWith('data:image/png;base64,')) await fs.writeFile(path.join(dest, `frame-${f.index}-canvas-${i}.png`), Buffer.from(png.split(',')[1], 'base64'));
        } catch (e) { event('canvas-unavailable', { tab: state.id, capture: number, frame: f.index, error: err(e) }); }
      }
    }
  }
  state.lastHash = fingerprint;
  await fs.writeFile(path.join(dest, 'capture.json'), JSON.stringify(entry, null, 2));
  journal('captures.jsonl', entry);
  console.log(`[Saved ${String(number).padStart(3,'0')} | Tab ${state.id}] ${frameData.find(f => f.main)?.data?.title || url} (${reasons.join(', ')})`);
}

async function saveIndex() {
  await Promise.all([json('interactions.json', actions), json('navigation-events.json', events), json('network-responses.json', network), json('downloads.json', downloads), json('snapshots.json', captures), json('audit-summary.json', { county: 'St. Lucie', startUrl: safeUrl(START_URL), finishedAt: now(), finishReason, tabsSeen: pageCounter, captures: captureCounter, interactions: actions.length, networkResponses: network.length, networkAssetBytes: assetBytes, downloads: downloads.length, downloadBytes, captureLimit: MAX_CAPTURES, pendingTasks: tasks.size })]);
}

await fs.mkdir(path.join(root, 'network-assets'), { recursive: true });
await fs.mkdir(path.join(root, 'downloads'), { recursive: true });
try {
  browser = await chromium.launch({ headless: false });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  context.on('page', attach);
  installNetwork();
  await installRecorder();
  const page = await context.newPage();
  console.log(`\nST. LUCIE AUTOMATIC AUDIT\nOutput: ${root}\n1. Use an ordinary PUBLIC property; do not sign in, enter credentials, or inspect restricted records.\n2. Perform the search normally in Chromium. No terminal input is needed between steps.\n3. Let each grid, detail tab or popup finish loading; wait for a [Saved ...] message when practical before navigating away.\n4. Click Record Card normally; keep the original results and new Chromium window/tab open until captured. Visit all relevant record-card tabs (year built, legal description, sketch, etc.). If testing pagination, click Next and Previous normally.\n5. Leave the final property page open and type done in the terminal once you have finished.\nOptional: type capture for an extra snapshot of every open tab. Ctrl+C also finalizes the audit.\n`);
  await page.goto(START_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => { event('initial-navigation-error', { error: err(e) }); console.warn('Initial page did not fully load. Navigate to the public search in Chromium.'); });
  terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise(resolve => {
    let done = false;
    const finish = reason => { if (done) return; done = true; finishReason = reason; resolve(); };
    terminal.on('line', line => {
      const cmd = line.trim().toLowerCase();
      if (cmd === 'done') finish('completed');
      else if (cmd === 'capture') { for (const p of context.pages()) schedule(p, 'manual-extra', { important: true, follow: true }); }
      else if (cmd) console.log('Automatic recording is active. Type capture for an extra capture or done to finish.');
    });
    terminal.on('SIGINT', () => finish('interrupted'));
    terminal.on('close', () => finish('terminal closed'));
    browser.on('disconnected', () => finish('browser disconnected'));
    if (!browser.isConnected()) finish('browser disconnected');
  });
} catch (e) {
  finishReason = 'error'; event('fatal-error', { error: err(e) }); console.error('Audit failed:', e); process.exitCode = 1;
} finally {
  stopping = true;
  terminal?.close();
  for (const state of pages.values()) { clearTimeout(state.timer); clearTimeout(state.followTimer); }
  // Let outstanding captures complete before the final snapshot. Avoid closing Chromium mid-write.
  await drain(20000);
  for (const [p, state] of pages) {
    if (p.isClosed() || state.running) continue;
    try { await snapshot(p, state, ['final', ...state.reasons], true); } catch (e) { event('final-snapshot-error', { tab: state.id, error: err(e) }); }
  }
  await drain(10000);
  if (browser) await browser.close().catch(e => event('browser-close-error', { error: err(e) }));
  await drain(5000);
  await saveIndex();
  console.log(`\nAudit saved to:\n${root}\n${actions.length} actions | ${captures.length} captures | ${network.length} network responses\nZIP the results and current source using the supplied PowerShell command.`);
}
