import { normalizeStreet, parseStreetAddress, sameStreet } from "../address.js";
import { isBrowardFolio, type BrowardParcel } from "./broward.js";

export function formatBrowardSearchAddress(address: string): string {
  const { street, unit } = parseStreetAddress(address);
  // The new UI suggestions omit street ordinals and use #117 rather than # 117.
  const base = normalizeStreet(street);
  return unit ? `${base} #${unit}` : base;
}

export interface BrowardCandidate { folioNumber: string; siteAddress1: string }
export interface BrowardSearchPage { pageNum: number; pageSize: number; total: number; items: BrowardCandidate[] }

export function readBrowardSearchPage(payload: unknown, expectedPage: number): BrowardSearchPage {
  const p = payload as BrowardSearchPage;
  if (!p || p.pageNum !== expectedPage || !Number.isSafeInteger(p.pageSize) || p.pageSize < 1 ||
      !Number.isSafeInteger(p.total) || p.total < 0 || !Array.isArray(p.items) ||
      p.items.length !== Math.min(p.pageSize, Math.max(0, p.total - (p.pageNum - 1) * p.pageSize)) ||
      p.items.some(item => !item || !isBrowardFolio(item.folioNumber) || typeof item.siteAddress1 !== "string")) {
    throw new Error("Broward: unexpected property search response or incomplete results page.");
  }
  return p;
}

export function selectBrowardParcel(pages: BrowardSearchPage[], address: string): { folio: string; pageNum: number } {
  const first = pages[0];
  if (!first || first.total === 0) throw new Error("Broward: no property records found. Check the street address.");
  if (pages.length !== Math.ceil(first.total / first.pageSize) || pages.some((p, i) =>
      p.pageNum !== i + 1 || p.total !== first.total || p.pageSize !== first.pageSize)) {
    throw new Error("Broward: incomplete or changing search results. Verify the property manually.");
  }
  const matches = new Map<string, number>();
  for (const page of pages) for (const item of page.items) {
    if (sameStreet(address, item.siteAddress1) && !matches.has(item.folioNumber)) matches.set(item.folioNumber, page.pageNum);
  }
  if (matches.size !== 1) {
    throw new Error(matches.size > 1
      ? "Broward: multiple matching parcels found. Verify the property manually."
      : "Broward: no exact street and unit match. Check the address and apartment number.");
  }
  const [folio, pageNum] = [...matches.entries()][0];
  return { folio, pageNum };
}

export function readBrowardParcel(payload: unknown, folio: string): BrowardParcel {
  const parcel = (payload as { parcelDetails?: BrowardParcel } | null)?.parcelDetails;
  if (!parcel || !isBrowardFolio(folio) || parcel.folioNumber !== folio) {
    throw new Error("Broward: parcel response does not match the selected search result.");
  }
  return parcel;
}
