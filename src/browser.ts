import { chromium, type Browser } from "playwright";

/**
 * The Docker image enables the normal headed browser for St. Lucie only.
 * Local development stays headless unless explicitly enabled. This is a fixed
 * launch setting, not a retry/fallback for an access refusal. All counties
 * keep the same independent Chromium process and context per search.
 */
export function getPABrowserOptions(county: string, headed?: boolean, env = process.env) {
  const saintLucie = county.toLowerCase() === "saintlucie";
  const useHeaded = headed ?? (saintLucie && env.PA_SAINT_LUCIE_HEADED === "true");
  return { headless: !useHeaded, ...(saintLucie ? { channel: "chromium" } : {}) };
}

export function launchPABrowser(county: string, headed?: boolean) {
  const options = getPABrowserOptions(county, headed);
  if (county.toLowerCase() === "saintlucie") {
    console.log(`[PA Browser] St. Lucie: ${options.headless ? "headless" : "headed"} Chromium`);
  }
  return chromium.launch(options);
}

export async function newPAPage(browser: Browser, county: string) {
  const context = await browser.newContext(county.toLowerCase() === "saintlucie" ? { viewport: { width: 1440, height: 1000 } } : {});
  return context.newPage();
}
