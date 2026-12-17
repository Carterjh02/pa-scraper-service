import { extractMartinAssets } from "./counties/martin.js";
import { extractBrowardAssets } from "./counties/broward.js";
import { extractPalmBeachAssets } from "./counties/palmBeach.js";
import { extractSaintLucieAssets } from "./counties/saintLucie.js";
import { extractMiamiDadeAssets } from "./counties/miamiDade.js";
import { extractSeminoleAssets } from "./counties/seminole.js";

import { parsePAData } from "./parsers/index.js";
import { formatSearchAddress } from "./address.js";

/**
 * Unified county extraction + parsing pipeline.
 * Returns parsed fields and optional sketch bytes for server-side storage.
 */
export async function extractCountyAssets(page, county, address, searchContext?: { city?: string; zip?: string }) {
  let html;
  // The remaining county adapters retain their existing lower-case search convention.
  const legacyAddress = formatSearchAddress(address).toLowerCase();

  switch (county.toLowerCase()) {
    case "broward":
      return extractBrowardAssets(page, address, searchContext);

    case "palmbeach":
      return extractPalmBeachAssets(page, address, searchContext);

    case "martin":
      return extractMartinAssets(page, address, searchContext);

    case "saintlucie":
      ({ html } = await extractSaintLucieAssets(page, legacyAddress));
      break;

    case "miamidade":
      ({ html } = await extractMiamiDadeAssets(page, legacyAddress));
      break;

    case "seminole":
      ({ html } = await extractSeminoleAssets(page, legacyAddress));
      break;

    default:
      throw new Error(`County not supported: ${county}`);
  }

  if (!html || html.length < 20) {
    throw new Error(`Failed to extract HTML for county ${county}`);
  }

  // Parse HTML into structured PA data
  const parsed = parsePAData(county.toLowerCase(), html);

  return { parsed, sketchBuffer: undefined, sketchWarning: undefined };
}
