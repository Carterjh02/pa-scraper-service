import type { Page, Response } from "playwright";
import { AddressMismatchError, checkPropertyAddress } from "../address.js";
import { formatSaintLucieStreet, parseSaintLucieSearch, selectSaintLucieCandidate, parseSaintLucieRecord, parseSaintLucieBuilding, type SearchRecord } from "../parsers/saintLucie.js";

const SEARCH_URL = "https://apps.paslc.gov/property-search/real-estate/basic-site-address";
const API_ORIGIN = "https://api.paslc.gov";
const SEARCH_PATH = "/searchdata/api/propertylocation/realsimple/";
const CARD_ORIGIN = "https://apps.paslc.gov";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PAGE_SIZE = 10, MAX_PAGES = 20;
interface SearchContext { city?: string; zip?: string }

function isSearchResponse(response: Response, address: string, pageNumber: number): boolean {
  const url = new URL(response.url());
  return response.request().method() === "GET" && url.origin === API_ORIGIN &&
    decodeURIComponent(url.pathname) === SEARCH_PATH + address &&
    url.searchParams.get("page") === String(pageNumber) && url.searchParams.get("pageSize") === String(PAGE_SIZE);
}
async function readJson(response: { ok(): boolean; status(): number; json(): Promise<unknown> }) {
  if (!response.ok()) throw new Error(`St. Lucie: service returned HTTP ${response.status()}.`);
  return response.json();
}
async function readCardData(page: Page, endpoint: "baserecordcard" | "building", id: number) {
  // These are the same public JSON endpoints requested by Basic Info and Buildings.
  // Using the browser context's request client avoids a race with the popup's initial XHR.
  const response = await page.request.get(`${API_ORIGIN}/recordcarddata/api/re/${endpoint}/${id}`, { timeout: 15000, maxRedirects: 0 });
  return readJson(response);
}
async function readSketch(page: Page, url: string): Promise<Buffer> {
  const tab = await page.context().newPage();
  try {
    const response = await tab.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
    if (!response?.ok() || tab.url() !== url || !/^image\/(?:jpeg|png)(?:;|$)/i.test(response.headers()["content-type"] ?? "")) {
      throw new Error("St. Lucie: sketch endpoint did not return the expected image.");
    }
    await tab.waitForFunction(() => { const img = document.querySelector("img"); return !!img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0; }, undefined, { timeout: 10000 });
    const encoded = await tab.locator("img").first().evaluate(element => {
      const img = element as HTMLImageElement;
      if (img.naturalWidth * img.naturalHeight > 12_000_000) throw new Error("Sketch dimensions exceed limit.");
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Sketch canvas unavailable.");
      ctx.drawImage(img, 0, 0);
      return canvas.toDataURL("image/png");
    });
    if (!encoded.startsWith("data:image/png;base64,")) throw new Error("Sketch conversion failed.");
    const buffer = Buffer.from(encoded.slice("data:image/png;base64,".length), "base64");
    if (buffer.length > 10 * 1024 * 1024 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error("Invalid or oversized sketch PNG.");
    return buffer;
  } finally { await tab.close(); }
}

export async function extractSaintLucieAssets(page: Page, address: string, context: SearchContext = {}) {
  const searchAddress = formatSaintLucieStreet(address);
  await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded", timeout: 20000 });
  const input = page.locator("#situsId");
  await input.waitFor({ state: "visible", timeout: 15000 });
  // The search is live/debounced: there is no submit button. Register before filling.
  const [response] = await Promise.all([
    page.waitForResponse(r => isSearchResponse(r, searchAddress, 1), { timeout: 20000 }),
    input.fill(searchAddress),
  ]);
  const first = parseSaintLucieSearch(await readJson(response));
  const pages = Math.ceil(first.total / PAGE_SIZE);
  if (pages > MAX_PAGES) throw new Error("St. Lucie: too many search results. Enter a more specific street and unit.");
  const rows: SearchRecord[] = [...first.data];
  if (first.data.length !== Math.min(first.total, PAGE_SIZE)) throw new Error("St. Lucie: incomplete first search page.");
  for (let number = 2; number <= pages; number++) {
    // The audit exposed the page/pageSize contract. Fetch the remaining pages
    // from the same public endpoint; never select before examining all pages.
    const url = new URL(SEARCH_PATH + encodeURIComponent(searchAddress), API_ORIGIN);
    url.searchParams.set("page", String(number)); url.searchParams.set("pageSize", String(PAGE_SIZE));
    const next = parseSaintLucieSearch(await readJson(await page.request.get(url.href, { timeout: 10000, maxRedirects: 0 })));
    if (next.total !== first.total || next.data.length !== Math.min(PAGE_SIZE, first.total - rows.length)) throw new Error("St. Lucie: search results changed during pagination. Retry.");
    const previousPage = rows.slice(-PAGE_SIZE);
    if (JSON.stringify(previousPage) === JSON.stringify(next.data)) throw new Error("St. Lucie: repeated search page. Verify manually.");
    rows.push(...next.data);
  }
  const candidate = selectSaintLucieCandidate(rows, address);
  if (!candidate) throw new Error("St. Lucie: no exact physical street and unit match found. Verify the address.");

  // The Record Card button opens /rerecordcard/{propertyId} in a new Chromium tab.
  // Navigate to that audited route for the selected ID, rather than a positional row click.
  const card = await page.context().newPage();
  try {
    const cardUrl = `${CARD_ORIGIN}/rerecordcard/${candidate.propertyId}`;
    const navigation = await card.goto(cardUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
    if (!navigation?.ok() || card.url() !== cardUrl) throw new Error("St. Lucie: unexpected record card URL.");
    const parsed = parseSaintLucieRecord(await readCardData(card, "baserecordcard", candidate.propertyId), candidate, context.city);
    const correction = checkPropertyAddress({ street: address, ...context }, parsed);
    if (correction) throw new AddressMismatchError(correction);
    // Only after address validation retrieve Building 1 and its original sketch.
    try {
      const building = parseSaintLucieBuilding(await readCardData(card, "building", candidate.propertyId), candidate.propertyId);
      parsed.yearBuilt = building.yearBuilt;
      if (!building.sketchUrl) return { parsed, sketchBuffer: undefined, sketchWarning: "St. Lucie Building 1 sketch was not available." };
      return { parsed, sketchBuffer: await readSketch(card, building.sketchUrl), sketchWarning: undefined };
    } catch (error) {
      console.warn("St. Lucie building or sketch retrieval failed", error);
      return { parsed, sketchBuffer: undefined, sketchWarning: "Property data found, but St. Lucie Building 1 details or sketch could not be retrieved." };
    }
  } finally { await card.close(); }
}
