import type { ParsedPAData } from "../types.js";
import { formatSearchAddress, sameStreet, zip5 } from "../address.js";

const text = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
export const SAINT_LUCIE_PARCEL = /^\d{4}-\d{3}-\d{4}-\d{3}-\d$/;
export const formatSaintLucieStreet = formatSearchAddress;

export interface SaintLucieCandidate { propertyId: number; parcelId: string; street: string }
export interface SearchRecord { propertyId?: unknown; parcelId?: unknown; formattedLocation?: unknown }
export interface SearchResult { data: SearchRecord[]; total: number }
export function parseSaintLucieSearch(value: unknown): SearchResult {
  const result = value as SearchResult & { errors?: unknown };
  if (!result || result.errors || !Array.isArray(result.data) || !Number.isSafeInteger(result.total) || result.total < 0 || result.data.length > result.total) {
    throw new Error("St. Lucie: unexpected address search response.");
  }
  return result;
}
export function selectSaintLucieCandidate(rows: SearchRecord[], requested: string): SaintLucieCandidate | undefined {
  const matches = new Map<string, SaintLucieCandidate>();
  for (const row of rows) {
    if (!row || typeof row !== "object") throw new Error("St. Lucie: invalid search row.");
    const street = text(row.formattedLocation);
    if (!sameStreet(street, requested)) continue;
    const parcelId = text(row.parcelId);
    if (!SAINT_LUCIE_PARCEL.test(parcelId) || typeof row.propertyId !== "number" || !Number.isSafeInteger(row.propertyId) || row.propertyId < 1) {
      throw new Error("St. Lucie: invalid matching parcel or property ID.");
    }
    const previous = matches.get(parcelId);
    if (previous && previous.propertyId !== row.propertyId) throw new Error("St. Lucie: conflicting property IDs for one parcel.");
    matches.set(parcelId, { propertyId: row.propertyId, parcelId, street });
  }
  if (matches.size > 1) throw new Error("St. Lucie: multiple distinct parcels match this street and unit. Verify manually.");
  return matches.values().next().value;
}

const entity = /\b(?:L\.?L\.?C\.?|L\.?L\.?P\.?|L\.?P\.?|INC\.?|INCORPORATED|CORP\.?|CORPORATION|LTD\.?|LIMITED|COMPANY|CO\.?|ASSOCIATION|ASSN|FOUNDATION|PARTNERSHIP)\b/i;
const trust = /\b(?:TR|TRUST|TRUSTEE|TRUSTEES|TRUSTS|TTEE|TTEES|TRSTE|TRST)\b/i;
interface Owner { first?: string; last?: string; literal?: string }
/** Record card Owner1/2/3 are display order, unlike the search grid's last-name-first names. */
export function normalizeSaintLucieOwners(values: unknown[]): string | undefined {
  const entries = values.flatMap(value => text(value).replace(/&amp;/gi, "&").split(/\s*;\s*/)).map(text).filter(Boolean);
  const ordinary = entries.filter(v => !trust.test(v) || entity.test(v));
  const owners: Owner[] = [], seen = new Set<string>();
  const append = (o: Owner) => {
    const key = (o.literal ?? `${o.first} ${o.last}`).toUpperCase();
    if (key && !seen.has(key) && owners.length < 2) { seen.add(key); owners.push(o); }
  };
  const tokens = (v: string) => v.trim().split(/\s+/).filter(t => t && !/^[A-Z]\.?$/i.test(t) && !/^(?:JR\.?|SR\.?|II|III|IV)$/i.test(t));
  for (const entry of ordinary.length ? ordinary : entries) {
    if (owners.length >= 2) break;
    if (entity.test(entry)) { append({ literal: entry }); continue; }
    const clean = entry.split(trust)[0].replace(/[ ,.;]+$/, "").trim();
    if (!clean) continue;
    if (/\b(?:FAMILY|REVOCABLE|IRREVOCABLE|LIVING|ESTATE)\b/i.test(clean)) { append({ literal: clean }); continue; }
    const comma = clean.match(/^([^,]+),\s*(.+)$/);
    if (comma) {
      for (const group of comma[2].split(/\s*&\s*/)) {
        const first = tokens(group)[0];
        if (first) append({ first, last: comma[1].trim() });
      }
      continue;
    }
    const groups = clean.split(/\s*&\s*/).map(tokens).filter(g => g.length);
    const lastGroup = groups[groups.length - 1];
    const sharedLast = lastGroup?.length >= 2 ? lastGroup[lastGroup.length - 1] : undefined;
    for (const group of groups) {
      const last = group.length > 1 ? group[group.length - 1] : sharedLast;
      if (last) append({ first: group[0], last });
      else append({ literal: group.join(" ") });
    }
  }
  if (owners.length === 2 && !owners.some(o => o.literal) && owners[0].last?.toUpperCase() === owners[1].last?.toUpperCase()) {
    return `${owners[0].first} & ${owners[1].first} ${owners[0].last}`;
  }
  return owners.map(o => o.literal ?? `${o.first} ${o.last}`).join(" & ") || undefined;
}

interface BaseRecord {
  PropertyID?: unknown; ParcelID?: unknown; SiteAddress?: unknown; SiteCity?: unknown;
  Owner1?: unknown; Owner2?: unknown; Owner3?: unknown; Street1?: unknown; Street2?: unknown;
  City?: unknown; State?: unknown; Zip?: unknown; Country?: unknown; LegalDescription?: unknown;
}
export function parseSaintLucieRecord(payload: unknown, candidate: SaintLucieCandidate, requestedCity?: string): ParsedPAData {
  if (!Array.isArray(payload) || payload.length !== 1 || !payload[0] || typeof payload[0] !== "object") {
    throw new Error("St. Lucie: no unique public record card returned.");
  }
  const card = payload[0] as BaseRecord;
  if (card.PropertyID !== candidate.propertyId || text(card.ParcelID) !== candidate.parcelId || !sameStreet(text(card.SiteAddress), candidate.street)) {
    throw new Error("St. Lucie: record card does not match selected parcel.");
  }
  const rawOwners = [card.Owner1, card.Owner2, card.Owner3];
  const ownerName = normalizeSaintLucieOwners(rawOwners);
  if (!ownerName || rawOwners.some(value => /\b(?:CONFIDENTIAL|REDACTED|WITHHELD|EXEMPT FROM DISCLOSURE)\b/i.test(text(value)))) throw new Error("St. Lucie: owner information unavailable or restricted. Complete the job manually.");
  const street = text(card.SiteAddress);
  const municipality = text(card.SiteCity) || undefined; // displayed as Jurisdiction on the audited card
  const data: ParsedPAData = { street, folio: candidate.parcelId, ownerName, municipality,
    legalDescription: text(card.LegalDescription) || undefined };
  const mailingStreet = [text(card.Street1), text(card.Street2)].filter(Boolean).join(" ");
  const country = text(card.Country).toUpperCase();
  if (sameStreet(street, mailingStreet) && text(card.State).toUpperCase() === "FL" && (!country || /^(?:UNITED STATES|USA|US)$/.test(country))) {
    data.city = text(card.City) || undefined;
    data.zip = zip5(card.Zip);
    // Port St Lucie and Port Saint Lucie are equivalent postal spellings. Keep
    // the user's spelling when equivalent so the shared comparison does not
    // offer a needless correction. Jurisdiction retains the county's label.
    const alias = (s?: string) => text(s).toUpperCase().replace(/\./g, "").replace(/^PORT ST LUCIE$/, "PORT SAINT LUCIE");
    if (data.city && requestedCity && alias(data.city) === "PORT SAINT LUCIE" && alias(requestedCity) === alias(data.city)) data.city = text(requestedCity);
  }
  if (!data.city || !data.zip) data.addressWarning = "St. Lucie did not verify the complete physical city and ZIP from a matching ownership address. Verify the entered city and ZIP.";
  data.siteAddress = [street, data.city, data.zip].filter(Boolean).join(" ");
  return data;
}

export function parseSaintLucieBuilding(payload: unknown, propertyId: number): { yearBuilt?: number; sketchUrl?: string } {
  if (!Array.isArray(payload)) throw new Error("St. Lucie: unexpected building response.");
  if (payload.some(row => !row || row.PropertyID !== propertyId)) throw new Error("St. Lucie: building response belongs to another property.");
  const first = payload.filter(row => row.BuildingSequence === 1);
  if (first.length > 1) throw new Error("St. Lucie: conflicting Building 1 records.");
  const building = first[0];
  if (!building) return {};
  const year = Number(building.YearBlt);
  const yearBuilt = Number.isInteger(year) && year >= 1000 && year <= new Date().getFullYear() + 1 ? year : undefined;
  const path = text(building.SketchName);
  let sketchUrl: string | undefined;
  if (Number.isSafeInteger(building.BuildingID) && building.BuildingID > 0 && new RegExp(`^/imagesketches/sketch/\\d+/${propertyId}_${building.BuildingID}_1\\.(?:jpe?g|png)$`, "i").test(path)) {
    sketchUrl = new URL(path, "https://data.paslc.gov").href;
  }
  return { yearBuilt, sketchUrl };
}
