// Offline real-Chromium replay using the audited response fixture and grid/card
// markup. Every request is intercepted; no public site is contacted.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { chromium } from "playwright";
import { extractCountyAssets } from "../dist/helpers.js";
const fixture = JSON.parse(await fs.readFile(new URL("./fixtures/saint-lucie-audit.json", import.meta.url),"utf8"));
const root = "https://apps.paslc.gov/property-search/real-estate/basic-site-address";
const api = "https://api.paslc.gov";
const card = "https://apps.paslc.gov/rerecordcard/77971";
const sketch = "https://data.paslc.gov/ImageSketches/sketch/77/77971_82376_1.jpg";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR9sAAAAASUVORK5CYII=", "base64");

const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_REPLAY_EXECUTABLE ? {executablePath:process.env.PLAYWRIGHT_REPLAY_EXECUTABLE} : {})
});
try {
  const context = await browser.newContext();
  let staleClicks=0, cardVisits=0, searchRequests=0, initialStarts=0, initialFinished=0, earlySearch=false;
  const searchHtml = `<!doctype html><html><body>
  <form><label for="situsId">Site Address</label><input id="situsId" type="text"></form>
  <kendo-grid><kendo-grid-list><table><tbody>
  <tr><td data-kendo-grid-column-index="0"><button onclick="window.open('https://apps.paslc.gov/rerecordcard/12345','_blank')">Record Card</button></td><td data-kendo-grid-column-index="1">1101-111-0001-000-1</td><td data-kendo-grid-column-index="3">TBD</td></tr>
  </tbody></table></kendo-grid-list><kendo-pager-info class="k-pager-info">1 - 10 of 293655 items</kendo-pager-info></kendo-grid>
  <script>
  const initialRow=document.querySelector('tbody').innerHTML;
  const pager=document.querySelector('.k-pager-info');
  const input=document.querySelector('#situsId');
  async function load(query) {
    const response=await fetch('${api}/searchdata/api/propertylocation/realsimple/'+encodeURIComponent(query)+'?page=1&pageSize=10');
    const data=await response.json();
    // Each completed request replaces the grid, even if it is an earlier
    // unfiltered request. This is the race demonstrated by the live trace.
    if(!query) {
      document.querySelector('tbody').innerHTML=initialRow;
      pager.textContent='1 - 10 of 293655 items';
      return;
    }
    // Keep an unrelated row in the grid for a short time AFTER the API response.
    setTimeout(()=> {
      const tbody=document.querySelector('tbody');
      tbody.replaceChildren();
      pager.textContent='1 - 2 of 2 items';
      for(const item of data.data){
        const tr=document.createElement('tr');
        for(const [index,text] of [[0,''],[1,item.parcelId],[2,item.ownerName],[3,item.formattedLocation]]){
          const td=document.createElement('td');
          td.setAttribute('data-kendo-grid-column-index',String(index));
          if(index===0){const b=document.createElement('button');b.textContent='Record Card';b.onclick=()=>window.open('https://apps.paslc.gov/rerecordcard/'+item.propertyId,'_blank');td.append(b);}
          else td.textContent='  '+text+'  ';
          tr.append(td);
        }
        tbody.append(tr);
      }
    },250);
  }
  // Two simultaneous startup requests, exactly like the audited site.
  load('');load('');
  input.addEventListener('input',()=>load(input.value));
  document.querySelector('form').addEventListener('submit',e=>{
    e.preventDefault();
    window.enterPressed=true;
  });
  </script></body></html>`;
  const cardHtml=`<!doctype html><html><body><nav><ul><li id="navbarBuilding"><a href="#">Buildings</a></li></ul></nav>
  <div id="building-info"></div><script>
  fetch('${api}/recordcarddata/api/re/baserecordcard/77971');
  document.querySelector('#navbarBuilding a').addEventListener('click',async e=>{
    e.preventDefault();
    await fetch('${api}/recordcarddata/api/re/building/77971');
    document.querySelector('#building-info').innerHTML='<a href="${sketch}" target="_blank"><img alt="Property sketch" src="${sketch}"></a>';
  });
  </script></body></html>`;
  await context.route("**/*",async route=>{
    const url=route.request().url();
    const json = data=>route.fulfill({status:200,contentType:"application/json",headers:{"access-control-allow-origin":"*"},body:JSON.stringify(data)});
    if(url===root) return route.fulfill({contentType:"text/html",body:searchHtml});
    if(url===api+"/searchdata/api/propertylocation/realsimple/?page=1&pageSize=10"){
      const n=++initialStarts;
      await new Promise(resolve=>setTimeout(resolve,n===1?80:900));
      await json({data:[],total:293655});initialFinished++;return;
    }
    if(url===api+"/searchdata/api/propertylocation/realsimple/124%20NE%20TWYLITE%20TER?page=1&pageSize=10"){
      searchRequests++;if(initialFinished!==2)earlySearch=true;
      return json(fixture.search);
    }
    if(url===card){cardVisits++;return route.fulfill({contentType:"text/html",body:cardHtml});}
    if(url.includes("/rerecordcard/12345")){staleClicks++;return route.fulfill({status:404,body:"Wrong parcel"});}
    if(url===api+"/recordcarddata/api/re/baserecordcard/77971")return json(fixture.card);
    if(url===api+"/recordcarddata/api/re/building/77971")return json(fixture.building);
    if(url===sketch)return route.fulfill({contentType:"image/png",body:png});
    return route.abort("blockedbyclient");
  });
  const page=await context.newPage();
  const result=await extractCountyAssets(page,"saintlucie","124 NE Twylite Ter",{city:"Port Saint Lucie",zip:"34983"});
  assert.equal(initialStarts,2,"Both audited startup searches should run");
  assert.equal(initialFinished,2);
  assert.equal(earlySearch,false,"Wait for both startup searches to finish before typing");
  assert.equal(searchRequests,1,"Submit the complete filtered address");
  assert.equal(await page.evaluate(()=>window.enterPressed),true,"Enter should complete the input interaction");
  assert.equal(staleClicks,0,"Never click the stale/unrelated row");
  assert.equal(cardVisits,1);
  assert.equal(result.parsed.folio,"3420-625-0057-000-2");
  assert.equal(result.parsed.ownerName,"Michael & Silvia Fencl");
  assert.equal(result.parsed.yearBuilt,1987);
  assert.ok(result.sketchBuffer?.length,"Sketch popup should return a PNG");
  assert.equal(context.pages().length,1,"Both popup tabs must close");
  console.log("St. Lucie real-Chromium offline replay passed (two out-of-order startup requests, Enter, stable grid, correct parcel, popup, building, sketch, cleanup).");
} finally {await browser.close();}
