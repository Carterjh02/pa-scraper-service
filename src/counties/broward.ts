import type { Page, Response } from "playwright";
import { normalizeBrowardStreet, parseBrowardPA, type BrowardParcel } from "../parsers/broward.js";

const ORIGIN = "https://web.bcpa.net";
const SEARCH_URL = `${ORIGIN}/BcpaClient/#/Record-Search`;
const SERVICE_PATH = "/BcpaClient/search.aspx/";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

interface SearchContext {
  city?: string;
  zip?: string;
}

function isServiceResponse(response: Response, endpoint: string): boolean {
  const url = new URL(response.url());
  return url.origin === ORIGIN && url.pathname.toLowerCase() === `${SERVICE_PATH}${endpoint}`.toLowerCase()
    && ["xhr", "fetch"].includes(response.request().resourceType());
}

async function readServiceResponse(response: Response) {
  if (!response.ok()) throw new Error(`Broward service returned HTTP ${response.status()}.`);
  const payload = await response.json();
  if (!payload?.d || typeof payload.d !== "object") throw new Error("Broward returned an unexpected response format.");
  return payload.d;
}

async function readSketch(page: Page, folio: string): Promise<Buffer> {
  const url = new URL("/RecPatriotSketch.asp", ORIGIN);
  url.searchParams.set("Folio", folio);
  url.searchParams.set("cpt", "");
  const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20000 });
  const actual = new URL(page.url());
  if (!response?.ok() || actual.origin !== ORIGIN || actual.pathname.toLowerCase() !== "/recpatriotsketch.asp"
      || actual.searchParams.get("Folio") !== folio) throw new Error("Unexpected Broward sketch page.");

  const image = page.locator('img[alt="Patriot Sketch"]').first();
  await image.waitFor({ state: "visible", timeout: 10000 });
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('img[alt="Patriot Sketch"]');
    return !!img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0;
  }, undefined, { timeout: 10000 });
  const body = await page.locator("body").innerText();
  if (body.match(/\bSketch:\s*(\d{12})\b/i)?.[1] !== folio || !/\bBuilding:\s*1\s+of\s+\d+\b/i.test(body)) {
    throw new Error("Broward sketch folio or building number did not match.");
  }
  // Broward provides JPEG originals. Convert the decoded image at its natural pixel size
  // to PNG to preserve PermitPapers' existing PNG-only storage-path contract.
  const dataUrl = await image.evaluate(element => {
    const img = element as HTMLImageElement;
    const source = new URL(img.currentSrc || img.src, document.baseURI);
    if (source.origin !== "https://web.bcpa.net" || !source.pathname.toLowerCase().startsWith("/sketches/")) {
      throw new Error("Unexpected Broward sketch image source.");
    }
    if (img.naturalWidth * img.naturalHeight > 12_000_000) throw new Error("Sketch dimensions exceed safety limit.");
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not initialize sketch conversion.");
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL("image/png");
  });
  if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("Sketch conversion did not return PNG.");
  const buffer = Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64");
  if (buffer.length > 10 * 1024 * 1024 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid or oversized Broward sketch PNG.");
  }
  return buffer;
}

export async function extractBrowardAssets(page: Page, address: string, context: SearchContext = {}) {
  await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded", timeout: 20000 });
  await page.locator("#txtField").waitFor({ state: "visible", timeout: 15000 });
  await page.fill("#txtField", address);

  // Listen to the site's own normal UI responses before submitting the search.
  // The audit confirms that a single result automatically loads its parcel information.
  // Catch the detail promise immediately, since no detail request occurs for some search outcomes.
  const detailPromise = page.waitForResponse(r => isServiceResponse(r, "getParcelInformation"), { timeout: 30000 })
    .then(readServiceResponse).then(value => ({ value, error: null as unknown }), error => ({ value: null, error }));
  const [searchResponse] = await Promise.all([
    page.waitForResponse(r => isServiceResponse(r, "GetData"), { timeout: 30000 }),
    page.click("#searchButton", { timeout: 10000 }),
  ]);
  const search = await readServiceResponse(searchResponse);
  const count = search.TotalAmountOfRecordsFoundk__BackingField;
  const candidates = search.resultListk__BackingField;
  if (count === 0) throw new Error("Broward: no property records found. Check the street address.");
  if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(candidates)) {
    throw new Error("Broward: unexpected property search results.");
  }
  if (count !== 1 || candidates.length !== 1) {
    throw new Error("Broward: multiple property records found. Parcel selection is not supported yet; verify the property manually.");
  }
  const folio = candidates[0]?.folioNumber;
  if (typeof folio !== "string" || !/^\d{12}$/.test(folio)) throw new Error("Broward: search result has no valid folio.");
  const detail = await detailPromise;
  if (detail.error) throw new Error("Broward: parcel details did not load. Retry the search.");
  const records = detail.value?.parcelInfok__BackingField;
  if (!Array.isArray(records) || records.length !== 1 || records[0]?.folioNumber !== folio) {
    throw new Error("Broward: parcel response does not match the unique search result.");
  }
  const parsed = parseBrowardPA(records[0] as BrowardParcel);
  if (!parsed.street || normalizeBrowardStreet(parsed.street) !== normalizeBrowardStreet(address)) {
    throw new Error("Broward: selected parcel street does not match the requested physical address.");
  }
  const requestedZip = context.zip?.match(/^\d{5}/)?.[0];
  if (requestedZip && parsed.zip && parsed.zip !== requestedZip) throw new Error("Broward: property ZIP does not match the search address.");
  if (context.city && parsed.city && context.city.trim().replace(/\s+/g, " ").toUpperCase() !== parsed.city.toUpperCase()) {
    throw new Error("Broward: property city does not match the search address.");
  }
  await page.waitForFunction(expectedFolio => {
    const panel = document.querySelector("#parcelresult.active");
    return panel?.querySelector("#folioNumberId")?.textContent?.trim() === expectedFolio
      && !!panel.querySelector("#situsAddressId")?.textContent?.trim();
  }, folio, { timeout: 15000 });

  try {
    const sketchBuffer = await readSketch(page, folio);
    return { parsed, sketchBuffer, sketchWarning: undefined };
  } catch (error) {
    console.warn("Broward sketch retrieval failed", error);
    return { parsed, sketchBuffer: undefined, sketchWarning: "Property data found, but the Broward Building 1 sketch could not be retrieved." };
  }
}
