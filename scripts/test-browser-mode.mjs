import assert from "node:assert/strict";
import { getPABrowserOptions } from "../dist/browser.js";
const on = { PA_SAINT_LUCIE_HEADED: "true" };
const off = { PA_SAINT_LUCIE_HEADED: "false" };
assert.deepEqual(getPABrowserOptions("saintLucie", undefined, on), { headless: false, channel: "chromium" });
assert.deepEqual(getPABrowserOptions("SAINTLUCIE", undefined, off), { headless: true, channel: "chromium" });
assert.deepEqual(getPABrowserOptions("saintlucie", undefined, {}), { headless: true, channel: "chromium" });
assert.deepEqual(getPABrowserOptions("saintlucie", undefined, {PA_SAINT_LUCIE_HEADED:"typo"}), { headless: true, channel: "chromium" });
assert.deepEqual(getPABrowserOptions("saintLucie", false, on), { headless: true, channel: "chromium" });
assert.deepEqual(getPABrowserOptions("saintLucie", true, off), { headless: false, channel: "chromium" });
for (const county of ["palmBeach","broward","martin","miamiDade","seminole","indianRiver"]) {
  assert.deepEqual(getPABrowserOptions(county, undefined, on), { headless:true }, `${county} must stay headless by default`);
  assert.deepEqual(getPABrowserOptions(county, true, on), { headless:false }, `${county} must preserve manual --headed tests`);
}
console.log("Browser mode checks passed: St. Lucie-only headed setting, local default, casing, rollback, explicit overrides and other counties.");
