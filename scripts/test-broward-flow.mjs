// Mock the recorded UI response sequence; does not contact BCPA or Supabase.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { extractBrowardAssets } from "../dist/counties/broward.js";
import { AddressMismatchError } from "../dist/address.js";
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/broward-new-website.json", import.meta.url), "utf8"));
const root = "https://web.bcpa.net/bcpaclient/Record-Search";
class MockPage extends EventEmitter {
  constructor(pages, details) { super(); this.pages = pages; this.details = details; this.current = 1; this.actions = []; this.currentUrl = root; }
  url() { return this.currentUrl; }
  async goto(url) {
    this.actions.push(url); this.currentUrl = url;
    if (url.includes("RecPatriotSketch")) throw new Error("Mock missing sketch");
    assert.equal(url, root);
  }
  response(endpoint, params, payload) {
    const url = new URL(`https://web.bcpa.net/bcpaclient/api/v1/PropertySearch/${endpoint}`);
    for (const [k,v] of Object.entries(params)) url.searchParams.set(k,String(v));
    this.emit("response", {url: () => url.href, ok: () => true, request: () => ({method: () => "GET", resourceType: () => "xhr"}), json: async () => payload});
  }
  search() {
    const result = this.pages[this.current-1];
    this.response("Search", { value: this.searchValue, pageNumber: this.current }, result);
    if (result.total === 1) this.detail(result.items[0].folioNumber);
  }
  detail(folio) {
    this.currentUrl = `${root}?folio=${folio}`;
    this.response("PropertyInfo", {folioNumber: folio}, this.details[folio]);
  }
  waitForResponse(predicate) {
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => { this.off("response", fn); reject(new Error("mock timed out")); },1000);
      const fn = r => { if (predicate(r)) { clearTimeout(timer); this.off("response",fn); resolve(r); } };
      this.on("response",fn);
    });
  }
  locator(selector) {
    const page = this;
    const obj = { waitFor: async () => {}, fill: async v => { page.searchValue=v; }, first: () => obj,
      click: async () => { if (selector.includes("Next page")) { page.current++;page.actions.push("next"); } else if (selector.includes("Previous page")) { page.current--;page.actions.push("previous"); } else { assert(selector.includes("Submit Search")); } page.search(); }};
    return obj;
  }
  getByRole(role, {name}) {
    assert.equal(role,"link"); const folio = name.split(" ").pop(); const page = this;
    const exists = () => page.pages[page.current-1].items.some(r => r.folioNumber === folio);
    return { waitFor: async () => assert(exists()), count: async () => Number(exists()), getAttribute: async () => `/bcpaclient/Record-Search?folio=${folio}`, click: async () => {assert(exists());page.actions.push(`select ${folio}`);page.detail(folio);} };
  }
  async waitForFunction(_fn, folio) { assert.equal(new URL(this.currentUrl).searchParams.get("folio"),folio); }
}
const warn = console.warn;
try {
  console.warn = () => {}; // Deliberately missing sketch in the mock.
  const single = new MockPage([fixtures.singleHouse], {"514010040240":fixtures.houseDetail});
  const one = await extractBrowardAssets(single,"2128 NW 138th Ter",{city:"PEMBROKE PINES",zip:"33028"});
  assert.equal(one.parsed.folio,"514010040240"); assert(one.sketchWarning); assert.equal(single.listenerCount("response"),0);
  const grid = new MockPage([fixtures.gridPage1, fixtures.gridPage2], {"494128DD0280":fixtures.gridDetail});
  const two = await extractBrowardAssets(grid,"8135 Sunrise Lakes Blvd #304",{city:"SUNRISE",zip:"33322"});
  assert.equal(two.parsed.folio,"494128DD0280"); assert(grid.actions.includes("next")); assert(grid.actions.includes("select 494128DD0280"));
  const reject = new MockPage([fixtures.gridPage1, fixtures.gridPage2], {});
  await assert.rejects(() => extractBrowardAssets(reject,"8135 Sunrise Lakes Blvd"), /no exact/);
  assert(!reject.actions.some(a=>a.startsWith("select")||a.includes("RecPatriot"))); assert.equal(reject.listenerCount("response"),0);
  const mismatch = new MockPage([fixtures.singleCondo], {"484318NU0160":fixtures.condoDetail});
  await assert.rejects(() => extractBrowardAssets(mismatch,"2161 NE 42 CT #117",{city:"LIGHTHOUSE POINT",zip:"33063"}), e=>e instanceof AddressMismatchError);
  assert(!mismatch.actions.some(a=>a.includes("RecPatriot"))); assert.equal(mismatch.listenerCount("response"),0);
  // Exercise return to page 1 with a synthetic detail for an actual page-1 candidate.
  const page1Detail = {parcelDetails:{...fixtures.gridDetail.parcelDetails,folioNumber:"494128DD0200",situsAddress1:"8135 SUNRISE LAKES BLVD #208"}};
  const back = new MockPage([fixtures.gridPage1, fixtures.gridPage2], {"494128DD0200":page1Detail});
  const three = await extractBrowardAssets(back,"8135 Sunrise Lakes Blvd #208",{city:"SUNRISE",zip:"33322"});
  assert.equal(three.parsed.folio,"494128DD0200"); assert(back.actions.includes("previous"));
  console.log("Mocked Broward single-result, pagination, selection, mismatch and sketch warning flow passed.");
} finally { console.warn = warn; }
