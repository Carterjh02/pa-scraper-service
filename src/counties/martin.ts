import type { Page, Response } from "playwright";
import type { ParsedPAData } from "../types.js";
import { AddressMismatchError, checkPropertyAddress, sameStreet } from "../address.js";
import {
  formatMartinStreet, martinText, normalizeMartinOwners, parseMartinSiteAddress,
  parseMartinYear, selectMartinCandidate, type MartinRecord, type MartinCandidate,
} from "../parsers/martin.js";

const ORIGIN = "https://www.pamartinfl.gov";
const SEARCH_PATH = "/app/search/real-property";
const GIS_ORIGIN = "https://geoweb.martin.fl.us";
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_RECORDS = 200;
const DEADLINE_MS = 90000;

// A request-local deadline avoids exhausting PermitPapers' 105s upstream timeout.
function remaining(deadline: number, cap: number) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error("Martin: search timed out. Please retry.");
  return Math.min(left, cap);
}
function readSearchPayload(data: any): { total: number; records: MartinRecord[] } {
  if (!Number.isSafeInteger(data?.total) || data.total < 0 || !Array.isArray(data.records) || data.records.length > data.total) {
    throw new Error("Martin: unexpected public search response.");
  }
  return data;
}
function isSearchResponse(response: Response, query: string): boolean {
  const url = new URL(response.url());
  return url.origin === ORIGIN && url.pathname === SEARCH_PATH && url.searchParams.get("format") === "json"
    && martinText(url.searchParams.get("search")).toUpperCase() === query.toUpperCase()
    && url.searchParams.get("offset") === "0";
}

async function searchRecords(page: Page, query: string, deadline: number): Promise<MartinRecord[]> {
  await page.goto(`${ORIGIN}${SEARCH_PATH}`, { waitUntil: "domcontentloaded", timeout: remaining(deadline, 15000) });
  const input = page.locator('#propertySearch input[placeholder="Search..."]');
  await input.waitFor({ state: "visible", timeout: remaining(deadline, 10000) });
  await input.fill(query, { timeout: remaining(deadline, 5000) });
  // Listen to the same public JSON response that populates the results grid.
  const [response] = await Promise.all([
    page.waitForResponse(r => isSearchResponse(r, query), { timeout: remaining(deadline, 15000) }),
    page.locator("#searchForm-submit").click({ timeout: remaining(deadline, 5000) }),
  ]);
  if (!response.ok()) throw new Error(`Martin: search returned HTTP ${response.status()}.`);
  const first = readSearchPayload(await response.json());
  if (first.total > MAX_RECORDS) throw new Error("Martin: too many search results; enter a more specific street and unit.");
  const records = [...first.records];
  // Preserve the actual public grid query parameters and advance its offset.
  // Never infer uniqueness from only the first page.
  const url = new URL(response.url());
  const limit = Number(url.searchParams.get("limit"));
  if (records.length < first.total && (!Number.isSafeInteger(limit) || limit < 1 || first.records.length !== limit)) {
    throw new Error("Martin: search results pagination could not be verified.");
  }
  while (records.length < first.total) {
    const offset = records.length;
    url.searchParams.set("offset", String(offset));
    const next = await page.request.get(url.href, { timeout: remaining(deadline, 10000), maxRedirects: 0 });
    if (!next.ok()) throw new Error("Martin: additional result page could not be loaded.");
    const payload = readSearchPayload(await next.json());
    if (payload.total !== first.total || payload.records.length !== Math.min(limit, first.total - offset)) {
      throw new Error("Martin: results changed while paging. Retry the search.");
    }
    const old = new Set(records.map(r => String(r.AIN)));
    if (payload.records.some(r => old.has(String(r.AIN)))) throw new Error("Martin: pagination repeated an account. Verify manually.");
    records.push(...payload.records);
  }
  return records;
}

// Return the direct child value of a labeled card field; never include nested
// disclaimers or neighboring table rows.
async function cardField(page: Page, label: string): Promise<string> {
  return page.locator(".property-card td > strong").filter({ hasText: new RegExp(`^${label}$`, "i") }).first()
    .evaluate(el => {
      const cell = el.parentElement!.cloneNode(true) as HTMLElement;
      cell.querySelector("strong")?.remove();
      cell.querySelectorAll("br").forEach(br => br.replaceWith("\n"));
      return cell.textContent?.trim() ?? "";
    });
}

async function readCountyData(page: Page, candidate: MartinCandidate, deadline: number, onCountyPage?: (page: Page) => Promise<void>) {
  // The audit captured the actual County Data hyperlink and its Proceed popup.
  // Open that public, parcel-specific destination in an isolated tab directly.
  const href = await page.locator('a.property-county-data[title="County Data"]').getAttribute("href", { timeout: remaining(deadline, 5000) });
  const url = new URL(href ?? "", ORIGIN);
  const digits = candidate.pin.replace(/-/g, "");
  if (url.origin !== GIS_ORIGIN || url.pathname !== "/info/pi.html" || url.searchParams.get("pcn") !== digits || url.username || url.password) {
    throw new Error("Martin: County Data link did not match the selected parcel.");
  }
  const gis = await page.context().newPage();
  try {
    const response = await gis.goto(url.href, { waitUntil: "domcontentloaded", timeout: remaining(deadline, 15000) });
    const actual = new URL(gis.url());
    if (!response?.ok() || actual.origin !== GIS_ORIGIN || actual.pathname !== "/info/pi.html" || actual.searchParams.get("pcn") !== digits) throw new Error("Martin: County Data page could not be opened.");
    await gis.waitForFunction(expected => document.querySelector("#pcn")?.textContent?.trim() === expected
      && !!document.querySelector("#situsAddress")?.textContent?.trim(), digits, { timeout: remaining(deadline, 15000) });
    const siteText = await gis.locator("#situsAddress").evaluate(el => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone.querySelectorAll("br").forEach(br => br.replaceWith("\n"));
      return clone.textContent ?? "";
    });
    const site = parseMartinSiteAddress(siteText, candidate.city);
    if (!sameStreet(candidate.street, site.street)) throw new Error("Martin: County Data site address did not match the selected parcel.");
    // Owner text is corroborating only: #owner concatenates the two names without
    // delimiters. The PA card has separate <br>-delimited owners.
    const owner = gis.locator("#owner");
    const ownerText = await owner.count() ? martinText(await owner.textContent({ timeout: remaining(deadline, 5000) })) : "";
    if (/confidential|protected|withheld|not disclosed|exempt from disclosure/i.test(ownerText)) throw new Error("Martin: public owner information unavailable; use the contract and verify manually.");
    let municipality: string | undefined;
    try {
      // The supplied HTML was captured before the asynchronous GIS layer loaded.
      // Wait for the rendered value, not the loading spinner or a guessed postal city.
      const result = await gis.waitForFunction(() => {
        const row = [...document.querySelectorAll("tr")].find(r => r.querySelector("th")?.textContent?.trim() === "Municipality");
        const cell = row?.querySelector("td");
        if (!cell) return false;
        const el = cell.querySelector("x-prop-info");
        const root = el?.shadowRoot ?? el ?? cell;
        if (root.querySelector('img[alt="Loading data"]')) return false;
        // Some custom-element implementations render into a shadow root; others
        // replace their contents in the ordinary table cell.
        const shadowText = el?.shadowRoot ? [...el.shadowRoot.childNodes]
          .filter(node => !(node instanceof Element && /^(STYLE|SCRIPT)$/i.test(node.tagName)))
          .map(node => node.textContent ?? "").join(" ").trim() : "";
        const text = shadowText || cell.innerText.trim();
        if (!text || /loading|error|unavailable|no data|failed|^n\/?a$/i.test(text) || text.length > 120) return false;
        return text.replace(/\s+/g, " ");
      }, undefined, { timeout: remaining(deadline, 20000), polling: 250 });
      municipality = String(await result.jsonValue());
      await result.dispose();
    } catch (error) {
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
    }
    return { ...site, municipality, ownerText };
  } finally {
    if (onCountyPage && !gis.isClosed()) await onCountyPage(gis).catch(() => undefined);
    await gis.close().catch(() => undefined);
  }
}

async function readBuilding(page: Page, candidate: MartinCandidate, deadline: number): Promise<{ yearBuilt?: number; sketchBuffer?: Buffer; sketchWarning?: string }> {
  let yearBuilt: number | undefined;
  try {
    await page.locator('a[data-tag="improvements"]').click({ timeout: remaining(deadline, 5000) });
    const building = page.locator('#improvements-detail-slider .item[data-index="1"]');
    await building.waitFor({ state: "attached", timeout: remaining(deadline, 8000) });
    const year = building.locator("td > strong").filter({ hasText: /^Year Built$/i }).first();
    if (await year.count()) yearBuilt = parseMartinYear(await year.evaluate(el => (el.parentElement?.textContent ?? "").replace(/^\s*Year Built\s*/i, "")));
    const image = building.locator('#sketch_1 img[src*="/data_files/sketches/"]');
    if (!(await image.count())) return { yearBuilt, sketchWarning: "No Building 1 sketch was listed for this Martin parcel." };
    const source = await image.getAttribute("src");
    const imageUrl = new URL(source ?? "", page.url());
    if (imageUrl.origin !== ORIGIN || !new RegExp(`^/data_files/sketches/${candidate.ain}_1_Sketch\\.(?:jpg|jpeg|png)$`, "i").test(imageUrl.pathname)) {
      throw new Error("Martin: unexpected building sketch source.");
    }
    await page.waitForFunction(src => [...document.images].some(img => img.src === src && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0), imageUrl.href, { timeout: remaining(deadline, 8000) });
    // Convert the original decoded JPEG at native resolution, never screenshot
    // the parcel map or thumbnail. Match the existing PNG storage contract.
    const dataUrl = await image.evaluate(el => {
      const img = el as HTMLImageElement;
      if (img.naturalWidth * img.naturalHeight > 12_000_000) throw new Error("Oversized Martin sketch.");
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Sketch conversion unavailable.");
      ctx.drawImage(img, 0, 0);
      return canvas.toDataURL("image/png");
    });
    if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("Sketch conversion did not return PNG.");
    const sketchBuffer = Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64");
    if (sketchBuffer.length > 10 * 1024 * 1024 || !sketchBuffer.subarray(0, 8).equals(PNG)) throw new Error("Invalid Martin sketch PNG.");
    return { yearBuilt, sketchBuffer };
  } catch (error) {
    console.warn("Martin: Building 1 extraction failed", error instanceof Error ? error.message : "Unknown error");
    return { yearBuilt, sketchWarning: "Property data found, but Martin Building 1 details or sketch could not be retrieved." };
  }
}

export async function extractMartinAssets(page: Page, address: string, context: { city?: string; zip?: string } = {}, onCountyPage?: (page: Page) => Promise<void>) {
  const deadline = Date.now() + DEADLINE_MS;
  const street = formatMartinStreet(address);
  // Search the full physical street/unit first so a wrong city or ZIP can be corrected.
  // If the site expects the city suffix (as in the manual audit), retry with it.
  let records = await searchRecords(page, street, deadline);
  let candidate = selectMartinCandidate(records, address);
  if (!candidate && context.city) {
    records = await searchRecords(page, `${street} ${martinText(context.city).toUpperCase()} FL`, deadline);
    candidate = selectMartinCandidate(records, address);
  }
  if (!candidate) throw new Error("Martin: no property matched the complete physical street and unit. Verify the address manually.");
  const response = await page.goto(`${ORIGIN}/app/search/view/${candidate.ain}`, { waitUntil: "domcontentloaded", timeout: remaining(deadline, 15000) });
  if (!response?.ok() || new URL(page.url()).origin !== ORIGIN || new URL(page.url()).pathname !== `/app/search/view/${candidate.ain}`) throw new Error("Martin: unexpected property card.");
  await page.locator(".property-card").waitFor({ state: "visible", timeout: remaining(deadline, 10000) });
  if (martinText(await cardField(page, "PIN")) !== candidate.pin) throw new Error("Martin: property card parcel did not match search result.");
  const cardAddress = martinText(await cardField(page, "Property Address"));
  const cardStreet = cardAddress.replace(/\s+FL$/i, "");
  if (!cardStreet.toUpperCase().endsWith(` ${candidate.city.toUpperCase()}`) || !sameStreet(address, cardStreet.slice(0, -(candidate.city.length + 1)))) {
    throw new Error("Martin: property card physical street or unit did not match.");
  }
  const rawOwners = (await cardField(page, "Property Owners")).split(/\r?\n/).map(martinText).filter(Boolean);
  if (!rawOwners.length || rawOwners.some(o => /confidential|protected|withheld|not disclosed|exempt from disclosure/i.test(o))) throw new Error("Martin: public owner information unavailable; use the contract and verify manually.");
  const legalDescription = martinText(await page.locator(".full-legal-description td").first().evaluate(el => {
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(".legal-disclaimer").forEach(node => node.remove());
    return clone.textContent ?? "";
  }));
  if (!legalDescription) throw new Error("Martin: legal description could not be verified.");
  const county = await readCountyData(page, candidate, deadline, onCountyPage);
  // Validate before reading the sketch or allowing the storage layer to upload it.
  const correction = checkPropertyAddress({ street: address, ...context }, county);
  if (correction) throw new AddressMismatchError(correction);
  const ownerName = normalizeMartinOwners(rawOwners);
  if (!ownerName) throw new Error("Martin: owner name could not be normalized.");
  const building = await readBuilding(page, candidate, deadline);
  const parsed: ParsedPAData = {
    ownerName, street: county.street, city: county.city, zip: county.zip, folio: candidate.pin,
    legalDescription, municipality: county.municipality, yearBuilt: building.yearBuilt,
    addressWarning: county.municipality ? undefined : "Martin County municipality did not finish loading; verify the permitting jurisdiction manually.",
  };
  return { parsed, sketchBuffer: building.sketchBuffer, sketchWarning: building.sketchWarning };
}
