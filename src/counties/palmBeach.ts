import type { Page } from "playwright";

// The captured parcel contains duplicate image elements for each building.
// Use the original Building 1 PNG, not a screenshot or the site logo.
async function readDetails(page: Page, normalized: string) {
  await page.waitForSelector("#MainContent_lblLocation", { timeout: 30000 });
  const actual = normalizePalmBeachAddress(await page.locator("#MainContent_lblLocation").innerText());
  if (actual !== normalized) throw new Error("Palm Beach: selected parcel street does not match the search address");
  const html = await page.content();
  try {
    const image = page.locator('img[src*="/Property/GetBuildingSketch"][alt="Building 1 Layout"]').first();
    if (!(await image.count())) return { html, sketchWarning: "No Building 1 sketch was listed for this parcel." };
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
      return { html, sketchBuffer };
    } finally { await response.dispose(); }
  } catch (error) {
    console.warn("Palm Beach sketch extraction failed", error);
    return { html, sketchWarning: "Property data found, but Building 1 sketch could not be retrieved." };
  }
}

/* ---------------------------------------------------------
   PALM BEACH — CLASSIC LOGIC (MATCHES OLD NEXT.JS SCRAPER)
--------------------------------------------------------- */

function normalizePalmBeachAddress(address: string) {
  return address
    .toUpperCase()
    .replace(/\bDRIVE\b/g, "DR")
    .replace(/\bSTREET\b/g, "ST")
    .replace(/\bROAD\b/g, "RD")
    .replace(/\bAVENUE\b/g, "AVE")
    .replace(/\bBOULEVARD\b/g, "BLVD")
    .replace(/\bCOURT\b/g, "CT")
    .replace(/\bLANE\b/g, "LN")
    .replace(/\bTERRACE\b/g, "TER")
    .replace(/\bPLACE\b/g, "PL")
    .replace(/\bCIRCLE\b/g, "CIR")
    .trim();
}

export async function extractPalmBeachAssets(page: Page, address: string) {
  const normalized = normalizePalmBeachAddress(address);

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
      return readDetails(page, normalized);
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
    let pageIndex = 1;

    while (pageIndex <= 100) {
      const rows = await page.$$("#searchGrid tbody tr");

      for (const row of rows) {
        const locationCell = await row.$("td:nth-child(3)");
        const locationText =
          (await locationCell?.innerText())?.trim().toUpperCase() ?? "";

        const candidate = normalizePalmBeachAddress(locationText);
        if (candidate === normalized || candidate.startsWith(normalized + " ")) {
          const parcelCell = await row.$("td:nth-child(5)");
          const parcelText = (await parcelCell?.innerText())?.trim() ?? null;
          return parcelText;
        }
      }

      const nextButton = await page.$("a.paginate_button.next:not(.disabled)");
      if (!nextButton) return null;

      await nextButton.click();
      await page.waitForTimeout(1500);

      pageIndex++;
    }
    return null;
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

  return readDetails(page, normalized);
}
