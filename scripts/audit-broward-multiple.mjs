import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { randomUUID } from 'node:crypto';

const targets = ['8135 Sunrise Lakes Blvd # 208', '2607 NW 104 Avenue # 107'];
const street = process.argv[2] === '2' ? targets[1] : targets[0];
const baseStreet = street.split(/\s*#\s*/)[0];
const root = path.resolve('audit-output', `broward-${Date.now()}-${randomUUID().slice(0,8)}`);
await fs.mkdir(path.join(root, 'network-assets'), {recursive:true});
const browser = await chromium.launch({headless:false});
const context = await browser.newContext({viewport:{width:1440,height:1000}});
const terminal = readline.createInterface({input:process.stdin,output:process.stdout});
const events = [], pending = new Set(), snapshots = [], interactions = [];
let interactionSeq = 0;
let seq = 0, assetSeq = 0, totalBytes = 0;
const maxAsset = 10*1024*1024, maxTotal = 100*1024*1024;
const writeJson = (name,value) => fs.writeFile(path.join(root,name),JSON.stringify(value,null,2));
function attach(p) {
  p.on('framenavigated', f => events.push({event:'navigation',url:f.url(),main:f===p.mainFrame(),at:new Date().toISOString()}));
  p.on('pageerror', e => events.push({event:'pageerror',message:String(e)}));
  p.on('requestfailed', r => events.push({event:'failed',url:r.url(),error:r.failure()?.errorText}));
}
context.on('page',attach);
// Install before navigation, including popups and child frames.
await context.exposeBinding('__paAuditEvent', async ({page, frame}, data) => {
  const id = ++interactionSeq;
  const record = {id, at:new Date().toISOString(), pageUrl:page.url(), frameUrl:frame.url(), ...data};
  const html = record.beforeHtml; delete record.beforeHtml;
  interactions.push(record);
  if (html) {
    record.beforeFile = `interaction-${id}-before.html`;
    await fs.writeFile(path.join(root,record.beforeFile),html);
  }
  console.log(`[action ${id}] ${record.type}: ${record.selector} ${record.text || ''}`);
});
await context.addInitScript(() => {
  function selector(el) {
    if (el.id && document.querySelectorAll('#'+CSS.escape(el.id)).length===1) return '#'+CSS.escape(el.id);
    const parts=[];
    for(let n=el;n && n.nodeType===1;n=n.parentElement){
      if(n.id && document.querySelectorAll('#'+CSS.escape(n.id)).length===1){parts.unshift('#'+CSS.escape(n.id));break;}
      const tag=n.localName; const siblings=n.parentElement ? [...n.parentElement.children].filter(x=>x.localName===tag) : [n];
      parts.unshift(tag+(siblings.length>1?`:nth-of-type(${siblings.indexOf(n)+1})`:''));
    }
    return parts.join(' > ');
  }
  function report(event){
    const raw=event.target; if(!(raw instanceof Element))return;
    const el=raw.closest('a,button,input,select,label,[role=button],[role=link],tr,[ng-click],[data-ng-click],li')||raw;
    if(event.type==='keydown' && event.key!=='Enter')return;
    if(event.type==='click' && el.matches('input,textarea') && !['button','submit','checkbox','radio'].includes(el.type))return;
    const attributes=Object.fromEntries([...el.attributes].map(a=>[a.name,a.value]));
    const sensitive=el.matches('input[type=password],input[type=hidden]');
    const row=el.closest('tr,[role=row]');
    const data={type:event.type,key:event.key,selector:selector(el),rawSelector:selector(raw),tag:el.tagName,attributes,text:(el.innerText||el.textContent||'').trim().slice(0,1000),value:!sensitive && 'value' in el?el.value:undefined,selectedText:el.matches('select')?el.selectedOptions[0]?.text:undefined,outerHTML:el.outerHTML.slice(0,12000),parentHTML:el.parentElement?.outerHTML.slice(0,20000),rowHTML:row?.outerHTML.slice(0,30000),beforeHtml:event.type==='click'||event.type==='keydown'?document.documentElement.outerHTML:undefined};
    window.__paAuditEvent(data).catch(()=>{});
  }
  for(const type of ['click','change','keydown'])document.addEventListener(type,report,true);
});
context.on('response', response => {
  const task = (async()=>{
    const req=response.request(), type=req.resourceType(), url=response.url(), ct=response.headers()['content-type']||'';
    if (!['document','xhr','fetch','image'].includes(type) && !/sketch|folio|parcel|drawing/i.test(url)) return;
    const item={event:'response',url,type,method:req.method(),postData:['xhr','fetch'].includes(type)?req.postData():undefined,status:response.status(),contentType:ct,at:new Date().toISOString()}; events.push(item);
    if (!response.ok() || !['xhr','fetch','image','document'].includes(type)) return;
    if (Number(response.headers()['content-length']||0)>maxAsset || totalBytes>=maxTotal) {item.skipped='size limit';return;}
    try {
      const body=await response.body();
      if(body.length>maxAsset || totalBytes+body.length>maxTotal){item.skipped='size limit';return;}
      totalBytes+=body.length;
      const ext= /image\/png/i.test(ct)?'png':/image\/jpeg/i.test(ct)?'jpg':/image\/gif/i.test(ct)?'gif':/image\/svg/i.test(ct)?'svg':/image\/webp/i.test(ct)?'webp':/json/i.test(ct)?'json':/html/i.test(ct)?'html':/pdf/i.test(ct)?'pdf':'bin';
      item.file=`network-assets/${++assetSeq}.${ext}`; item.bytes=body.length;
      await fs.writeFile(path.join(root,item.file),body);
    } catch(e){item.captureError=String(e);}
  })(); pending.add(task); task.finally(()=>pending.delete(task));
});
const page=await context.newPage();
async function snapshot(p,label){
  const dir=path.join(root,`${String(++seq).padStart(2,'0')}-${label}`); await fs.mkdir(dir,{recursive:true});
  const record={label,url:p.url(),directory:path.basename(dir),frames:[]}; snapshots.push(record);
  for (const [i,f] of p.frames().entries()){
    try {
      const prefix=`frame-${i}`;
      await fs.writeFile(path.join(dir,`${prefix}.html`),await f.content());
      await fs.writeFile(path.join(dir,`${prefix}.txt`),await f.locator('body').innerText({timeout:5000}));
      const inventory=await f.evaluate(()=>{
        const src=v=>v?.startsWith('data:')?{dataLength:v.length,prefix:v.slice(0,80)}:v;
        const context=e=>e.parentElement?.innerText?.slice(0,500)||'';
        return {
          images:[...document.images].map(e=>({src:src(e.currentSrc||e.src),rawSrc:src(e.getAttribute('src')),alt:e.alt,id:e.id,width:e.naturalWidth,height:e.naturalHeight,nearby:context(e)})),
          links:[...document.querySelectorAll('a[href]')].map(e=>({text:e.innerText,href:e.href})),
          tables:[...document.querySelectorAll('table,[role=grid],.property-results-grid')].map(e=>e.outerHTML),
          inputs:[...document.querySelectorAll('input,select,button')].map(e=>({id:e.id,name:e.name,type:e.type,text:e.innerText,placeholder:e.placeholder})),
          svg:[...document.querySelectorAll('svg')].map(e=>e.outerHTML),
          canvas:[...document.querySelectorAll('canvas')].map(e=>({id:e.id,width:e.width,height:e.height,nearby:context(e)})),
          backgrounds:[...document.querySelectorAll('body *')].flatMap(e=>{const b=getComputedStyle(e).backgroundImage;return b==='none'?[]:[{id:e.id,tag:e.tagName,background:src(b)}];})
        };
      });
      await fs.writeFile(path.join(dir,`${prefix}-inventory.json`),JSON.stringify(inventory,null,2));
      for(const [j,c] of (await f.locator('canvas').all()).entries()){
        try{const data=await c.evaluate(e=>e.toDataURL('image/png'));await fs.writeFile(path.join(dir,`${prefix}-canvas-${j}.png`),Buffer.from(data.split(',')[1],'base64'));}catch(e){events.push({event:'canvas-error',message:String(e)});}
      }
      for(const [j,img] of (await f.locator('img').all()).entries()){
        try{const data=await img.evaluate(e=>e.currentSrc||e.src);if(data.startsWith('data:image/')&&data.includes(';base64,')){const ext=data.match(/^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,/i)?.[1];if(ext)await fs.writeFile(path.join(dir,`${prefix}-inline-${j}.${ext.replace('jpeg','jpg').replace('svg+xml','svg')}`),Buffer.from(data.split(',')[1],'base64'));}}catch{}
      }
      record.frames.push({url:f.url(),prefix});
    } catch(e){events.push({event:'snapshot-frame-error',url:f.url(),message:String(e)});}
  }
  try{await p.screenshot({path:path.join(dir,'page.png'),fullPage:true,timeout:15000});}catch(e){events.push({event:'screenshot-error',message:String(e)});}
  console.log('Captured',record.directory,record.url);
}
async function captureAll(label){for(const [i,p] of context.pages().entries())if(!p.isClosed())await snapshot(p,`${label}-tab-${i+1}`);}
async function pause(message){return terminal.question(`\n${message}\nEnter = capture, label = capture with label, done = final capture and exit: `);}
try{
  await page.goto('https://web.bcpa.net/BcpaClient/#/Record-Search',{waitUntil:'domcontentloaded',timeout:60000});
  await page.waitForSelector('#txtField',{timeout:20000});
  await captureAll('search-page');
  console.log('Target unit:',street,'\nBase street:',baseStreet);
  console.log('First search uses the FULL address. If no match or direct parcel, return to search and try the base street to expose the grid.');
  await page.fill('#txtField',street);
  await captureAll('search-filled-full-address');
  await page.click('#searchButton');
  await page.waitForTimeout(5000);
  await captureAll('initial-search-response');
  console.log('Capture each settled grid BEFORE changing page size, after changing 50 to 10, after Next, and after Previous. Then select the exact unit and capture its details. Open sketch and capture it too. Do not choose a different unit merely to test pagination.');
  let step=0;
  while(true){
    const result=await pause('Perform ONE action in Chromium, let the page settle, then capture it. You may also capture without changing anything.');
    const label=result.trim().toLowerCase();
    if(label==='done'){await captureAll('final');break;}
    await captureAll(`manual-${++step}-${label.replace(/[^a-z0-9_-]+/g,'-').slice(0,60)||'capture'}`);
  }
}catch(e){events.push({event:'audit-error',message:String(e)});console.error(e);await captureAll('error-state').catch(console.error);process.exitCode=1;}
finally{
  // Bound waiting for long-lived network requests; close browser to release unfinished requests.
  let timer; await Promise.race([Promise.allSettled([...pending]),new Promise(r=>timer=setTimeout(r,10000))]);clearTimeout(timer);
  try{await browser.close();}catch(e){events.push({event:'close-error',message:String(e)});}
  await Promise.allSettled([...pending]);
  await writeJson('interactions.json',interactions);
  await writeJson('network-and-navigation.json',events);await writeJson('audit-summary.json',{street,baseStreet,snapshots,totalBytes,interactionCount:interactions.length,notes:'Page size change is diagnostic only; do not hardcode 10 in production.'});
  terminal.close();console.log('\nAudit output:',root);
}
