// Run after npm run build. No Supabase calls or PermitPapers job writes.
import assert from "node:assert/strict";
import { launchPABrowser, newPAPage } from "../dist/browser.js";
import { extractCountyAssets } from "../dist/helpers.js";
const extractBrowardAssets = (page, street, context) => extractCountyAssets(page, "broward", street, context);
import { AddressMismatchError, sameStreet } from "../dist/address.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
const output = path.resolve("audit-output", `broward-live-${new Date().toISOString().replace(/[:.]/g,"-")}`);
const headed = process.argv.includes("--headed");
const cases = [
  { street: "2128 NW 138th Ter", city: "PEMBROKE PINES", zip: "33028", folio: "514010040240", year: 1999, sketch: true, owner: "RANDOLPH & JEANNINE HESS", legal: "PEMBROKE FALLS-PHASE 4A 163-35 B LOT 24 BLK 4" },
  { street: "2161 NE 42 CT UNIT 117", city: "LIGHTHOUSE POINT", zip: "33064", folio: "484318NU0160", year: 1962, owner: "ROBERTA CORDEIRO", legal: "VENETIAN PARK CO-OP UNIT 117" },
  { street: "8135 Sunrise Lakes Blvd APT 208", city: "SUNRISE", zip: "33322", folio: "494128DD0200", year: 1974 },
  { street: "8135 Sunrise Lakes Blvd #304", city: "SUNRISE", zip: "33322", folio: "494128DD0280", year: 1974, owner: "JOHANNA BEERS" },
  { street: "2607 NW 104 Avenue UNIT 107", city: "SUNRISE", zip: "33322", folio: "494130MA0070", year: 1988 },
  { street: "2161 NE 42 CT #117", city: "LIGHTHOUSE POINT", zip: "33063", correction: "33064" },
  { street: "8135 Sunrise Lakes Blvd", city: "SUNRISE", zip: "33322", reject: /no exact street and unit match|multiple matching parcels/ },
];
let failed = 0;
for (const [index, c] of cases.entries()) {
  let browser, page;
  const folder = path.join(output, String(index + 1));
  await mkdir(folder, {recursive:true});
  console.log(`\nTesting ${c.street}, ${c.city}, ${c.zip}`);
  try {
    browser = await launchPABrowser("broward", headed);
    page = await newPAPage(browser, "broward");
    if (c.correction || c.reject) {
      await assert.rejects(() => extractBrowardAssets(page, c.street, c), error => c.correction
        ? error instanceof AddressMismatchError && error.correction.suggestedAddress.zip === c.correction
        : c.reject.test(error.message));
      console.log("Expected correction or safe rejection received.");
    } else {
      const { parsed, sketchBuffer, sketchWarning } = await extractBrowardAssets(page, c.street, c);
      console.log(JSON.stringify(parsed, null, 2));
      await writeFile(path.join(folder,"result.json"),JSON.stringify({parsed,sketchWarning,sketchBytes:sketchBuffer?.length??0},null,2));
      if (sketchBuffer) await writeFile(path.join(folder,"sketch.png"),sketchBuffer);
      assert(sameStreet(c.street,parsed.street), "Returned street or unit differs.");
      assert.equal(parsed.city?.toUpperCase(),c.city);
      assert.equal(parsed.zip,c.zip);
      assert(parsed.ownerName && parsed.legalDescription,"Missing owner or legal description");
      if(c.owner)assert.equal(parsed.ownerName,c.owner);
      if(c.legal)assert.equal(parsed.legalDescription,c.legal);
      assert.equal(parsed.folio, c.folio);
      assert.equal(parsed.yearBuilt, c.year);
      assert.equal(parsed.municipality, c.city);
      if (c.sketch) assert(sketchBuffer?.length, sketchWarning || "Expected Building 1 sketch");
      if (sketchBuffer) assert.equal(sketchBuffer.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      console.log(sketchBuffer ? `Sketch: ${sketchBuffer.length} PNG bytes` : `Sketch: ${sketchWarning || "unavailable"}`);
    }
    console.log("PASS");
  } catch (error) {
    failed++;
    console.error("FAIL:", error);
    await writeFile(path.join(folder,"error.txt"),String(error.stack??error));
    if(page&&!page.isClosed())await page.screenshot({path:path.join(folder,"last-page.png"),timeout:5000}).catch(()=>{});
  } finally {
    if (browser) await browser.close().catch(error => { failed++; console.error("Browser close failed:", error); });
  }
}
console.log(`\n${cases.length} tests; ${failed} failures. Output: ${output}`);
if (failed) process.exitCode = 1;
