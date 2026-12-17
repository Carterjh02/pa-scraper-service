import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { randomUUID } from 'node:crypto';
import { formatSearchAddress } from '../dist/address.js';

const cases = {
  '1': { street: '15741 63rd Place N', privacy: true, variants: ['15741 63RD PL N', '15741 63rd Place N'] },
  '2': { street: '5153 Floria Dr D', privacy: false, variants: ['5153 FLORIA DR D', '5153 FLORIA DR # D', '5153 FLORIA DR UNIT D', '5153 FLORIA DR'] },
};
const test = cases[process.argv[2]];
if (!test) { console.error('Usage: node scripts/audit-palm-beach-special.mjs 1|2'); process.exit(1); }
const HOME = 'https://pbcpao.gov/index.htm';
const root = path.resolve('audit-output', `palm-beach-special-${process.argv[2]}-${Date.now()}-${randomUUID().slice(0,8)}`);
await fs.mkdir(root, { recursive: true });
const terminal = readline.createInterface({input: process.stdin, output: process.stdout});
const events = [], actions = [], snapshots = [], pending = new Set();
let browser, context, page, seq = 0;
const save = (file, data) => fs.writeFile(path.join(root, file), JSON.stringify(data, null, 2));
const log = (type, data = {}) => events.push({type, time: new Date().toISOString(), ...data});
const normalized = formatSearchAddress(test.street);
// For the confidential case, capture only public, visible UI and network metadata.
// No response bodies, hidden values, embedded models, or attempts to bypass restrictions.
function safeUrl(value) {
  try { const u = new URL(value); for(const k of [...u.searchParams.keys()]) if(/token|secret|key|session|auth/i.test(k)) u.searchParams.delete(k); return u.href; }
  catch { return String(value); }
}
async function settle(p) {
  await p.waitForLoadState('domcontentloaded', {timeout: 10000}).catch(() => {});
  await p.waitForLoadState('networkidle', {timeout: 8000}).catch(() => {});
}
async function snapshot(p, label) {
  if (p.isClosed()) return;
  const dirName = `${String(++seq).padStart(3,'0')}-${label}`;
  const dir = path.join(root, dirName);
  await fs.mkdir(dir, {recursive: true});
  const rec = {label, directory: dirName, url: safeUrl(p.url()), frames: []};
  snapshots.push(rec);
  for (const [i,f] of p.frames().entries()) {
    try {
      const visible = await f.evaluate(() => {
        const isVisible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none';
        const describe = e => ({tag:e.tagName, id:e.id, name:e.getAttribute('name'), className:e.getAttribute('class'), role:e.getAttribute('role'), type:e.getAttribute('type'), text:(e.innerText||'').trim().slice(0,500), href:e.matches('a')?e.getAttribute('href'):undefined, ariaLabel:e.getAttribute('aria-label'), disabled:e.matches(':disabled,[aria-disabled=true],.disabled')});
        return { title:document.title, text:document.body?.innerText||'',
          selectors:{ searchInput:!!document.querySelector('#realsrchVal'), searchGrid:!!document.querySelector('#searchGrid'), location:!!document.querySelector('#MainContent_lblLocation'), gridRows:document.querySelectorAll('#searchGrid tbody tr').length },
          controls:[...document.querySelectorAll('input:not([type=hidden]),button,select,a,[role=button],[role=link]')].filter(isVisible).map(describe),
          grids:[...document.querySelectorAll('table,[role=grid],.property-results-grid')].filter(isVisible).map(e=>({...describe(e), rows:[...e.querySelectorAll('tr,[role=row]')].filter(isVisible).map(r=>({text:r.innerText, cells:[...r.querySelectorAll('td,th,[role=cell]')].map(c=>c.innerText)}))})),
          images:[...document.images].filter(isVisible).map(e=>({id:e.id,alt:e.alt,width:e.naturalWidth,height:e.naturalHeight})),
          notices:[...document.querySelectorAll('[role=alert],.alert,.validation-summary-errors')].filter(isVisible).map(describe) };
      });
      // Also recognize a confidentiality notice if one appears on the ordinary case.
      const restricted = test.privacy || /\b(?:confidential|exempt from public disclosure|protected property)\b/i.test(visible.text);
      const prefix = `frame-${i}`;
      await fs.writeFile(path.join(dir,`${prefix}.txt`),visible.text,'utf8');
      await fs.writeFile(path.join(dir,`${prefix}-inventory.json`),JSON.stringify(visible,null,2));
      if (!restricted) {
        await fs.writeFile(path.join(dir,`${prefix}.html`),await f.content(),'utf8');
        const assets = await f.evaluate(() => ({images:[...document.images].map(e=>({id:e.id,alt:e.alt,src:e.getAttribute('src'),currentSrc:(e.currentSrc||'').startsWith('data:')?'[inline image]':e.currentSrc,width:e.naturalWidth,height:e.naturalHeight})), svg:[...document.querySelectorAll('svg')].map(e=>({id:e.id,viewBox:e.getAttribute('viewBox')})),canvas:[...document.querySelectorAll('canvas')].map(e=>({id:e.id,width:e.width,height:e.height}))}));
        await fs.writeFile(path.join(dir,`${prefix}-assets.json`),JSON.stringify(assets,null,2));
      }
      rec.frames.push({url:safeUrl(f.url()), prefix, restricted, ...visible.selectors});
    } catch(e) {log('frame-capture-error',{url:safeUrl(f.url()),error:String(e)});}
  }
  try { await p.screenshot({path:path.join(dir,'page.png'),fullPage:true,timeout:15000}); } catch(e){log('screenshot-error',{error:String(e)});}
  console.log('Captured',dirName,rec.url,rec.frames.map(f=>({grid:f.searchGrid,location:f.location,rows:f.gridRows})));
}
async function captureAll(label) {
  for (const [i,p] of context.pages().entries()) if(!p.isClosed()) await snapshot(p,`${label}-tab-${i+1}`);
}
function attach(p) {
  p.on('framenavigated', f=>log('navigation',{url:safeUrl(f.url()),main:f===p.mainFrame()}));
  p.on('pageerror', e=>log('page-error',{error:String(e)}));
  p.on('requestfailed', r=>log('request-failed',{url:safeUrl(r.url()),error:r.failure()?.errorText}));
}
async function search(value,label) {
  if(page.isClosed()) page=await context.newPage();
  await page.goto(HOME,{waitUntil:'domcontentloaded',timeout:60000});
  await settle(page);
  await captureAll(`${label}-home`);
  const input=page.locator('#realsrchVal');
  await input.waitFor({state:'visible',timeout:15000});
  await input.fill(value);
  log('search-submitted',{value,label});
  await captureAll(`${label}-filled`);
  // Mirror production's Enter submission, but do not abort when a site uses
  // a same-document update, popup, or an unexpected results template.
  const nav = page.waitForNavigation({waitUntil:'networkidle',timeout:20000}).then(r=>log('submit-navigation',{status:r?.status(),url:safeUrl(page.url())})).catch(e=>log('submit-navigation-timeout',{error:String(e),url:safeUrl(page.url())}));
  await input.press('Enter');
  await nav;
  await captureAll(`${label}-initial-response`);
  for(const p of context.pages()) if(!p.isClosed()) await settle(p);
  await captureAll(`${label}-settled-response`);
}
try {
  browser=await chromium.launch({headless:false});
  context=await browser.newContext({viewport:{width:1440,height:1000}});
  context.on('page',attach);
  context.on('response', r=>{
    const req=r.request();
    if(['document','xhr','fetch','image'].includes(req.resourceType())) log('response',{url:safeUrl(r.url()),method:req.method(),resourceType:req.resourceType(),status:r.status(),contentType:r.headers()['content-type']});
  });
  await context.exposeBinding('__pbcAuditAction', ({page,frame},data)=>{
    const rec={time:new Date().toISOString(),pageUrl:safeUrl(page.url()),frameUrl:safeUrl(frame.url()),...data};
    actions.push(rec); console.log(`[action ${actions.length}] ${rec.type} ${rec.selector}`);
  });
  await context.addInitScript(() => {
    function selector(el) {
      const parts=[];
      for(let n=el;n&&n.nodeType===1;n=n.parentElement){
        if(n.id&&document.querySelectorAll('#'+CSS.escape(n.id)).length===1){parts.unshift('#'+CSS.escape(n.id));break;}
        const siblings=n.parentElement?[...n.parentElement.children].filter(x=>x.localName===n.localName):[n];
        parts.unshift(n.localName+(siblings.length>1?`:nth-of-type(${siblings.indexOf(n)+1})`:''));
      }
      return parts.join(' > ');
    }
    function report(e){
      if(e.type==='keydown'&&e.key!=='Enter')return;
      const raw=e.target; if(!(raw instanceof Element))return;
      const el=raw.closest('a,button,input,select,label,[role=button],[role=link],tr,[onclick],li')||raw;
      if(el.matches('input[type=password],input[type=hidden]'))return;
      const row=el.closest('tr,[role=row]');
      window.__pbcAuditAction({type:e.type,key:e.key,selector:selector(el),rawSelector:selector(raw),tag:el.tagName,id:el.id,className:el.getAttribute('class'),name:el.getAttribute('name'),role:el.getAttribute('role'),text:(el.innerText||'').trim().slice(0,700),selectedText:el.matches('select')?el.selectedOptions[0]?.text:undefined,rowText:row?.innerText?.slice(0,1500),gridPresent:!!document.querySelector('#searchGrid'),locationPresent:!!document.querySelector('#MainContent_lblLocation')}).catch(()=>{});
    }
    for(const type of ['click','change','keydown'])document.addEventListener(type,report,true);
  });
  page=await context.newPage();
  console.log('Target:',test.street,'\nCurrent production search input:',normalized,'\nSuggested manual variants:',test.variants.join(' | '));
  if(test.privacy) console.log('Confidential test: inspect only the publicly displayed notice and page URL. Do not attempt to reveal restricted information.');
  try { await search(normalized,'production-input'); } catch(e) {log('search-error',{error:String(e)});console.error(e);await captureAll('initial-error').catch(console.error);}
  console.log('\nCapture the results grid before clicking a row, and the destination afterward. If a confidentiality notice appears, capture it and stop that search.');
  console.log('Commands: Enter = capture; label = named capture; search <street> = repeat using exact input; done = final capture and exit.');
  let step=0;
  while(true){
    const answer=(await terminal.question('\nPerform one browser action, then capture, or enter a command: ')).trim();
    if(answer.toLowerCase()==='done'){await captureAll('final');break;}
    if(/^search\s+/i.test(answer)){
      const value=answer.replace(/^search\s+/i,'').trim();
      try {await search(value,`variant-${++step}`);}catch(e){log('search-error',{value,error:String(e)});console.error(e);await captureAll(`variant-${step}-error`).catch(console.error);}
      continue;
    }
    await captureAll(`manual-${++step}-${answer.toLowerCase().replace(/[^a-z0-9_-]+/g,'-').slice(0,60)||'capture'}`);
  }
}catch(e){log('audit-error',{error:String(e)});console.error(e);if(context)await captureAll('error-state').catch(console.error);process.exitCode=1;}
finally{
  terminal.close();
  if(browser)await browser.close().catch(e=>log('browser-close-error',{error:String(e)}));
  await save('interactions.json',actions);
  await save('network-and-navigation.json',events);
  await save('audit-summary.json',{test:process.argv[2],street:test.street,productionInput:normalized,variants:test.variants,privacyMode:test.privacy,snapshots,interactionCount:actions.length,notes:'Network metadata only. Confidential case saves visible UI evidence, no raw HTML or response bodies.'});
  console.log('\nAudit output:',root);
}
