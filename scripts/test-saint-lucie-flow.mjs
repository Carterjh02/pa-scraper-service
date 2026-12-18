// Test actual county dispatch with a simulated browser following the audited UI.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { extractCountyAssets } from '../dist/helpers.js';
const f = JSON.parse(await fs.readFile(new URL('./fixtures/saint-lucie-audit.json', import.meta.url),'utf8'));
const address = '124 NE Twylite Ter', locality = {city:'Port St Lucie',zip:'34983'};
const root = 'https://apps.paslc.gov/property-search/real-estate/basic-site-address';
const cardUrl = 'https://apps.paslc.gov/rerecordcard/77971';
const sketchUrl = 'https://data.paslc.gov/ImageSketches/sketch/77/77971_82376_1.jpg';
const api = 'https://api.paslc.gov';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII=','base64');
function mock({search=f.search, second, card=f.card, building=f.building, searchStatus=200, navStatus=200, sketchFailure=false, startupFailure=false, wrongPopup=false, staleRow=false, lateReset=false, initialStatus=200}={}) {
  const events=[]; const context=new EventEmitter(); let number=1, query, initialFinished=0;
  const response=(url,data,page,status=200,type='application/json')=>{
    const req={url:()=>url,method:()=> 'GET',resourceType:()=> 'xhr',response:async()=>res};
    const res={url:()=>url,ok:()=>status>=200&&status<300,status:()=>status,json:async()=>data,headers:()=>({'content-type':type}),request:()=>req,frame:()=>({page:()=>page})};
    return res;
  };
  function wait(emitter,name,predicate=()=>true) {
    return new Promise((resolve,reject)=>{const fn=x=>{if(predicate(x)){clearTimeout(timer);emitter.off(name,fn);resolve(x);}};const timer=setTimeout(()=>{emitter.off(name,fn);reject(Error('Mock event timeout '+name));},1000);emitter.on(name,fn);});
  }
  context.waitForEvent=(name,{predicate}={})=>wait(context,name,predicate);
  function makePage(url,kind) {
    const p=new EventEmitter(); p.url=()=>url; p.context=()=>context;
    p.waitForEvent=(name,{predicate}={})=>wait(p,name,predicate);
    p.waitForResponse=predicate=>wait(p,'response',predicate);
    p.waitForURL=async expected=>assert.equal(url,expected);
    p.waitForFunction=async()=>{if(sketchFailure) throw Error('Image unavailable');};
    p.close=async()=>events.push('close:'+kind);
    p.request={get:async()=>{throw Error('Direct requests must not be used');}};
    function emit(endpoint,data,status=200,type='application/json',delay=0,onFinish=()=>{}) {
      const r=response(endpoint,data,p,status,type), req=r.request();
      p.emit('request',req);
      const finish=()=>{p.emit('response',r);context.emit('response',r);p.emit('requestfinished',req);onFinish();};
      if(delay) setTimeout(finish,delay);else finish();
    }
    function blank(delay, label, status=200) {
      emit(`${api}/searchdata/api/propertylocation/realsimple/?page=1&pageSize=10`,{data:[],total:0},status,'application/json',delay,()=>{
        events.push(label);
        if(label.startsWith("initial:")) initialFinished++;
      });
    }
    function searchPage(){
      const data=number===1?search:second;assert(data);events.push('search:'+number);
      emit(`${api}/searchdata/api/propertylocation/realsimple/${encodeURIComponent(query)}?page=${number}&pageSize=10`,data,searchStatus);
      if(lateReset && number===1) blank(80,"late:reset");
    }
    p.goto=async target=>{
      assert.equal(kind,'search');assert.equal(target,root);events.push('open:search');
      if(startupFailure)emit(`${api}/startup`,{},403);
      // The trace showed two initial blank searches, with one response slower
      // than the typed query. Old code filled before both finished.
      if(navStatus===200 && !startupFailure){blank(15,"initial:fast",initialStatus);blank(200,"initial:slow",initialStatus);}
      return response(root,{},p,navStatus,'text/html');
    };
    p.locator=selector=>{
      const loc={waitFor:async()=>{},filter:()=>loc,locator:sel=>p.locator(sel),first:()=>loc,and:()=>loc,isVisible:async()=>true,
        fill:async value=>{assert.equal(selector,'#situsId');assert.equal(value,'124 NE TWYLITE TER');assert.equal(initialFinished,2,'Wait for BOTH startup requests before typing');query=value;events.push("fill");},
        inputValue:async()=>query,
        press:async key=>{assert.equal(selector, "#situsId");events.push("press:"+key);if(key==="Enter")searchPage();},
        innerText:async()=>selector.includes('index="1"') ? (staleRow ? "0000-000-0000-000-0" : "3420-625-0057-000-2") : "124 NE TWYLITE TER",
        getByRole:(_role,{name})=>({waitFor:async()=>{},click:async()=>{
          if(name==='Go to the next page'){number++;searchPage();}
          else if(name==='Go to the previous page'){number--;searchPage();}
          else {assert.equal(name,'Record Card');events.push('open:card');const c=makePage(wrongPopup ? cardUrl.replace('77971','99999') : cardUrl,'card');p.emit('popup',c);const r=response(`${api}/recordcarddata/api/re/baserecordcard/77971`,card,c);context.emit('response',r);}
        }}),
        click:async()=>{if(selector==='#navbarBuilding a'){events.push('building');emit(`${api}/recordcarddata/api/re/building/77971`,building);}else{assert.equal(selector,'#building-info a');events.push('open:sketch');p.emit('popup',makePage(sketchUrl,'sketch'));}},
        evaluate:async()=>`data:image/png;base64,${png.toString('base64')}`};return loc;
    };return p;
  }
  return {page:makePage(root,'search'),events,context};
}
const run=(m,ctx=locality)=>extractCountyAssets(m.page,'saintLucie',address,ctx);
const good=mock();const r=await run(good);assert.equal(r.parsed.yearBuilt,1987);assert.equal(r.parsed.ownerName,'Michael & Silvia Fencl');assert.ok(r.sketchBuffer.equals(png));assert.deepEqual(good.events,['open:search','initial:fast','initial:slow','fill','press:Enter','search:1','press:Tab','open:card','building','open:sketch','close:sketch','close:card']);assert.equal(good.context.listenerCount('response'),0);for(const event of ['request','requestfinished','requestfailed'])assert.equal(good.page.listenerCount(event),0);
const mismatch=mock();await assert.rejects(()=>run(mismatch,{...locality,zip:'34984'}),e=>e.correction?.status==='address_mismatch');assert(!mismatch.events.includes('building'));assert.equal(mismatch.events.at(-1),'close:card');
const warnings=[];const warn=console.warn;console.warn=(...a)=>warnings.push(a);
try {
  const missing=mock({sketchFailure:true});const partial=await run(missing);assert.equal(partial.parsed.yearBuilt,1987);assert.ok(partial.sketchWarning);assert.equal(partial.sketchBuffer,undefined);assert.deepEqual(missing.events.slice(-2),['close:sketch','close:card']);
  for(const options of [{searchStatus:403},{navStatus:403},{startupFailure:true},{initialStatus:403},{initialStatus:429}]){const denied=mock(options);await assert.rejects(()=>run(denied),/403|access was refused/);assert(!denied.events.includes('open:card'));assert.equal(denied.context.listenerCount('response'),0);}
  // Two in-flight requests must have completely independent activity state
  // and card cleanup, even when one requires a locality correction.
  const a=mock(), b=mock();
  const [firstJob, secondJob]=await Promise.allSettled([run(a), run(b,{...locality,zip:'34984'})]);
  assert.equal(firstJob.status,'fulfilled');assert.equal(firstJob.value.parsed.folio,'3420-625-0057-000-2');
  assert.equal(secondJob.status,'rejected');assert.equal(secondJob.reason.correction?.status,'address_mismatch');
  assert(a.events.includes('building'));assert(!b.events.includes('building'));
  for (const m of [a,b]) {
    assert.equal(m.events.at(-1),'close:card');
    assert.equal(m.context.listenerCount('response'),0);
    for(const event of ['request','requestfinished','requestfailed'])assert.equal(m.page.listenerCount(event),0);
  }
  const reset=mock({lateReset:true});await assert.rejects(()=>run(reset),/results changed after the requested search/);
  assert(reset.events.includes('late:reset'));assert(!reset.events.includes('open:card'));
  const stale=mock({staleRow:true});await assert.rejects(()=>run(stale),/rendered row did not match/);assert(!stale.events.includes('open:card'));
  const wrong=mock({wrongPopup:true});await assert.rejects(()=>run(wrong),/unexpected record card popup URL/);assert.equal(wrong.events.at(-1),'close:card');assert(!wrong.events.includes('building'));
  const unrelated=Array.from({length:10},(_,i)=>({...f.search.data[0],formattedLocation:`${100+i} OTHER ST`}));
  const multi=mock({search:{data:unrelated,total:12},second:{data:f.search.data,total:12}});assert.equal((await run(multi)).parsed.folio,'3420-625-0057-000-2');assert(multi.events.includes('search:2'));
  const reverse=mock({search:{data:[...f.search.data,...unrelated.slice(0,8)],total:12},second:{data:unrelated.slice(8),total:12}});await run(reverse);assert.deepEqual(reverse.events.filter(x=>x.startsWith('search:')),['search:1','search:2','search:1']);
  const conflict=mock({search:{data:[...unrelated.slice(0,9),f.search.data[0]],total:11},second:{data:[{...f.search.data[0],parcelId:'3420-625-0058-000-2',propertyId:77972}],total:11}});await assert.rejects(()=>run(conflict),/multiple distinct/);assert(!conflict.events.includes('open:card'));
} finally {console.warn=warn;}
console.log('St. Lucie browser UI, late startup response, grid reset safety, concurrent isolation, popup, pagination, correction, access-denial and optional sketch checks passed.');
