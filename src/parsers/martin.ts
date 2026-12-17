import { parseStreetAddress, sameStreet } from "../address.js";

export interface MartinRecord {
  AIN?: unknown;
  PIN?: unknown;
  PCNLink?: unknown;
  SitusAddress?: unknown;
  SitusCity?: unknown;
  PrimaryOwner?: unknown;
  SecondaryOwner?: unknown;
  LegalDescription?: unknown;
}

export const martinText = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
export const MARTIN_PIN = /^\d{2}-\d{2}-\d{2}-\d{3}-\d{3}-\d{5}-\d$/;

// Martin's public search accepts USPS-style streets and bare units (not # or APT).
// Keep the full hyphenated unit, including leading zeroes.
export function formatMartinStreet(value: string): string {
  const { street, unit } = parseStreetAddress(value);
  return unit ? `${street} ${unit}` : street;
}

export function martinRecordStreet(record: MartinRecord): string {
  const city = martinText(record.SitusCity);
  const full = martinText(record.SitusAddress).replace(/[,]/g, "").replace(/\s+/g, " ");
  if (!city || !full) return "";
  const tail = ` ${city.toUpperCase()} FL`;
  // SitusAddress in the audited response includes postal city + FL, but no ZIP.
  return full.toUpperCase().endsWith(tail) ? full.slice(0, -tail.length).trim() : "";
}

export interface MartinCandidate { ain: string; pin: string; street: string; city: string }
export function selectMartinCandidate(records: MartinRecord[], requestedStreet: string): MartinCandidate | undefined {
  const matches = new Map<string, MartinCandidate>();
  for (const record of records) {
    if (!record || typeof record !== "object") throw new Error("Martin: invalid search record.");
    const street = martinRecordStreet(record);
    if (!sameStreet(requestedStreet, street)) continue;
    const pin = martinText(record.PIN);
    const ain = String(record.AIN ?? "");
    if (!MARTIN_PIN.test(pin) || !/^\d{1,12}$/.test(ain) || (record.PCNLink && martinText(record.PCNLink) !== pin.replace(/-/g, ""))) {
      throw new Error("Martin: matching property has an invalid parcel or account identifier.");
    }
    const candidate = { ain, pin, street, city: martinText(record.SitusCity) };
    const prior = matches.get(pin);
    if (prior && prior.ain !== ain) throw new Error("Martin: conflicting accounts for the same parcel; verify manually.");
    matches.set(pin, candidate);
  }
  if (matches.size > 1) throw new Error("Martin: multiple distinct parcels match this street and unit. Verify the parcel manually.");
  return matches.values().next().value;
}

// Use the explicitly labeled GIS Site Address, never the owner's mailing address.
export function parseMartinSiteAddress(raw: string, searchCity?: string): { street: string; city: string; zip: string } {
  const lines = raw.split(/\r?\n/).map(martinText).filter(Boolean);
  const last = lines[lines.length - 1] ?? "";
  const locality = last.match(/^(.+?)\s+FL\s*,?\s*(\d{5})(?:[- ]\d{4})?$/i);
  let street = "", city = "", zip = "";
  if (lines.length === 2 && locality) {
    street = lines[0]; city = locality[1].replace(/,$/, "").trim(); zip = locality[2];
  } else if (lines.length === 1 && locality && searchCity) {
    // Some browser versions flatten <br>. Recover the boundary only from the
    // separately labeled SitusCity in the search record, never from user input.
    const beforeState = locality[1].replace(/,$/, "").trim();
    const tail = ` ${martinText(searchCity).toUpperCase()}`;
    if (beforeState.toUpperCase().endsWith(tail)) {
      street = beforeState.slice(0, -tail.length); city = martinText(searchCity); zip = locality[2];
    }
  }
  if (!street || !city || !zip) throw new Error("Martin: complete physical site address could not be verified.");
  return { street: formatMartinStreet(street), city: city.toUpperCase(), zip };
}

const entity = /\b(?:L\.?L\.?C\.?|L\.?L\.?P\.?|L\.?P\.?|INC\.?|INCORPORATED|CORP\.?|CORPORATION|LTD\.?|LIMITED|COMPANY|CO\.?)\b/i;
const trust = /\b(?:TR|TRUST|TRUSTEE|TRUSTEES|TRUSTS|TRUSTEESHIP|TTEE|TTEES|TRSTE|TRST)\b/i;
const initial = /^[A-Z]\.?$/i;
interface Owner { first?: string; last?: string; literal?: string }

/** Martin lists LAST FIRST MIDDLE, with separate owner entries on the property card. */
export function normalizeMartinOwners(values: string[]): string | undefined {
  const entries = values.flatMap(value => value.split(/\s*;\s*/)).map(martinText).filter(Boolean);
  const ordinary = entries.filter(value => entity.test(value) || !trust.test(value));
  const seen = new Set<string>();
  const owners: Owner[] = [];
  const append = (owner: Owner) => {
    const key = (owner.literal || `${owner.first} ${owner.last}`).toUpperCase();
    if (!seen.has(key) && owners.length < 2) { seen.add(key); owners.push(owner); }
  };
  for (const entry of ordinary.length ? ordinary : entries) {
    if (owners.length >= 2) break;
    const value = entry.toUpperCase();
    if (entity.test(value)) { append({ literal: value }); continue; }
    // Remove trust designators only for personal names. Do not strip initials
    // out of business names, or guess a person from a nonpersonal trust label.
    const personal = value.split(trust)[0].replace(/[ ,.;]+$/, "").trim();
    if (!personal) continue;
    if (/\b(?:FAMILY|REVOCABLE|IRREVOCABLE|LIVING|ESTATE)\b/.test(personal)) { append({ literal: personal }); continue; }
    let sharedLast = "";
    for (const group of personal.split(/\s*&\s*/)) {
      const comma = group.match(/^([^,]+),\s*(.+)$/);
      const parts = (comma ? comma[2] : group).trim().split(/\s+/).filter(token => token && !initial.test(token));
      const last = comma ? comma[1].trim() : parts.length >= 2 ? parts.shift()! : sharedLast;
      const first = parts[0];
      if (!last || !first) { append({ literal: group.trim() }); continue; }
      sharedLast = last;
      append({ first, last });
    }
  }
  if (owners.length === 2 && owners[0].last && owners[0].last === owners[1].last && !owners.some(o => o.literal)) {
    return `${owners[0].first} & ${owners[1].first} ${owners[0].last}`;
  }
  return owners.map(o => o.literal || `${o.first} ${o.last}`).join(" & ") || undefined;
}

export function parseMartinYear(value: string): number | undefined {
  const year = /^\d{4}$/.test(value.trim()) ? Number(value.trim()) : 0;
  return year >= 1000 && year <= new Date().getFullYear() + 1 ? year : undefined;
}
