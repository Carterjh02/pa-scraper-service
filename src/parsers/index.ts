import { parsePalmBeachPA } from "./palmBeach.js";
import { parseMiamiDadePA } from "./miamiDade.js";
import { parseSeminolePA } from "./seminole.js";

export function parsePAData(county, html) {
  switch (county.toLowerCase()) {
    case "palmbeach":
      return parsePalmBeachPA(html);

    case "broward":
      throw new Error("Broward parsing requires the structured parcel response, handled by the Broward scraper.");

    case "miamidade":
      return parseMiamiDadePA(html);

    case "saintlucie":
    case "martin":
      throw new Error("Structured county parsing is handled by its county adapter.");

    case "seminole":
      return parseSeminolePA(html);

    default:
      console.log("❌ No parser found for county:", county);
      return {};
  }
}
