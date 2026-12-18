import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getPABrowserOptions, launchPABrowser, newPAPage } from '../dist/browser.js';
import { extractCountyAssets } from '../dist/helpers.js';
import { sameStreet } from '../dist/address.js';
const args = process.argv.slice(2);
if (args.includes("--headed") && args.includes("--headless")) throw new Error("Choose only --headed or --headless.");
const override = args.includes("--headed") ? true : args.includes("--headless") ? false : undefined;
const options = getPABrowserOptions("saintlucie", override);
const custom = args.filter(a => !a.startsWith('--'));
const street = custom[0] ?? '124 NE Twylite Ter';
const city = custom[1] ?? 'Port Saint Lucie';
const zip = custom[2] ?? '34983';
const dir = path.resolve('audit-output', `st-lucie-live-${new Date().toISOString().replace(/[:.]/g,'-')}`);
await fs.mkdir(dir,{recursive:true});
let browser, browserContext;
const trace = args.includes("--trace");
const events = [];
const report = message => { const line = `[${new Date().toISOString()}] ${message}`; events.push(line); console.log(line); };
try {
  console.log(`St. Lucie production browser flow (${options.headless ? 'headless' : 'headed'} Chromium). Search, Record Card and Buildings use the public UI.`);
  browser = await launchPABrowser('saintlucie', override);
  console.log(`Browser setting: ${override === undefined ? "production default" : "explicit test override"}; virtual display: ${process.platform === "linux" ? (process.env.DISPLAY ? "DISPLAY set" : "DISPLAY not set") : "not required on this OS"}`);
  console.log(`Requested: ${street}, ${city} FL ${zip}`);
  if (!custom.length) console.log("Expected parcel: 3420-625-0057-000-2");
  const page = await newPAPage(browser, 'saintlucie');
  browserContext = page.context();
  if (trace) await browserContext.tracing.start({ screenshots: true, snapshots: true });
  browserContext.on("page", p => {
    report(`New window: ${p.url()}`);
    p.on("framenavigated", frame => { if (frame === p.mainFrame()) report(`Window navigated: ${frame.url()}`); });
    p.on("close", () => report("Window closed"));
  });
  // Local diagnostic only: track the search endpoint lifecycle, so request
  // initiation/completion order is visible instead of just HTTP response order.
  const searchIds = new WeakMap();
  let nextSearchId = 1;
  browserContext.on("request", request => {
    const url = new URL(request.url());
    if (url.hostname !== "api.paslc.gov" ||
        !url.pathname.startsWith("/searchdata/api/propertylocation/realsimple/")) return;
    const id = nextSearchId++;
    searchIds.set(request,id);
    report(`Grid request #${id} started: ${url.href}`);
  });
  browserContext.on("requestfinished", request => {
    const id = searchIds.get(request);
    if (id) report(`Grid request #${id} finished`);
  });
  browserContext.on("requestfailed", request => {
    const id = searchIds.get(request);
    if (id) report(`Grid request #${id} failed: ${request.failure()?.errorText ?? "unknown"}`);
  });
  browserContext.on("response", response => {
    const url = new URL(response.url());
    const relevant = (url.hostname === "api.paslc.gov" && /realsimple|baserecordcard|\/building\//.test(url.pathname)) ||
      (url.hostname === "apps.paslc.gov" && response.request().resourceType() === "document");
    if (relevant) report(`HTTP ${response.status()} ${url.href}`);
  });
  const {parsed, sketchBuffer, sketchWarning} = await extractCountyAssets(page,'saintLucie',street,{city,zip});
  console.log(JSON.stringify({parsed,sketchWarning,sketchBytes:sketchBuffer?.length ?? 0},null,2));
  await fs.writeFile(path.join(dir,'result.json'),JSON.stringify({parsed,sketchWarning,sketchBytes:sketchBuffer?.length ?? 0},null,2));
  if (sketchBuffer) await fs.writeFile(path.join(dir,'sketch.png'),sketchBuffer);
  assert(sameStreet(street,parsed.street),"Returned street or unit differs.");
  assert(parsed.ownerName && parsed.folio && parsed.legalDescription,"Missing required property information");
  if(sketchBuffer)assert.equal(sketchBuffer.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  if (!custom.length) {
    assert.equal(parsed.ownerName,'Michael & Silvia Fencl');
    assert.equal(parsed.street,'124 NE TWYLITE TER');
    assert.equal(parsed.folio,'3420-625-0057-000-2');
    assert.equal(parsed.city,'Port Saint Lucie');
    assert.equal(parsed.zip,'34983');
    assert.equal(parsed.municipality,'Port Saint Lucie');
    assert.equal(parsed.legalDescription,'PORT ST LUCIE-SECTION 26- BLK 458 LOT 12 (MAP 34/21N)');
    assert.equal(parsed.yearBuilt,1987);
    assert.ok(sketchBuffer,'Expected Building 1 sketch');
    assert.equal(sketchBuffer.readUInt32BE(16),800); assert.equal(sketchBuffer.readUInt32BE(20),800);
  }
  console.log('St. Lucie live test completed. Results:',dir);
} catch(error) {
  console.error(error);
  await fs.writeFile(path.join(dir,'error.txt'),String(error.stack ?? error));
  if(error.correction) await fs.writeFile(path.join(dir,'correction.json'),JSON.stringify(error.correction,null,2));
  if(browser) for (const [i,page] of browser.contexts().flatMap(c=>c.pages()).entries()) {
    try { await fs.writeFile(path.join(dir,`page-${i}.html`),await page.content()); await page.screenshot({path:path.join(dir,`page-${i}.png`)}); } catch {}
  }
  process.exitCode=1;
} finally {
  if (browserContext && trace) {
    try { await browserContext.tracing.stop({path:path.join(dir,"trace.zip")}); console.log("Browser trace:", path.join(dir,"trace.zip")); }
    catch (error) { console.warn("Could not save trace:", error.message); }
  }
  if(browser) await browser.close();
  await fs.writeFile(path.join(dir,"events.txt"),events.join("\n"));
  console.log("Audit folder:",dir);
}
