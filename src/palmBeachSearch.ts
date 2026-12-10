import { formatSearchAddress, parseStreetAddress, sameStreet } from "./address.js";

export const PALM_BEACH_ORIGIN = "https://pbcpao.gov";
export const NO_RESULTS = /No Results matched your search criteria\.?/i;
export const CONFIDENTIAL_RECORD = /\bCONFIDENTIAL\s+RECORD\s+PER\s+FS\s*[-–]?\s*119\.071\b/i;

// The audit verifies Palm Beach's bare letter-unit syntax (DR D). Keep the
// existing numeric-unit search format until those searches have been audited.
export function formatPalmBeachSearchAddress(address: string): string {
  const { street, unit } = parseStreetAddress(address);
  if (unit && /^[A-Z]$/.test(unit) && sameStreet(`${street} ${unit}`, address)) {
    return `${street} ${unit}`;
  }
  return formatSearchAddress(address);
}

export function isPalmBeachPublicUrl(value: string, status: "confidential" | "not_found"): boolean {
  try {
    const url = new URL(value);
    if (url.origin !== PALM_BEACH_ORIGIN || url.username || url.password || url.hash) return false;
    const keys: string[] = [];
    url.searchParams.forEach((_value, key) => keys.push(key));
    if (status === "confidential") {
      return url.pathname === "/Property/Details" && keys.length === 1 &&
        /^([0-9]{17}|R[0-9]+)$/i.test(url.searchParams.get("parcelId") ?? "");
    }
    return url.pathname === "/MasterSearch/SearchResults" && keys.length === 2 &&
      url.searchParams.get("propertyType") === "RE" && !!url.searchParams.get("searchvalue");
  } catch { return false; }
}

export class PalmBeachSearchNotice extends Error {
  constructor(public readonly status: "confidential" | "not_found", public readonly propertyUrl: string) {
    super(status === "confidential" ? "Property information is confidential." : "No matching property was found.");
    this.name = "PalmBeachSearchNotice";
    if (!isPalmBeachPublicUrl(propertyUrl, status)) throw new Error("Unexpected Palm Beach public page URL.");
  }
}

export type GridRow = { street: string; parcel: string; municipalityAndZip: string };
export type GridMatch = { parcel: string; zip?: string };

/** Rows are owner records, not necessarily distinct parcels. */
export function collectGridMatches(rows: GridRow[], address: string, matches: Map<string, GridMatch>): void {
  for (const row of rows) {
    if (!sameStreet(row.street, address)) continue;
    const parcel = row.parcel.replace(/[-\s]/g, "");
    if (!/^\d{17}$/.test(parcel)) throw new Error("Palm Beach: matching result has an invalid parcel number.");
    const zip = row.municipalityAndZip.match(/\b(\d{5})\s*$/)?.[1];
    const existing = matches.get(parcel);
    if (existing?.zip && zip && existing.zip !== zip) {
      throw new Error("Palm Beach: conflicting physical ZIP codes for the selected parcel. Verify manually.");
    }
    matches.set(parcel, { parcel, zip: existing?.zip ?? zip });
    if (matches.size > 1) throw new Error("Palm Beach: multiple matching parcels; verify the property manually.");
  }
}

/** Match only the publicly displayed street in an autocomplete label. */
export function matchesPublicSuggestion(label: string, address: string): boolean {
  const comma = label.indexOf(",");
  return comma > 0 && sameStreet(label.slice(0, comma), address);
}
