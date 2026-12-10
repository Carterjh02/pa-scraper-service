// Run after npm run build. Offline regression tests; no county or Supabase calls.
import assert from "node:assert/strict";
import { sameStreet, formatSearchAddress } from "../dist/address.js";
import { collectGridMatches, CONFIDENTIAL_RECORD, NO_RESULTS, formatPalmBeachSearchAddress,
  isPalmBeachPublicUrl, matchesPublicSuggestion, PalmBeachSearchNotice } from "../dist/palmBeachSearch.js";
import { extractPalmBeachAssets } from "../dist/counties/palmBeach.js";
import { parsePalmBeachPA, ConfidentialPalmBeachRecordError } from "../dist/parsers/palmBeach.js";

for (const input of ["5153 Floria Dr D", "5153 Floria Drive UNIT D", "5153 Floria Dr APT D", "5153 Floria Dr #D"]) {
  assert.equal(formatPalmBeachSearchAddress(input), "5153 FLORIA DR D");
  assert(sameStreet(input, "5153 FLORIA DR D"));
}
assert.equal(formatPalmBeachSearchAddress("15741 63rd Place North"), "15741 63RD PL N");
assert.equal(formatPalmBeachSearchAddress("15741 63rd Place N"), "15741 63RD PL N");
assert.equal(formatPalmBeachSearchAddress("123 Main Street #N"), "123 MAIN ST # N");
assert.equal(formatSearchAddress("123 Main Street D"), "123 MAIN ST # D");
assert.equal(formatSearchAddress("8135 Sunrise Lakes Boulevard UNIT 208"), "8135 SUNRISE LAKES BLVD # 208");
assert(!sameStreet("5153 FLORIA DR D", "5153 FLORIA DR B"));
assert(!sameStreet("5153 FLORIA DR D", "5153 FLORIA DR"));
assert(!sameStreet("15741 63RD PL N", "15741 63RD PL # N"));
assert(matchesPublicSuggestion("15741 63rd Pl N, Loxahatchee", "15741 63RD PL N"));
assert(!matchesPublicSuggestion("123 Main St B, Test City", "123 Main St D"));
assert(!matchesPublicSuggestion("123 Main St, Test City", "123 Main St D"));
assert(NO_RESULTS.test("No Results matched your search criteria. Please modify your search and try again."));
assert(CONFIDENTIAL_RECORD.test("** CONFIDENTIAL RECORD PER FS-119.071 **"));
assert(!CONFIDENTIAL_RECORD.test("Contact us about confidential records"));
const searchUrl = "https://pbcpao.gov/MasterSearch/SearchResults?propertyType=RE&searchvalue=123%20MAIN%20ST%20D";
const parcel = "00424523210004804"; // observed public condo folio, not a restricted record
const detailsUrl = `https://pbcpao.gov/Property/Details?parcelId=${parcel}`;
const restrictedUrl = "https://pbcpao.gov/Property/Details?parcelId=R12345"; // synthetic ID
assert(isPalmBeachPublicUrl(restrictedUrl, "confidential"));
assert(isPalmBeachPublicUrl(searchUrl, "not_found"));
for (const bad of ["javascript:alert(1)", "https://pbcpao.gov.example.org/Property/Details?parcelId=R12345", `${restrictedUrl}&redirect=bad`, "https://pbcpao.gov/Property/Other?parcelId=R12345"]) assert(!isPalmBeachPublicUrl(bad, "confidential"));
const row = { street: "5153 FLORIA DR D", parcel, municipalityAndZip: "UNINCORPORATED 33437" };
const matches = new Map();
collectGridMatches([{ ...row, street: "5153 FLORIA DR B", parcel: "00424523210004805" }], "5153 FLORIA DR UNIT D", matches);
collectGridMatches([row, row], "5153 FLORIA DR UNIT D", matches);
assert.deepEqual([...matches.values()], [{ parcel, zip: "33437" }]);
assert.throws(() => collectGridMatches([{ ...row, parcel: "00424523210004806" }], row.street, matches), /multiple matching parcels/);
assert.throws(() => collectGridMatches([{ ...row, municipalityAndZip: "UNINCORPORATED 33438" }], row.street, new Map([[parcel, {parcel, zip:"33437"}]])), /conflicting physical ZIP/);

const model = { propertyDetail: { Location: row.street, ConfidentialFlag: "N", Municipality: "UNINCORPORATED", FormattedPCN: "00-42-45-23-21-000-4804", LegalDesc: "EXAMPLE", AddressLine1: "123 OTHER ST", AddressLine3: "MIAMI FL 33101" }, ownerInfo: ["EXAMPLE ALEX"], structuralDetails: { StructuralElements: [{ BuildingNumber: "1", ElementName: "Year Built", ElementValue: "1995" }] } };
const asHtml = m => `<script>var model = ${JSON.stringify(m)};</script>`;
assert.throws(() => parsePalmBeachPA(asHtml({ ...model, propertyDetail: { ...model.propertyDetail, ConfidentialFlag: "Y" } })), ConfidentialPalmBeachRecordError);

// Mock the Playwright operations to verify orchestration, not just pure helpers.
// Live selector timing and real navigation must still be verified in Railway.
function fakePage({ outcome = "grid", pages = [[row, row]], suggestions = [], confidential = false, html = asHtml(model), address = row.street, finalUrl = detailsUrl } = {}) {
  let url = "https://pbcpao.gov/index.htm", pageNumber = 0;
  const calls = { html: 0, image: 0, next: 0, autocomplete: 0, details: 0, submitted: "" };
  const page = {
    calls, url: () => url,
    goto: async value => { url = value; if (value.includes("/Property/Details")) calls.details++; },
    fill: async (_selector, value) => { calls.submitted = value; },
    waitForNavigation: async () => {}, waitForURL: async () => {},
    waitForFunction: async (_fn, previous) => previous === undefined ? { jsonValue: async () => outcome, dispose: async () => {} } : undefined,
    content: async () => { calls.html++; return html; },
    request: { get: async () => { throw new Error("No network in test"); } },
    locator: selector => {
      if (selector === "#realsrchVal") return { waitFor: async () => {}, press: async () => { url = outcome === "details" ? finalUrl : searchUrl; } };
      if (selector === "#realTxt") return { isVisible: async () => true, fill: async () => {}, pressSequentially: async () => { calls.autocomplete++; } };
      if (selector === "ul.ui-autocomplete:visible > li:visible") return {
        first: () => ({ waitFor: async () => { if (!suggestions.length) throw new Error("No suggestions"); } }),
        allInnerTexts: async () => suggestions,
        nth: n => ({ innerText: async () => suggestions[n], click: async () => { url = finalUrl; calls.details++; } }),
      };
      if (selector === "#MainContent_lblLocation") return { waitFor: async () => {}, innerText: async () => address };
      if (selector === "body") return { innerText: async () => url.includes("/Property/Details") ? (confidential ? "** CONFIDENTIAL RECORD PER FS-119.071 **" : "Property Information") : "No Results matched your search criteria." };
      if (selector === "#searchGrid tbody tr") return { evaluateAll: async () => pages[pageNumber] };
      if (selector.includes("aria-current")) return { count: async () => 1, innerText: async () => String(pageNumber + 1) };
      if (selector === "#searchGrid_next") return { count: async () => 1, getAttribute: async () => pageNumber === pages.length - 1 ? "true" : null, evaluate: async () => false, click: async () => { pageNumber++; calls.next++; } };
      if (selector.startsWith("img[")) { calls.image++; return { first: () => ({ count: async () => 0 }) }; }
      throw new Error(`Unexpected test locator ${selector}`);
    },
  };
  return page;
}
const grid = fakePage({ pages: [[{...row, street:"5153 FLORIA DR B", parcel:"00424523210004805"}], [row, row]] });
const result = await extractPalmBeachAssets(grid, "5153 Floria Drive UNIT D", { city:"BOYNTON BEACH", zip:"33437" });
assert.equal(result.parsed.folio, model.propertyDetail.FormattedPCN);
assert.equal(result.parsed.zip, "33437");
assert.equal(result.parsed.city, undefined);
assert.equal(result.parsed.yearBuilt, 1995);
assert.match(result.parsed.addressWarning, /postal city could not be verified/);
assert.equal(grid.calls.submitted, "5153 FLORIA DR D");
assert.equal(grid.calls.next, 1);
assert.equal(grid.calls.details, 1);
const wrongZip = fakePage();
await assert.rejects(extractPalmBeachAssets(wrongZip, row.street, {city:"BOYNTON BEACH", zip:"33438"}), /matching property has ZIP 33437/);
assert.equal(wrongZip.calls.image, 0);
const ambiguous = fakePage({pages:[[row], [{...row,parcel:"00424523210004805"}]]});
await assert.rejects(extractPalmBeachAssets(ambiguous,row.street), /multiple matching parcels/);
assert.equal(ambiguous.calls.details,0);
const none = fakePage({outcome:"not_found"});
await assert.rejects(extractPalmBeachAssets(none,row.street), e=>e instanceof PalmBeachSearchNotice && e.status === "not_found");
assert.equal(none.calls.html,0); assert.equal(none.calls.image,0);
const privatePage = fakePage({ outcome:"not_found", suggestions:["123 MAIN ST D, EXAMPLE CITY"], confidential:true, address:"123 MAIN ST D", finalUrl:restrictedUrl });
await assert.rejects(extractPalmBeachAssets(privatePage,"123 Main Street UNIT D"), e=>e instanceof PalmBeachSearchNotice && e.status === "confidential" && e.propertyUrl === restrictedUrl);
assert.equal(privatePage.calls.autocomplete,1); assert.equal(privatePage.calls.html,0); assert.equal(privatePage.calls.image,0);
const directRestricted = fakePage({ outcome:"details", confidential:true, address:"123 MAIN ST D", finalUrl:restrictedUrl });
await assert.rejects(extractPalmBeachAssets(directRestricted,"123 MAIN ST D"), e=>e instanceof PalmBeachSearchNotice && e.status === "confidential");
assert.equal(directRestricted.calls.html,0); assert.equal(directRestricted.calls.image,0);
const duplicateSuggestions = fakePage({outcome:"not_found", suggestions:["123 MAIN ST D, CITY A", "123 MAIN ST D, CITY B"]});
await assert.rejects(extractPalmBeachAssets(duplicateSuggestions,"123 MAIN ST D"), e=>e instanceof PalmBeachSearchNotice && e.status === "not_found");
assert.equal(duplicateSuggestions.calls.details,0);
console.log("Palm Beach special-address, pagination, no-results and confidentiality checks passed (offline).");
