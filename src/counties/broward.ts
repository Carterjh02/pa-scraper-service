import type { Page, Response } from "playwright";
import { parseBrowardPA } from "../parsers/broward.js";
import { formatBrowardSearchAddress, readBrowardSearchPage, selectBrowardParcel, readBrowardParcel } from "../parsers/browardSearch.js";
import { AddressMismatchError, checkPropertyAddress } from "../address.js";

const ORIGIN = "https://web.bcpa.net";
const SEARCH_URL = `${ORIGIN}/bcpaclient/Record-Search`;
const SERVICE_PATH = "/bcpaclient/api/v1/PropertySearch/";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PAGES = 20; // Fail safely on excessively broad searches; not a concurrency limit.

interface SearchContext { city?: string; zip?: string }

function isServiceResponse(response: Response, endpoint: string): boolean {
  const url = new URL(response.url());
  return url.origin === ORIGIN && url.pathname.toLowerCase() === `${SERVICE_PATH}${endpoint}`.toLowerCase()
    && response.request().method() === "GET" && ["xhr", "fetch"].includes(response.request().resourceType());
}

async function readServiceResponse(response: Response): Promise<unknown> {
  if (!response.ok()) throw new Error(`Broward service returned HTTP ${response.status()}.`);
  return response.json();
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
  if (body.match(/\bSketch:\s*([A-Z0-9]{12})\b/i)?.[1]?.toUpperCase() !== folio || !/\bBuilding:\s*1\s+of\s+\d+\b/i.test(body)) {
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
  const searchValue = formatBrowardSearchAddress(address);
  const input = page.locator('bcpa-search-autocomplete input[role="combobox"]');
  await input.waitFor({ state: "visible", timeout: 15000 });
  await input.fill(searchValue);

  // Record detail responses before submitting: single results automatically open
  // the parcel and can finish loading before the search JSON is parsed.
  const detailResponses = new Map<string, Response>();
  const captureDetail = (response: Response) => {
    if (isServiceResponse(response, "PropertyInfo")) {
      const folio = new URL(response.url()).searchParams.get("folioNumber");
      if (folio) detailResponses.set(folio, response);
    }
  };
  page.on("response", captureDetail);
  const searchResponseFor = (response: Response, expectedPage: number) => {
    if (!isServiceResponse(response, "Search")) return false;
    const params = new URL(response.url()).searchParams;
    return params.get("value")?.trim().toUpperCase() === searchValue.toUpperCase()
      && params.get("pageNumber") === String(expectedPage);
  };
  try {
    const [response] = await Promise.all([
      page.waitForResponse(r => searchResponseFor(r, 1), { timeout: 30000 }),
      page.locator('bcpa-search-autocomplete button[aria-label="Submit Search"]').click({ timeout: 15000 }),
    ]);
    const first = readBrowardSearchPage(await readServiceResponse(response), 1);
    if (!first.total) throw new Error("Broward: no property records found. Check the street address.");
    const totalPages = Math.ceil(first.total / first.pageSize);
    if (totalPages > MAX_PAGES) throw new Error("Broward: too many results. Enter the complete street and apartment number.");
    const pages = [first];

    // The new site uses Angular Material paginators, with one above and one
    // below the table. Use the first visible paginator; verify each API page.
    const changePage = async (direction: "Next" | "Previous", expectedPage: number) => {
      const button = page.locator(`bcpa-property-table mat-paginator button[aria-label="${direction} page"]:visible`).first();
      const [next] = await Promise.all([
        page.waitForResponse(r => searchResponseFor(r, expectedPage), { timeout: 30000 }),
        button.click({ timeout: 15000 }),
      ]);
      const result = readBrowardSearchPage(await readServiceResponse(next), expectedPage);
      if (result.total !== first.total || result.pageSize !== first.pageSize) {
        throw new Error("Broward: search results changed during pagination. Retry the search.");
      }
      // Wait for the grid to render this page before clicking another control.
      if (result.items.length) {
        await page.getByRole("link", { name: `Open parcel details tab for folio number ${result.items[0].folioNumber}`, exact: true })
          .waitFor({ state: "visible", timeout: 15000 });
      }
      return result;
    };
    for (let n = 2; n <= totalPages; n++) pages.push(await changePage("Next", n));
    const selected = selectBrowardParcel(pages, address);
    const folio = selected.folio;

    if (first.total > 1) {
      // Scan all result pages before selecting to rule out ambiguous parcels.
      for (let n = totalPages - 1; n >= selected.pageNum; n--) {
        const returned = await changePage("Previous", n);
        const original = pages[n - 1];
        if (returned.items.map(i => `${i.folioNumber}|${i.siteAddress1}`).join("\n") !==
            original.items.map(i => `${i.folioNumber}|${i.siteAddress1}`).join("\n")) {
          throw new Error("Broward: search results changed before parcel selection. Retry the search.");
        }
      }
      const link = page.getByRole("link", { name: `Open parcel details tab for folio number ${folio}`, exact: true });
      if (await link.count() !== 1) throw new Error("Broward: matching parcel link is missing or ambiguous.");
      const href = await link.getAttribute("href");
      const target = href ? new URL(href, page.url()) : null;
      if (!target || target.origin !== ORIGIN || target.pathname.toLowerCase() !== "/bcpaclient/record-search" || target.searchParams.get("folio") !== folio) {
        throw new Error("Broward: unexpected parcel link.");
      }
      await link.click({ timeout: 15000 });
    }
    const detailResponse = detailResponses.get(folio) ?? await page.waitForResponse(r =>
      isServiceResponse(r, "PropertyInfo") && new URL(r.url()).searchParams.get("folioNumber") === folio,
      { timeout: 30000 });
    const parsed = parseBrowardPA(readBrowardParcel(await readServiceResponse(detailResponse), folio));
    const correction = checkPropertyAddress({ street: address, ...context }, parsed);
    if (correction) throw new AddressMismatchError(correction);
    await page.waitForFunction(expectedFolio => {
      const heading = document.querySelector("bcpa-property-parcel h1");
      return heading?.textContent?.trim() === `Property Parcel Details for ${expectedFolio}`
        && new URL(location.href).searchParams.get("folio") === expectedFolio;
    }, folio, { timeout: 15000 });

    try {
      // The audit confirms the legacy sketch endpoint still serves the original JPEG.
      const sketchBuffer = await readSketch(page, folio);
      return { parsed, sketchBuffer, sketchWarning: undefined };
    } catch (error) {
      console.warn("Broward sketch retrieval failed", error);
      return { parsed, sketchBuffer: undefined, sketchWarning: "Property data found, but the Broward Building 1 sketch could not be retrieved." };
    }
  } finally {
    page.off("response", captureDetail);
  }
}
