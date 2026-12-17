// Run after npm run build. Real public PA searches, no Supabase or PermitPapers writes.
// Options: --headed (visible Chromium), --bonus (include condo), --baseline (include audit property), --baseline-only.
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { extractMartinAssets } from '../dist/counties/martin.js';
import { sameStreet, AddressMismatchError } from '../dist/address.js';

const args = new Set(process.argv.slice(2));
const baseline = { street: '1009 SW SAND OAK DR', city: 'PALM CITY', zip: '34990', baseline: true };
const tests = args.has('--baseline-only') ? [baseline] : [
  { street: '4886 SE Askew Ave', city: 'STUART', zip: '34997' },
  { street: '6980 se Winged foot dr', city: 'STUART', zip: '34997' },
  { street: '3200 SE Aster Ln', city: 'STUART', zip: '34994' },
];
if (!args.has('--baseline-only') && args.has('--baseline')) tests.unshift(baseline);
if (!args.has('--baseline-only') && args.has('--bonus')) tests.push({ street: '2929 SE Ocean Blvd #120-5', city: 'STUART', zip: '34996', bonus: true });
const output = path.resolve('audit-output', `martin-live-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 6)}`);
await mkdir(output, { recursive: true });
let failed = 0;
for (const [index, test] of tests.entries()) {
  const id = String(index + 1).padStart(2, '0');
  const folder = path.join(output, id);
  await mkdir(folder, { recursive: true });
  console.log(`\n[${id}] ${test.street}, ${test.city} FL ${test.zip}`);
  let browser, page;
  try {
    browser = await chromium.launch({ headless: !args.has('--headed') });
    page = await (await browser.newContext()).newPage();
    const result = await extractMartinAssets(page, test.street, { city: test.city, zip: test.zip }, async gis => {
      // Capture the popup before production cleanup closes it.
      await gis.screenshot({ path: path.join(folder, 'county-data.png'), fullPage: true, timeout: 5000 }).catch(() => undefined);
      await writeFile(path.join(folder, 'county-data.txt'), await gis.locator('body').innerText({ timeout: 3000 })).catch(() => undefined);
    });
    const { parsed, sketchBuffer, sketchWarning } = result;
    const report = { requested: test, parsed, sketchWarning, sketchBytes: sketchBuffer?.length ?? 0 };
    console.log(JSON.stringify(report, null, 2));
    await writeFile(path.join(folder, 'result.json'), JSON.stringify(report, null, 2));
    if (sketchBuffer) await writeFile(path.join(folder, 'sketch.png'), sketchBuffer);
    assert(sameStreet(test.street, parsed.street), 'Returned street or unit differs.');
    for (const field of ['ownerName', 'street', 'city', 'zip', 'folio', 'legalDescription']) assert(parsed[field], `Missing ${field}`);
    assert.equal(parsed.city.toUpperCase(), test.city);
    assert.equal(parsed.zip, test.zip);
    // A missing sketch/municipality/year can be legitimate for some parcels,
    // but report it as incomplete, not a fully passed integration test.
    const missing = ['municipality', 'yearBuilt'].filter(f => !parsed[f]);
    if (!sketchBuffer) missing.push('building sketch');
    if (missing.length) throw new Error(`Incomplete result: ${missing.join(', ')}. See saved result.json.`);
    if (test.baseline) {
      assert.equal(parsed.ownerName, 'DOUGLAS & TRISHA KONOPELKO');
      assert.equal(parsed.folio, '06-38-41-007-000-00420-6');
      assert.equal(parsed.legalDescription, "HUNTER'S CREEK, A P.U.D., LOT 42");
      assert.equal(parsed.municipality.toLowerCase(), 'unincorporated martin county');
      assert.equal(parsed.yearBuilt, 1997);
      assert.equal(sketchBuffer.readUInt32BE(16), 800);
      assert.equal(sketchBuffer.readUInt32BE(20), 800);
    }
    console.log('PASS: complete matching property data and sketch.');
  } catch (error) {
    failed++;
    const report = { requested: test, error: error instanceof Error ? error.message : String(error), ...(error instanceof AddressMismatchError ? { correction: error.correction } : {}) };
    console.error('CHECK REQUIRED:', report);
    await writeFile(path.join(folder, 'error.json'), JSON.stringify(report, null, 2));
    if (page && !page.isClosed()) {
      await page.screenshot({ path: path.join(folder, 'last-page.png'), fullPage: true, timeout: 5000 }).catch(() => undefined);
    }
  } finally {
    if (browser) { await browser.close().catch(error => { failed++; console.error('Browser close failed:', error.message); }); }
  }
}
console.log(`\nCompleted ${tests.length} searches; ${failed} failure/incomplete events. Output: ${output}`);
process.exitCode = failed ? 1 : 0;
