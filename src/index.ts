import express from "express";
import cors from "cors";
import { chromium } from "playwright";
import { createClient } from "@supabase/supabase-js";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { extractCountyAssets } from "./helpers.js";
import { AddressMismatchError } from "./address.js";
import { PalmBeachSearchNotice } from "./palmBeachSearch.js";

const app = express();
app.use(cors());
app.use(express.json({ limit: "32kb" }));

app.post("/pa-search", async (req, res) => {
  const secret = process.env.PA_SCRAPER_SECRET;
  if (!secret) return res.status(503).json({ error: "Scraper authentication is not configured" });
  const provided = Buffer.from(req.get("x-pa-secret") || "");
  const expected = Buffer.from(secret);
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return res.status(401).json({ error: "Unauthorized" });
  const { county, address, city, zip, jobId, companyCode, jobNumber } = req.body ?? {};
  if (typeof county !== "string" || typeof address !== "string" || !address.trim() || address.length > 300 ||
      typeof jobId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(jobId) ||
      typeof companyCode !== "string" || !/^[a-zA-Z0-9_-]+$/.test(companyCode) ||
      !Number.isSafeInteger(jobNumber) || jobNumber < 1) return res.status(400).json({ error: "Invalid search or job context" });
  const requestId = randomUUID();
  try {
    // Keep a dedicated Chromium process per request. Release it before storage/network response work.
    const { parsed, sketchBuffer, sketchWarning } = await (async () => {
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({ headless: true });
        // Use an explicit context: Martin and St. Lucie open additional pages.
        // browser.newPage() creates a single-page owned context instead.
        const browserContext = await browser.newContext();
        const page = await browserContext.newPage();
        return await extractCountyAssets(page, county, address, {
          city: typeof city === "string" ? city : undefined,
          zip: typeof zip === "string" ? zip : undefined,
        });
      } finally {
        if (browser) {
          try {
            await browser.close();
            console.log(`[PA ${requestId}] Browser closed`);
          } catch (error) {
            console.error(`[PA ${requestId}] Browser close failed`, error);
          }
        }
      }
    })();
    if (!parsed || !Object.keys(parsed).length) throw new Error("No property data found");
    if (sketchWarning) parsed.sketchWarning = sketchWarning;
    if (sketchBuffer) {
      try {
        const url = process.env.SUPABASE_URL;
        const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!url || !key) throw new Error("Supabase storage credentials missing");
        const storage = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
        const sketchPath = `${companyCode}/jobs/${jobNumber}/pa-sketch-${randomUUID()}.png`;
        const { error } = await storage.storage.from("companies").upload(sketchPath, sketchBuffer, { contentType: "image/png", upsert: false });
        if (error) throw error;
        parsed.sketchPath = sketchPath;
      } catch (error) {
        console.error(`[PA ${requestId}] Sketch storage failed`, error);
        parsed.sketchWarning = "Property data found, but sketch storage failed.";
      }
    }
    return res.json({ status: "success", county, jobId, jobNumber, companyCode, parsed });
  } catch (error) {
    if (error instanceof PalmBeachSearchNotice) {
      // Expected public-search outcomes. Browser cleanup has already run; no sketch upload.
      return res.json({ status: error.status, propertyUrl: error.propertyUrl, county, jobId, jobNumber, companyCode });
    }
    if (error instanceof AddressMismatchError) {
      // The dedicated browser has already been closed by the inner finally.
      // No sketch upload or parsed payload accompanies this recoverable outcome.
      return res.json({ county, jobId, jobNumber, companyCode, ...error.correction });
    }
    console.error(`[PA ${requestId}] PA search failed`, error);
    return res.status(500).json({ error: error instanceof Error ? error.message : "Property search failed" });
  }
});
app.listen(3000, () => console.log("PA Scraper Service running on port 3000"));
