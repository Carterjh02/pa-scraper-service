import type { Page } from "playwright";
import { AddressMismatchError, checkPropertyAddress, formatSearchAddress, sameStreet } from "../address.js";
import { parsePalmBeachPA } from "../parsers/palmBeach.js";

type SearchContext = { city?: string; zip?: string };


// The captured parcel contains duplicate image elements for each building.
// Use the original Building 1 PNG, not a screenshot or the site logo.
async function readDetails(page: Page, address: string, context: SearchContext) {
  await page.waitForSelector("#MainContent_lblLocation", { timeout: 30000 });
  const actual = await page.locator("#MainContent_lblLocation").innerText();
  if (!sameStreet(actual, address)) throw new Error("Palm Beach: selected parcel street or unit does not match the search address");
  const parsed = parsePalmBeachPA(await page.content());
  const correction = checkPropertyAddress({ street: address, ...context }, parsed);
  if (correction) throw new AddressMismatchError(correction);
  try {
    const image = page.locator('img[src*="/Property/GetBuildingSketch"][alt="Building 1 Layout"]').first();
    if (!(await image.count())) return { parsed, sketchWarning: "No Building 1 sketch was listed for this parcel." };
    const src = await image.getAttribute("src");
    if (!src) throw new Error("Sketch source is missing");
    const url = new URL(src, page.url());
    const parcel = new URL(page.url()).searchParams.get("parcelId")?.replace(/\D/g, "");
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

/* ---------------------------------------------------------
   PALM BEACH — CLASSIC LOGIC (MATCHES OLD NEXT.JS SCRAPER)
--------------------------------------------------------- */

export async function extractPalmBeachAssets(page: Page, address: string, context: SearchContext = {}) {
  const normalized = formatSearchAddress(address);

  /* ---------------------------------------------------------
     1. LOAD SEARCH PAGE
  --------------------------------------------------------- */
  await page.goto("https://pbcpao.gov/index.htm", {
    waitUntil: "networkidle",
  });

  await page.waitForSelector("#realsrchVal", { timeout: 15000 });
  await page.fill("#realsrchVal", normalized);

  await Promise.all([
    page.waitForNavigation({ waitUntil: "networkidle" }),
    page.keyboard.press("Enter"),
  ]);

  /* ---------------------------------------------------------
     2. TABLE OR DIRECT DETAILS?
  --------------------------------------------------------- */
  const tableExists = await page.$("#searchGrid");

  if (!tableExists) {
    const detailsExists = await page.$("#MainContent_lblLocation");

    if (detailsExists) {
      return readDetails(page, address, context);
    }

    throw new Error("Palm Beach: searchGrid table not found");
  }

  /* ---------------------------------------------------------
     3. TABLE EXISTS → EXACT ADDRESS MATCH WITH PAGINATION
  --------------------------------------------------------- */
  await page.waitForFunction(
    () => {
      const table = document.querySelector("#searchGrid");
      return table && table.querySelectorAll("tbody tr").length > 0;
    },
    undefined, { timeout: 30000 }
  );

  async function findParcelAcrossPages(): Promise<string | null> {
    // Reuse the existing grid selectors, but require an exact street/unit and
    // a unique parcel. Never choose the first prefix match in a condominium.
    const matches = new Set<string>();
    const seenPages = new Set<string>();
    const deadline = Date.now() + 30_000;
    for (let pageIndex = 1; pageIndex <= 100 && Date.now() < deadline; pageIndex++) {
      const rows = await page.locator("#searchGrid tbody tr").evaluateAll(elements =>
        elements.map(row => ({ street: (row.querySelector("td:nth-child(3)") as HTMLElement | null)?.innerText.trim() ?? "",
          parcel: (row.querySelector("td:nth-child(5)") as HTMLElement | null)?.innerText.trim() ?? "" })));
      const signature = JSON.stringify(rows);
      if (seenPages.has(signature)) throw new Error("Palm Beach: pagination did not advance; verify the parcel manually.");
      seenPages.add(signature);
      for (const row of rows) {
        if (sameStreet(row.street, address)) {
          const id = row.parcel.replace(/[-\s]/g, "");
          if (!/^\d{17}$/.test(id)) throw new Error("Palm Beach: matching result has an invalid parcel number.");
          matches.add(id);
          if (matches.size > 1) throw new Error("Palm Beach: multiple matching parcels; verify the property manually.");
        }
      }
      const next = page.locator("a.paginate_button.next:not(.disabled)").first();
      if (!(await next.count())) return matches.values().next().value ?? null;
      await next.click({ timeout: 5000 });
      await page.waitForFunction(previous => {
        const current = Array.from(document.querySelectorAll("#searchGrid tbody tr")).map(row => ({
          street: (row.querySelector("td:nth-child(3)") as HTMLElement | null)?.innerText.trim() ?? "",
          parcel: (row.querySelector("td:nth-child(5)") as HTMLElement | null)?.innerText.trim() ?? "" }));
        return current.length > 0 && JSON.stringify(current) !== previous;
      }, signature, { timeout: 5000 });
    }
    throw new Error("Palm Beach: results exceeded the safe pagination limit; verify the parcel manually.");
  }

  const parcelId = await findParcelAcrossPages();

  if (!parcelId) {
    throw new Error("Palm Beach: No matching address found after pagination");
  }

  /* ---------------------------------------------------------
     4. LOAD DETAILS PAGE
  --------------------------------------------------------- */
  const detailsUrl = `https://pbcpao.gov/Property/Details?parcelId=${encodeURIComponent(parcelId.replace(/\D/g, ""))}`;
  await page.goto(detailsUrl, { waitUntil: "networkidle" });

  return readDetails(page, address, context);
}
