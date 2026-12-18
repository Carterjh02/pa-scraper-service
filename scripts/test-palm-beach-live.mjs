// Real public searches through the same county dispatcher as production. No storage writes.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launchPABrowser, newPAPage } from '../dist/browser.js';
import { extractCountyAssets } from '../dist/helpers.js';
import { sameStreet, AddressMismatchError } from '../dist/address.js';
const args = process.argv.slice(2);
const dir = path.resolve('audit-output', `palm-beach-live-${new Date().toISOString().replace(/[:.]/g,'-')}`);
const tests = [
  {street:'17104 Tangerine Blvd', city:'LOXAHATCHEE', zip:'33470', folio:'00404235000002230', year:2003, owner:'JOANNE MARKOVICH', municipality:'UNINCORPORATED', sketch:true},
  {street:'17104 Tangerine Blvd', city:'LOXAHATCHEE', zip:'33471', correction:'33470'},
  {street:'5153 Floria Dr UNIT D', city:'BOYNTON BEACH', zip:'33437', folio:'00424523210004804', year:1995, municipality:'UNINCORPORATED', sketch:true, allowUnknownCity:true},
];
let failures=0;
for (const [index,test] of tests.entries()) {
  const output=path.join(dir,String(index+1));await mkdir(output,{recursive:true});let browser,page;
  console.log(`\nTesting ${test.street} (${test.zip})`);
  try {
    browser=await launchPABrowser('palmbeach',args.includes('--headed'));page=await newPAPage(browser,'palmbeach');
    if(test.correction){
      await assert.rejects(()=>extractCountyAssets(page,'palmbeach',test.street,test),e=>e instanceof AddressMismatchError&&e.correction.suggestedAddress.zip===test.correction);
      console.log('PASS: expected address correction');continue;
    }
    const {parsed,sketchBuffer,sketchWarning}=await extractCountyAssets(page,'palmbeach',test.street,test);
    const report={parsed,sketchWarning,sketchBytes:sketchBuffer?.length??0};console.log(JSON.stringify(report,null,2));await writeFile(path.join(output,'result.json'),JSON.stringify(report,null,2));
    if(sketchBuffer)await writeFile(path.join(output,'sketch.png'),sketchBuffer);
    assert(sameStreet(test.street,parsed.street));assert.equal(parsed.folio?.replace(/-/g,''),test.folio);assert.equal(parsed.zip,test.zip);assert.equal(parsed.yearBuilt,test.year);assert.equal(parsed.municipality?.toUpperCase(),test.municipality);
    assert(parsed.ownerName&&parsed.legalDescription);if(test.owner)assert.equal(parsed.ownerName,test.owner);if(test.sketch)assert(sketchBuffer?.length,sketchWarning||'Expected sketch');
    if(sketchBuffer)assert.equal(sketchBuffer.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    if(!parsed.city && test.allowUnknownCity){assert(parsed.addressWarning);console.log('City not independently verified; review address warning.');}
    else assert.equal(parsed.city?.toUpperCase(),test.city);
    console.log('PASS');
  }catch(e){failures++;console.error('FAIL:',e.message);await writeFile(path.join(output,'error.txt'),String(e.stack??e));if(page&&!page.isClosed())await page.screenshot({path:path.join(output,'last-page.png'),timeout:5000}).catch(()=>{});}
  finally{if(browser)await browser.close().catch(e=>{failures++;console.error('Browser cleanup failed:',e.message);});}
}
console.log(`Palm Beach: ${tests.length} cases, ${failures} failures. Output: ${dir}`);process.exitCode=failures?1:0;
