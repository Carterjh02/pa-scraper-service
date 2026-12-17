import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { randomUUID } from 'node:crypto';

const street = process.argv.slice(2).join(' ') || '2128 NW 138TH TER';
const root = path.resolve('audit-output', `broward-${Date.now()}-${randomUUID().slice(0,8)}`);
await fs.mkdir(path.join(root, 'network-assets'), {recursive:true});
const browser = await chromium.launch({headless:false});
const context = await browser.newContext({viewport:{width:1440,height:1000}});
const terminal = readline.createInterface({input:process.stdin,output:process.stdout});
const events = [], pending = new Set(), snapshots = [];
let seq = 0, assetSeq = 0, totalBytes = 0;
const maxAsset = 10*1024*1024, maxTotal = 100*1024*1024;
const writeJson = (name,value) => fs.writeFile(path.join(root,name),JSON.stringify(value,null,2));
function attach(p) {
  p.on('framenavigated', f => events.push({event:'navigation',url:f.url(),main:f===p.mainFrame(),at:new Date().toISOString()}));
  p.on('pageerror', e => events.push({event:'pageerror',message:String(e)}));
  p.on('requestfailed', r => events.push({event:'failed',url:r.url(),error:r.failure()?.errorText}));
}
context.on('page',attach);
context.on('response', response => {
  const task = (async()=>{
    const req=response.request(), type=req.resourceType(), url=response.url(), ct=response.headers()['content-type']||'';
    if (!['document','xhr','fetch','image'].includes(type) && !/sketch|folio|parcel|drawing/i.test(url)) return;
    const item={event:'response',url,type,status:response.status(),contentType:ct,at:new Date().toISOString()}; events.push(item);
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
async function pause(message){return terminal.question(`\n${message}\nPress Enter to capture, or type done to finish: `);}
try{
  await page.goto('https://web.bcpa.net/BcpaClient/#/Record-Search',{waitUntil:'domcontentloaded',timeout:60000});
  await page.waitForSelector('#txtField',{timeout:20000});
  await captureAll('search-page');
  await page.fill('#txtField',street);
  await captureAll('search-filled');
  await page.click('#searchButton');
  // Match the current scraper's initial wait, then let the operator confirm hydration.
  await page.waitForTimeout(5000);
  await captureAll('initial-search-response');
  let result=await pause('Check the search results. If a grid appears, leave it visible for this capture; do not select a parcel yet.');
  if(result.trim().toLowerCase()!=='done'){
    await captureAll('settled-search-results');
    result=await pause('If there is a results grid, select ONLY the correct property (2128 NW 138TH TER, Pembroke Pines). If details are already visible, leave them open. If no match, type done.');
    if(result.trim().toLowerCase()!=='done'){
      await captureAll('parcel-details');
      // Use actual folio from visible detail element, never choose a result automatically.
      let folio;
      for(const p of context.pages()){
        const el=p.locator('#folioNumberId').first();
        if(await el.count()){const text=await el.innerText({timeout:5000}).catch(()=> '');folio=text.match(/\b\d{12}\b/)?.[0];if(folio)break;}
      }
      if(folio){
        const sketch=await context.newPage();
        const url=`https://web.bcpa.net/RecPatriotSketch.asp?Folio=${encodeURIComponent(folio)}&cpt=`;
        try{await sketch.goto(url,{waitUntil:'domcontentloaded',timeout:30000});await sketch.waitForTimeout(3000);await snapshot(sketch,'legacy-sketch-endpoint');}catch(e){events.push({event:'sketch-navigation-error',url,message:String(e)});}
      } else console.log('No 12-digit folio detected in #folioNumberId; use the actual sketch link manually.');
      result=await pause('Review the details tab and sketch tab. Open the official sketch link, expand building details or scroll to lazy-loaded sketches as necessary.');
      let step=0;
      while(result.trim().toLowerCase()!=='done'){
        await captureAll(`manual-stage-${++step}`);
        result=await pause('Open the next relevant page or section (including any popup or sketch page). Type done when all stages are captured.');
      }
    }
  }
}catch(e){events.push({event:'audit-error',message:String(e)});console.error(e);await captureAll('error-state').catch(console.error);process.exitCode=1;}
finally{
  // Bound waiting for long-lived network requests; close browser to release unfinished requests.
  let timer; await Promise.race([Promise.allSettled([...pending]),new Promise(r=>timer=setTimeout(r,10000))]);clearTimeout(timer);
  await browser.close();await Promise.allSettled([...pending]);
  await writeJson('network-and-navigation.json',events);await writeJson('audit-summary.json',{street,expectedCity:'Pembroke Pines',expectedZip:'33028',snapshots,totalBytes});
  terminal.close();console.log('\nAudit output:',root);
}
