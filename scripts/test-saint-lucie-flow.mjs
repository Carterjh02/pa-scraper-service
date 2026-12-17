import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { extractCountyAssets } from '../dist/helpers.js';
// Exercise the same county dispatch as Railway, not only the standalone adapter.
const extractSaintLucieAssets = (page, address, context) => extractCountyAssets(page, 'saintLucie', address, context);
const f = JSON.parse(await fs.readFile(new URL('./fixtures/saint-lucie-audit.json', import.meta.url), 'utf8'));
const searchUrl = 'https://apps.paslc.gov/property-search/real-estate/basic-site-address';
const searchApi = 'https://api.paslc.gov/searchdata/api/propertylocation/realsimple/124%20NE%20TWYLITE%20TER?page=1&pageSize=10';
const cardUrl = 'https://apps.paslc.gov/rerecordcard/77971';
const sketchUrl = 'https://data.paslc.gov/ImageSketches/sketch/77/77971_82376_1.jpg';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII=','base64');
function mock({search=f.search, second, card=f.card, building=f.building, sketchFailure=false}={}) {
  const events=[];
  const response=(url,data,type='application/json',ok=true)=>({url:()=>url,ok:()=>ok,status:()=>ok?200:404,json:async()=>data,headers:()=>({'content-type':type}),request:()=>({method:()=> 'GET'})});
  let tabs=0;
  const context={newPage:async()=>{
    const id=++tabs;events.push(`open:${id}`);let url='';
    return {context:()=>context,goto:async target=>{url=target;events.push(target);return response(target,{},id===2?'image/jpeg':'text/html',!(id===2&&sketchFailure));},url:()=>url,
      request:{get:async url=>{events.push(url);if(url.endsWith('/baserecordcard/77971')) return response(url,card);if(url.endsWith('/building/77971')) return response(url,building);throw Error('Unexpected request '+url);}},
      waitForFunction:async()=>{},locator:()=>({first:()=>({evaluate:async()=>`data:image/png;base64,${png.toString('base64')}`})}),close:async()=>{events.push(`close:${id}`);}};
  }};
  const page={goto:async url=>{assert.equal(url,searchUrl);events.push(url);},locator:selector=>{assert.equal(selector,'#situsId');return {waitFor:async()=>{},fill:async value=>assert.equal(value,'124 NE TWYLITE TER')};},waitForResponse:async predicate=>{const r=response(searchApi,search);assert.ok(predicate(r));return r;},context:()=>context,request:{get:async url=>{events.push(url);assert.equal(new URL(url).searchParams.get('page'),'2');return response(url,second);}}};
  return {page,events};
}
const address='124 NE Twylite Ter', locality={city:'Port St Lucie',zip:'34983'};
const good=mock();
const r=await extractSaintLucieAssets(good.page,address,locality);
assert.equal(r.parsed.yearBuilt,1987);assert.equal(r.parsed.ownerName,'Michael & Silvia Fencl');assert.ok(r.sketchBuffer.equals(png));assert.ok(good.events.includes(cardUrl));assert.ok(good.events.includes(sketchUrl));assert.deepEqual(good.events.slice(-2),['close:2','close:1']);
const mismatch=mock();
await assert.rejects(()=>extractSaintLucieAssets(mismatch.page,address,{...locality,zip:'34984'}),e=>e.correction?.status==='address_mismatch');
assert.ok(!mismatch.events.some(s=>s.includes('/building/')||s.includes('/sketch/')));assert.equal(mismatch.events.at(-1),'close:1');
const missing=mock({sketchFailure:true});
// A deliberate 404 verifies the optional-sketch fallback; capture the expected warning.
const expectedWarnings=[];
const originalWarn=console.warn;
let partial;
try {
  console.warn=(...args)=>expectedWarnings.push(args);
  partial=await extractSaintLucieAssets(missing.page,address,locality);
} finally { console.warn=originalWarn; }
assert.equal(expectedWarnings.length,1);
assert.match(String(expectedWarnings[0][1]),/sketch endpoint did not return the expected image/);
assert.equal(partial.parsed.yearBuilt,1987);assert.ok(partial.sketchWarning);assert.equal(partial.sketchBuffer,undefined);assert.deepEqual(missing.events.slice(-2),['close:2','close:1']);
const unrelated=Array.from({length:10},(_,i)=>({...f.search.data[0],formattedLocation:`${100+i} OTHER ST`}));
const multi=mock({search:{data:unrelated,total:12},second:{data:f.search.data,total:12}});
assert.equal((await extractSaintLucieAssets(multi.page,address,locality)).parsed.folio,'3420-625-0057-000-2');
const conflict=mock({search:{data:[...unrelated.slice(0,9),f.search.data[0]],total:11},second:{data:[{...f.search.data[0],parcelId:'3420-625-0058-000-2',propertyId:77972}],total:11}});
await assert.rejects(()=>extractSaintLucieAssets(conflict.page,address,locality),/multiple distinct/);assert.ok(!conflict.events.includes(cardUrl));
console.log('St. Lucie county dispatch, mocked browser flow, pagination, correction-before-sketch, expected missing-sketch fallback and popup cleanup checks passed.');
