import type { Page, Request, Response } from "playwright";
import { AddressMismatchError, checkPropertyAddress } from "../address.js";
import { formatSaintLucieStreet, parseSaintLucieSearch, selectSaintLucieCandidate, parseSaintLucieRecord, parseSaintLucieBuilding, type SearchRecord } from "../parsers/saintLucie.js";

const SEARCH_URL = "https://apps.paslc.gov/property-search/real-estate/basic-site-address";
const API_ORIGIN = "https://api.paslc.gov";
const CARD_ORIGIN = "https://apps.paslc.gov";
const SEARCH_PATH = "/searchdata/api/propertylocation/realsimple/";
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PAGE_SIZE = 10, MAX_PAGES = 20;
interface SearchContext { city?: string; zip?: string }

const SEARCH_QUIET_MS = 600;
const ENTRY_PAUSE_MS = 150;

function searchRequestUrl(request: Request): URL | undefined {
  const url = new URL(request.url());
  return request.method() === "GET" && url.origin === API_ORIGIN &&
    url.pathname.startsWith(SEARCH_PATH) ? url : undefined;
}
function isSearchRequest(request: Request, address: string, pageNumber: number): boolean {
  const url = searchRequestUrl(request);
  return !!url && decodeURIComponent(url.pathname) === SEARCH_PATH + address &&
    url.searchParams.get("page") === String(pageNumber) && url.searchParams.get("pageSize") === String(PAGE_SIZE);
}
function isSearchResponse(response: Response, address: string, pageNumber: number): boolean {
  return isSearchRequest(response.request(), address, pageNumber);
}
function isCardResponse(response: Response, endpoint: "baserecordcard" | "building", id: number): boolean {
  const url = new URL(response.url());
  return response.request().method() === "GET" && url.origin === API_ORIGIN &&
    url.pathname === `/recordcarddata/api/re/${endpoint}/${id}`;
}
async function readJson(response: Response, stage: string) {
  if (!response.ok()) throw new Error(`St. Lucie: ${stage} returned HTTP ${response.status()}. ${response.status() === 403 || response.status() === 401 ? "County access was refused; use the public site manually." : "Retry later or verify manually."}`);
  if (!/^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(response.headers()["content-type"] ?? "")) throw new Error(`St. Lucie: ${stage} did not return JSON.`);
  return response.json();
}

// Inspect only the browser's own public requests. Do not retry denied requests,
// spoof request headers or substitute an out-of-browser API client.
export async function extractSaintLucieAssets(page: Page, address: string, context: SearchContext = {}) {
  const searchAddress = formatSaintLucieStreet(address);
  const deadline = Date.now() + 90000;
  const time = (max: number) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("St. Lucie: search exceeded its time budget. Verify manually.");
    return Math.min(max, left);
  };
  const browserContext = page.context();
  let stage = "open search page", documentStatus: number | undefined;
  let card: Page | undefined;
  const failures = new Set<string>();
  let startupDenied = false, pageErrors = 0;
  // Trace evidence: two empty page-1 searches started during startup.
  // The slower one finished AFTER the address-specific result and reset the grid.
  // Track the lifecycle of search requests on this page only; global networkidle
  // would be unreliable with analytics, maps, or other unrelated traffic.
  const pendingSearches = new Set<Request>();
  let completedSearch: Request | undefined;
  let latestSearchActivity = Date.now();
  const onSearchRequest = (request: Request) => {
    if (!searchRequestUrl(request)) return;
    pendingSearches.add(request);
    latestSearchActivity = Date.now();
  };
  const onSearchFinished = (request: Request) => {
    if (!pendingSearches.delete(request)) return;
    completedSearch = request;
    latestSearchActivity = Date.now();
  };
  const onSearchFailed = (request: Request) => {
    if (pendingSearches.delete(request)) latestSearchActivity = Date.now();
  };
  const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  const waitForSettledSearch = async (expected: string, number: number, max = 15000): Promise<Response> => {
    const end = Date.now() + time(max);
    while (Date.now() < end) {
      if (startupDenied) throw new Error("St. Lucie: county access was refused or rate limited. Verify on the public site manually.");
      if (completedSearch && !pendingSearches.size && Date.now() - latestSearchActivity >= SEARCH_QUIET_MS) {
        if (!isSearchRequest(completedSearch, expected, number)) {
          // An older/unfiltered request finished last. Never click an unrelated
          // result or return stale API data. A fresh user search can be tried.
          throw new Error("St. Lucie: the county results changed after the requested search. Retry the search or verify manually.");
        }
        const response = await completedSearch.response();
        if (!response) throw new Error("St. Lucie: no completed search response.");
        return response;
      }
      await sleep(Math.min(50, Math.max(1, end - Date.now())));
    }
    throw new Error("St. Lucie: search requests did not settle before the time limit. Verify manually.");
  };

  // Log only host, resource class, status; no query string, parcel, owners or address.
  const noteResponse = (r: Response) => {
    const u = new URL(r.url());
    if (["apps.paslc.gov", "api.paslc.gov", "data.paslc.gov"].includes(u.hostname) && r.status() >= 400) {
      const resource = r.request().resourceType();
      failures.add(`${u.hostname} ${resource} HTTP ${r.status()}`);
      if ([401, 403, 429].includes(r.status()) && ["document", "script", "xhr", "fetch"].includes(resource)) startupDenied = true;
    }
  };
  const noteFailed = (r: Request) => {
    const u = new URL(r.url());
    if (["apps.paslc.gov", "api.paslc.gov", "data.paslc.gov"].includes(u.hostname)) failures.add(`${u.hostname} ${r.resourceType()} request failed`);
  };
  const notePageError = () => { pageErrors++; };
  // Install before navigation, so both initial empty-address requests are tracked.
  page.on("request", onSearchRequest);
  page.on("requestfinished", onSearchFinished);
  page.on("requestfailed", onSearchFailed);
  page.on("pageerror", notePageError);
  browserContext.on("response", noteResponse);
  browserContext.on("requestfailed", noteFailed);
  try {
    const nav = await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded", timeout: time(25000) });
    documentStatus = nav?.status();
    if (!nav?.ok()) throw new Error(`St. Lucie: search page returned HTTP ${documentStatus ?? "unknown"}. Verify manually.`);
    if (page.url() !== SEARCH_URL) throw new Error("St. Lucie: unexpected search page redirect. Verify manually.");
    stage = "search UI hydration";
    const input = page.locator('#situsId');
    await input.waitFor({ state: "visible", timeout: time(30000) });
    const grid = page.locator("kendo-grid");
    // Match the visible pager range before using controls; prevents stale grid clicks.
    const waitForGrid = async (n: number, total: number) => {
      if (!total) return;
      const start = (n - 1) * PAGE_SIZE + 1, end = Math.min(n * PAGE_SIZE, total);
      const pattern = `^${start}\\s*-\\s*${end}\\s+of\\s+${total}\\s+items?$`;
      await grid.locator(".k-pager-info").filter({ hasText: new RegExp(pattern, "i") }).waitFor({ state: "visible", timeout: time(10000) });
    };
    await grid.waitFor({ state: "visible", timeout: time(15000) });
    if (startupDenied) throw new Error("St. Lucie: county access was refused during startup. Verify on the public site manually.");
    stage = "wait for initial unfiltered searches to settle";
    const initial = await waitForSettledSearch("", 1);
    // Check the initial HTTP response before submitting anything. The audited
    // page always loads its default list at startup; no user query is sent
    // until every pending startup search finishes and the list is quiet.
    const initialResults = parseSaintLucieSearch(await readJson(initial, stage));
    await waitForGrid(1, initialResults.total);
    // Complete the normal input interaction: fill, a short pause, Enter, Tab.
    // Listen before typing because the live grid can query on input alone.
    stage = "search submission and results page 1";
    const [response] = await Promise.all([
      page.waitForResponse(r => isSearchResponse(r, searchAddress, 1), { timeout: time(20000) }),
      (async () => {
        await input.fill(searchAddress, { timeout: time(5000) });
        await sleep(time(ENTRY_PAUSE_MS));
        await input.press("Enter", { timeout: time(5000) });
        await input.press("Tab", { timeout: time(5000) });
      })(),
    ]);
    if (!response.ok()) await readJson(response, stage);
    stage = "wait for filtered search requests to settle";
    const settled = await waitForSettledSearch(searchAddress, 1);
    const first = parseSaintLucieSearch(await readJson(settled, stage));
    const pages = Math.ceil(first.total / PAGE_SIZE);
    if (pages > MAX_PAGES) throw new Error("St. Lucie: too many search results. Enter a more specific street and unit.");
    if (first.data.length !== Math.min(first.total, PAGE_SIZE)) throw new Error("St. Lucie: incomplete first search page.");
    const rows: SearchRecord[] = [...first.data];
    const resultPages = [first];
    const changePage = async (direction: "next" | "previous", n: number) => {
      stage = `search results page ${n}`;
      const [r] = await Promise.all([
        page.waitForResponse(r => isSearchResponse(r, searchAddress, n), { timeout: time(15000) }),
        grid.getByRole("button", { name: `Go to the ${direction} page`, exact: true }).click({ timeout: time(5000) }),
      ]);
      if (!r.ok()) await readJson(r, stage);
      const settledPage = await waitForSettledSearch(searchAddress, n);
      const data = parseSaintLucieSearch(await readJson(settledPage, stage));
      if (data.total !== first.total || data.data.length !== Math.min(PAGE_SIZE, first.total - (n - 1) * PAGE_SIZE)) throw new Error("St. Lucie: search results changed during pagination. Retry.");
      await waitForGrid(n, first.total);
      return data;
    };
    stage = "wait for rendered search results";
    await waitForGrid(1, first.total);
    for (let n = 2; n <= pages; n++) {
      const next = await changePage("next", n);
      if (resultPages.some(previous => JSON.stringify(previous.data) === JSON.stringify(next.data))) throw new Error("St. Lucie: repeated search page. Verify manually.");
      rows.push(...next.data); resultPages.push(next);
    }
    const candidate = selectSaintLucieCandidate(rows, address);
    if (!candidate) throw new Error("St. Lucie: no exact physical street and unit match found. Verify the address.");
    const selectedPage = resultPages.findIndex(p => p.data.some(r => r.parcelId === candidate.parcelId && r.propertyId === candidate.propertyId)) + 1;
    for (let n = pages - 1; n >= selectedPage; n--) {
      const result = await changePage("previous", n);
      if (JSON.stringify(result.data) !== JSON.stringify(resultPages[n - 1].data)) throw new Error("St. Lucie: search results changed before selection. Retry.");
    }
    stage = "verify rendered results row";
    // The audit shows owner-specific duplicates. Only a visible row with BOTH
    // the exact parcel ID and expected physical street is eligible for a click.
    // Do not assume that the first rendered row belongs to the API response.
    const matching = grid.locator('tbody tr:visible').filter({ has: page.locator('td[data-kendo-grid-column-index="1"]').filter({ hasText: new RegExp(`^\\s*${candidate.parcelId}\\s*$`) }) });
    const matchingStreet = matching.filter({ has: page.locator('td[data-kendo-grid-column-index="3"]').filter({ hasText: new RegExp(`^\\s*${candidate.street.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}\\s*$`, "i") }) });
    const row = matchingStreet.first();
    await row.waitFor({ state: "visible", timeout: time(12000) });
    const parcelCell = row.locator('td[data-kendo-grid-column-index="1"]');
    const streetCell = row.locator('td[data-kendo-grid-column-index="3"]');
    if ((await parcelCell.innerText({ timeout: time(3000) })).trim() !== candidate.parcelId ||
        (await streetCell.innerText({ timeout: time(3000) })).trim().replace(/\s+/g, " ").toUpperCase() !== candidate.street.toUpperCase()) {
      throw new Error("St. Lucie: rendered row did not match the verified search result.");
    }
    const button = row.getByRole("button", { name: "Record Card", exact: true });
    stage = "wait for Record Card button";
    await button.waitFor({ state: "visible", timeout: time(8000) });
    // Check again just before opening the card; exact-row locators and the
    // card's own parcel/address validation remain the final safety checks.
    if (startupDenied || pendingSearches.size || !completedSearch ||
        !isSearchRequest(completedSearch, searchAddress, selectedPage) ||
        Date.now() - latestSearchActivity < SEARCH_QUIET_MS ||
        (await input.inputValue({ timeout: time(3000) })).trim().toUpperCase() !== searchAddress) {
      throw new Error("St. Lucie: the search grid changed before Record Card selection. Retry or verify manually.");
    }
    // Arm both listeners before the click. Attach handlers immediately, so a
    // failed click or wrong popup cannot leave an unhandled rejection.
    const popupWait = page.waitForEvent("popup", { timeout: time(15000) })
      .then(p => { card = p; return { value: p }; }, error => ({ error }));
    const baseWait = browserContext.waitForEvent("response", { predicate: r => isCardResponse(r, "baserecordcard", candidate.propertyId), timeout: time(25000) })
      .then(value => ({ value }), error => ({ error }));
    stage = "click verified Record Card button";
    await button.click({ timeout: time(8000) });
    stage = "wait for Record Card window";
    const popupResult = await popupWait;
    if ("error" in popupResult) throw popupResult.error;
    const popup = popupResult.value;
    stage = "verify Record Card window URL";
    const expectedUrl = `${CARD_ORIGIN}/rerecordcard/${candidate.propertyId}`;
    if (popup.url() !== expectedUrl && popup.url() !== "about:blank") throw new Error("St. Lucie: unexpected record card popup URL.");
    await popup.waitForURL(expectedUrl, { waitUntil: "commit", timeout: time(10000) });
    if (popup.url() !== expectedUrl) throw new Error("St. Lucie: unexpected record card popup URL.");
    stage = "wait for selected Record Card data";
    const baseResult = await baseWait;
    if ("error" in baseResult) throw baseResult.error;
    const base = baseResult.value;
    if (base.frame().page() !== popup) throw new Error("St. Lucie: record card response did not come from the selected window.");
    stage = "validate selected Record Card data";
    const parsed = parseSaintLucieRecord(await readJson(base, "Record Card"), candidate, context.city);
    const correction = checkPropertyAddress({ street: address, ...context }, parsed);
    if (correction) throw new AddressMismatchError(correction);
    // Only after validation request the Buildings tab. Sketch is optional.
    try {
      stage = "Buildings tab";
      const buildingLink = popup.locator("#navbarBuilding a");
      const toggle = popup.locator('button[aria-controls="navbarSupportedContent"]');
      // Wait for the nav to render; if collapsed, open it via the actual toggle.
      await buildingLink.waitFor({ state: "attached", timeout: time(10000) });
      if (!(await buildingLink.isVisible()) && await toggle.isVisible()) await toggle.click({ timeout: time(5000) });
      const [buildingResponse] = await Promise.all([
        popup.waitForResponse(r => isCardResponse(r, "building", candidate.propertyId), { timeout: time(15000) }),
        buildingLink.click({ timeout: time(5000) }),
      ]);
      const building = parseSaintLucieBuilding(await readJson(buildingResponse, "Buildings"), candidate.propertyId);
      parsed.yearBuilt = building.yearBuilt;
      if (!building.sketchUrl) return { parsed, sketchBuffer: undefined, sketchWarning: "St. Lucie Building 1 sketch was not available." };
      stage = "Building 1 sketch";
      // The audit shows the original sketch hyperlink opens a third Chromium window.
      // Use the actual UI, not a standalone API or cross-origin canvas on the card.
      const sketchLink = popup.locator('#building-info a').filter({ has: popup.locator('img[alt="Property sketch"]') });
      const exact = sketchLink.and(popup.locator(`a[href="${building.sketchUrl}"]`));
      let sketch: Page | undefined;
      try {
        const [imagePage] = await Promise.all([
          popup.waitForEvent("popup", { timeout: time(15000) }).then(p => { sketch = p; return p; }),
          exact.click({ timeout: time(8000) }),
        ]);
        await imagePage.waitForURL(building.sketchUrl, { waitUntil: "domcontentloaded", timeout: time(12000) });
        await imagePage.waitForFunction(src => [...document.images].some(i => i.src === src && i.complete && i.naturalWidth > 0 && i.naturalHeight > 0), building.sketchUrl, { timeout: time(10000) });
        const encoded = await imagePage.locator(`img[src="${building.sketchUrl}"]`).evaluate(element => {
          const img = element as HTMLImageElement;
          if (img.naturalWidth * img.naturalHeight > 12_000_000) throw new Error("Sketch dimensions exceed limit.");
          const canvas = document.createElement("canvas"); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
          const ctx = canvas.getContext("2d"); if (!ctx) throw new Error("Sketch canvas unavailable.");
          ctx.drawImage(img, 0, 0); return canvas.toDataURL("image/png");
        }, undefined, { timeout: time(5000) });
        if (!encoded.startsWith("data:image/png;base64,")) throw new Error("Sketch conversion failed.");
        const sketchBuffer = Buffer.from(encoded.slice("data:image/png;base64,".length), "base64");
        if (sketchBuffer.length > 10 * 1024 * 1024 || !sketchBuffer.subarray(0, 8).equals(PNG)) throw new Error("Invalid or oversized sketch PNG.");
        return { parsed, sketchBuffer, sketchWarning: undefined };
      } finally { if (sketch) await sketch.close().catch(() => undefined); }
    } catch (error) {
      console.warn(`St. Lucie: ${stage} incomplete (${error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unavailable"}); ${[...failures].join("; ") || "no HTTP failure observed"}`);
      return { parsed, sketchBuffer: undefined, sketchWarning: "Property data found, but St. Lucie Building 1 details or sketch could not be retrieved." };
    }
  } catch (error) {
    if (error instanceof AddressMismatchError) throw error;
    const details = `stage: ${stage}; document HTTP ${documentStatus ?? "unknown"}; script errors ${pageErrors}; ${[...failures].join("; ") || "no county HTTP error observed"}`;
    console.warn(`St. Lucie: ${details}`);
    if (error instanceof Error && error.message.startsWith("St. Lucie:")) throw error;
    throw new Error(`St. Lucie: ${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "browser workflow failed"} (${details}). Verify on the county website.`);
  } finally {
    page.off("request", onSearchRequest);
    page.off("requestfinished", onSearchFinished);
    page.off("requestfailed", onSearchFailed);
    page.off("pageerror", notePageError);
    browserContext.off("response", noteResponse);
    browserContext.off("requestfailed", noteFailed);
    if (card) await card.close().catch(() => undefined);
  }
}
