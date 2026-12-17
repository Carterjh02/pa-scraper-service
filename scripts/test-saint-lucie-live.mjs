import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { extractCountyAssets } from '../dist/helpers.js';
const args = process.argv.slice(2);
const custom = args.filter(a => !a.startsWith('--'));
const street = custom[0] ?? '124 NE Twylite Ter';
const city = custom[1] ?? 'Port Saint Lucie';
const zip = custom[2] ?? '34983';
const dir = path.resolve('audit-output', `st-lucie-live-${new Date().toISOString().replace(/[:.]/g,'-')}`);
await fs.mkdir(dir,{recursive:true});
let browser;
try {
  browser = await chromium.launch({headless: !args.includes('--headed')});
  const page = await (await browser.newContext()).newPage();
  const {parsed, sketchBuffer, sketchWarning} = await extractCountyAssets(page,'saintLucie',street,{city,zip});
  console.log(JSON.stringify({parsed,sketchWarning,sketchBytes:sketchBuffer?.length ?? 0},null,2));
  await fs.writeFile(path.join(dir,'result.json'),JSON.stringify({parsed,sketchWarning,sketchBytes:sketchBuffer?.length ?? 0},null,2));
  if (sketchBuffer) await fs.writeFile(path.join(dir,'sketch.png'),sketchBuffer);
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
} finally { if(browser) await browser.close(); }
