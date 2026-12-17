// Run after npm run build. No Supabase calls or PermitPapers job writes.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { extractBrowardAssets } from "../dist/counties/broward.js";
import { AddressMismatchError } from "../dist/address.js";
const headed = process.argv.includes("--headed");
const cases = [
  { street: "2128 NW 138th Ter", city: "PEMBROKE PINES", zip: "33028", folio: "514010040240", year: 1999, sketch: true },
  { street: "2161 NE 42 CT UNIT 117", city: "LIGHTHOUSE POINT", zip: "33064", folio: "484318NU0160", year: 1962 },
  { street: "8135 Sunrise Lakes Blvd APT 208", city: "SUNRISE", zip: "33322", folio: "494128DD0200", year: 1974 },
  { street: "8135 Sunrise Lakes Blvd #304", city: "SUNRISE", zip: "33322", folio: "494128DD0280", year: 1974 },
  { street: "2607 NW 104 Avenue UNIT 107", city: "SUNRISE", zip: "33322", folio: "494130MA0070", year: 1988 },
  { street: "2161 NE 42 CT #117", city: "LIGHTHOUSE POINT", zip: "33063", correction: "33064" },
  { street: "8135 Sunrise Lakes Blvd", city: "SUNRISE", zip: "33322", reject: /no exact street and unit match|multiple matching parcels/ },
];
let failed = 0;
for (const c of cases) {
  let browser;
  console.log(`\nTesting ${c.street}, ${c.city}, ${c.zip}`);
  try {
    browser = await chromium.launch({ headless: !headed });
    const page = await browser.newPage();
    if (c.correction || c.reject) {
      await assert.rejects(() => extractBrowardAssets(page, c.street, c), error => c.correction
        ? error instanceof AddressMismatchError && error.correction.suggestedAddress.zip === c.correction
        : c.reject.test(error.message));
      console.log("Expected correction or safe rejection received.");
    } else {
      const { parsed, sketchBuffer, sketchWarning } = await extractBrowardAssets(page, c.street, c);
      console.log(JSON.stringify(parsed, null, 2));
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
  } finally {
    if (browser) await browser.close().catch(error => { failed++; console.error("Browser close failed:", error); });
  }
}
console.log(`\n${cases.length} tests; ${failed} failures.`);
if (failed) process.exitCode = 1;
