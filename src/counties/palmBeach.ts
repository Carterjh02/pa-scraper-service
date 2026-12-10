import type { Page } from "playwright";
import { AddressMismatchError, checkPropertyAddress, sameStreet, zip5 } from "../address.js";
import { parsePalmBeachPA, ConfidentialPalmBeachRecordError } from "../parsers/palmBeach.js";
import { collectGridMatches, CONFIDENTIAL_RECORD, formatPalmBeachSearchAddress, isPalmBeachPublicUrl,
  matchesPublicSuggestion, NO_RESULTS, PalmBeachSearchNotice, type GridMatch } from "../palmBeachSearch.js";

type SearchContext = { city?: string; zip?: string };

async function readDetails(page: Page, address: string, context: SearchContext, gridMatch?: GridMatch) {
  const location = page.locator("#MainContent_lblLocation");
  await location.waitFor({ state: "visible", timeout: 15000 });
  const actual = await location.innerText();
  if (!sameStreet(actual, address)) throw new Error("Palm Beach: selected parcel street or unit does not match the search address");
  if (!isPalmBeachPublicUrl(page.url(), "confidential")) throw new Error("Palm Beach: unexpected property details URL.");
  // Stop on the publicly displayed confidentiality notice. Do not parse the
  // embedded model, download sketches or return property data for this case.
  if (CONFIDENTIAL_RECORD.test(await page.locator("body").innerText())) {
    throw new PalmBeachSearchNotice("confidential", page.url());
  }
  let parsed: ReturnType<typeof parsePalmBeachPA>;
  try { parsed = parsePalmBeachPA(await page.content()); }
  catch (error) {
    if (error instanceof ConfidentialPalmBeachRecordError) throw new PalmBeachSearchNotice("confidential", page.url());
    throw error;
  }
  const actualParcel = new URL(page.url()).searchParams.get("parcelId") ?? "";
  const parsedParcel = parsed.folio?.replace(/[-\s]/g, "") ?? "";
  // The public autocomplete can use an R-prefixed record ID rather than the
  // parcel number. Only numeric URL IDs may be compared to the parsed PCN.
  if (!/^\d{17}$/.test(parsedParcel) || (/^\d{17}$/.test(actualParcel) && parsedParcel !== actualParcel) ||
      (gridMatch && gridMatch.parcel !== parsedParcel)) {
    throw new Error("Palm Beach: parcel details do not match the selected parcel number.");
  }
  // The grid's municipality column ends in a physical ZIP, not a postal city.
  // Do not confuse UNINCORPORATED (or another municipality) with the postal city.
  if (gridMatch?.zip) {
    if (parsed.zip && parsed.zip !== gridMatch.zip) {
      delete parsed.city;
      parsed.addressWarning = "The physical ZIP differs from the mailing ZIP. Verify the property city manually.";
    }
    parsed.zip = gridMatch.zip;
    if (!parsed.city && zip5(context.zip) && zip5(context.zip) !== parsed.zip) {
      throw new Error(`Palm Beach: the matching property has ZIP ${parsed.zip}, but its postal city could not be verified. Verify the city and ZIP and search again.`);
    }
    if (!parsed.city) parsed.addressWarning = "The property ZIP was verified from the results grid. The postal city could not be verified; check the contract address.";
  }
  const correction = checkPropertyAddress({ street: address, ...context }, parsed);
  if (correction) throw new AddressMismatchError(correction);
  try {
    const image = page.locator('img[src*="/Property/GetBuildingSketch"][alt="Building 1 Layout"]').first();
    if (!(await image.count())) return { parsed, sketchWarning: "No Building 1 sketch was listed for this parcel." };
    const src = await image.getAttribute("src");
    if (!src) throw new Error("Sketch source is missing");
    const url = new URL(src, page.url());
    const parcel = parsedParcel;
    if (url.origin !== "https://pbcpao.gov" || url.pathname !== "/Property/GetBuildingSketch" ||
        !parcel || url.searchParams.get("parcelID")?.replace(/\D/g, "") !== parcel ||
        url.searchParams.get("buildingNumber") !== "1") throw new Error("Unexpected sketch URL");
    const response = await page.request.get(url.href, { headers: { Referer: page.url() }, timeout: 30000, maxRedirects: 0 });
    try {
      if (!response.ok()) throw new Error(`Sketch HTTP ${response.status()}`);
      const sketchBuffer = await response.body();
      if (sketchBuffer.length > 10 * 1024 * 1024 || !sketchBuffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error("Sketch is not a supported PNG");
      return { parsed, sketchBuffer };
    } finally { await response.dispose(); }
  } catch (error) {
    console.warn("Palm Beach sketch extraction failed", error);
    return { parsed, sketchWarning: "Property data found, but Building 1 sketch could not be retrieved." };
  }
}


/** Wait for an actual outcome, not just navigation/network idle. */
async function waitForSearchOutcome(page: Page): Promise<"details" | "grid" | "not_found"> {
  const handle = await page.waitForFunction(() => {
    const visible = (selector: string) => {
      const el = document.querySelector<HTMLElement>(selector);
      return !!el && el.getClientRects().length > 0;
    };
    if (visible("#MainContent_lblLocation")) return "details";
    if (visible("#searchGrid") && document.querySelector("#searchGrid_info") &&
        document.querySelector("#searchGrid tbody tr")) return "grid";
    if (/No Results matched your search criteria\.?/i.test(document.body?.innerText ?? "")) return "not_found";
    return false;
  }, undefined, { timeout: 15000 });
  try { return await handle.jsonValue() as "details" | "grid" | "not_found"; }
  finally { await handle.dispose(); }
}

async function findParcelAcrossPages(page: Page, address: string): Promise<GridMatch | undefined> {
  const matches = new Map<string, GridMatch>();
  const seen = new Set<string>();
  const deadline = Date.now() + 30_000;
  for (let index = 0; index < 100 && Date.now() < deadline; index++) {
    const rows = await page.locator("#searchGrid tbody tr").evaluateAll(elements =>
      elements.filter(row => row.querySelectorAll("td").length >= 5).map(row => ({
        street: (row.querySelector("td:nth-child(3)") as HTMLElement | null)?.innerText.trim() ?? "",
        municipalityAndZip: (row.querySelector("td:nth-child(4)") as HTMLElement | null)?.innerText.trim() ?? "",
        parcel: (row.querySelector("td:nth-child(5)") as HTMLElement | null)?.innerText.trim() ?? "",
      })));
    const current = page.locator('#searchGrid_paginate a[aria-current="page"]');
    if (!(await current.count())) {
      if (!rows.length && await page.locator("#searchGrid td.dataTables_empty").count()) return undefined;
      throw new Error("Palm Beach: grid page indicator missing; verify the property manually.");
    }
    const pageNumber = (await current.innerText()).trim();
    if (!pageNumber || seen.has(pageNumber)) throw new Error("Palm Beach: pagination did not advance; verify the property manually.");
    seen.add(pageNumber);
    collectGridMatches(rows, address, matches);
    const next = page.locator("#searchGrid_next");
    if (!(await next.count())) throw new Error("Palm Beach: pagination control missing; verify the property manually.");
    if (await next.getAttribute("aria-disabled") === "true" || await next.evaluate(el => el.classList.contains("disabled"))) {
      return matches.values().next().value;
    }
    await next.click({ timeout: 5000 });
    await page.waitForFunction(previous => {
      const active = document.querySelector<HTMLElement>('#searchGrid_paginate a[aria-current="page"]');
      return !!active && active.innerText.trim() !== previous && !!document.querySelector("#searchGrid tbody tr");
    }, pageNumber, { timeout: 5000 });
  }
  throw new Error("Palm Beach: results exceeded the safe pagination limit; verify the parcel manually.");
}

/** Reproduce the ordinary, public autocomplete UI observed in the audit.
 * Never inspect hidden suggestion data or try to bypass a site restriction.
 * Only click a single exact street/unit match; otherwise leave it to the user.
 */
async function tryPublicAutocomplete(page: Page, address: string, normalized: string): Promise<boolean> {
  const input = page.locator("#realTxt");
  if (!(await input.isVisible())) return false;
  await input.fill("");
  await input.pressSequentially(normalized, { delay: 35 });
  const options = page.locator("ul.ui-autocomplete:visible > li:visible");
  try { await options.first().waitFor({ state: "visible", timeout: 5000 }); }
  catch { return false; }
  const labels = await options.allInnerTexts();
  const matching = labels.map((label, index) => matchesPublicSuggestion(label, address) ? index : -1).filter(index => index >= 0);
  if (matching.length !== 1) return false;
  const selected = options.nth(matching[0]);
  // Recheck immediately before clicking in case the suggestions have changed.
  if (!matchesPublicSuggestion(await selected.innerText(), address)) return false;
  await Promise.all([
    page.waitForURL(url => url.origin === "https://pbcpao.gov" && url.pathname === "/Property/Details", { timeout: 15000, waitUntil: "domcontentloaded" }),
    selected.click({ timeout: 5000 }),
  ]);
  return true;
}

export async function extractPalmBeachAssets(page: Page, address: string, context: SearchContext = {}) {
  const normalized = formatPalmBeachSearchAddress(address);
  await page.goto("https://pbcpao.gov/index.htm", { waitUntil: "domcontentloaded", timeout: 20000 });
  await page.locator("#realsrchVal").waitFor({ state: "visible", timeout: 15000 });
  await page.fill("#realsrchVal", normalized);
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 }),
    page.locator("#realsrchVal").press("Enter"),
  ]);
  let outcome: Awaited<ReturnType<typeof waitForSearchOutcome>>;
  try { outcome = await waitForSearchOutcome(page); }
  catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new Error("Palm Beach: no recognized search results loaded. Verify the address on the public Property Appraiser website.");
    }
    throw error;
  }
  if (outcome === "details") return readDetails(page, address, context);
  const searchUrl = page.url();
  if (outcome === "not_found") {
    // Confirm this is the normal public no-results page, not an access block.
    if (!NO_RESULTS.test(await page.locator("body").innerText()) || !isPalmBeachPublicUrl(searchUrl, "not_found")) {
      throw new Error("Palm Beach: unexpected search results page. Verify the address manually.");
    }
    if (await tryPublicAutocomplete(page, address, normalized)) return readDetails(page, address, context);
    throw new PalmBeachSearchNotice("not_found", searchUrl);
  }
  const match = await findParcelAcrossPages(page, address);
  if (!match) throw new PalmBeachSearchNotice("not_found", searchUrl);
  await page.goto(`https://pbcpao.gov/Property/Details?parcelId=${encodeURIComponent(match.parcel)}`, {
    waitUntil: "domcontentloaded", timeout: 20000,
  });
  return readDetails(page, address, context, match);
}
