import type { ParsedPAData } from "../types.js";

/** Fields observed in the official parcel-information response during the UI search. */
export interface BrowardParcel {
  folioNumber?: unknown;
  ownerName1?: unknown;
  ownerName2?: unknown;
  situsAddress1?: unknown;
  situsAddress2?: unknown;
  situsCity?: unknown;
  situsZipCode?: unknown;
  mailingAddress1?: unknown;
  mailingAddress2?: unknown;
  legal?: unknown;
  actualAge?: unknown;
  effectiveAge?: unknown;
  millageCode?: unknown;
  municipality?: unknown;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/** Compare addresses without discarding house or unit numbers. */
export function normalizeBrowardStreet(value: string): string {
  const aliases: Record<string, string> = {
    STREET: "ST", AVENUE: "AVE", BOULEVARD: "BLVD", ROAD: "RD",
    DRIVE: "DR", COURT: "CT", LANE: "LN", TERRACE: "TER", PLACE: "PL",
    CIRCLE: "CIR", HIGHWAY: "HWY", WAY: "WAY", WY: "WAY",
    NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W",
    NORTHEAST: "NE", NORTHWEST: "NW", SOUTHEAST: "SE", SOUTHWEST: "SW",
    APARTMENT: "UNIT", APT: "UNIT",
  };
  const clean = value.toUpperCase().replace(/\./g, "").replace(/,/g, " ")
    .replace(/\b(?:UNIT|APT|APARTMENT)\s*#\s*/g, " UNIT ")
    .replace(/#/g, " UNIT ").replace(/\s+/g, " ").trim();
  const unitStart = clean.search(/\b(?:UNIT|APT|APARTMENT|BLDG|BUILDING|SUITE|STE)\s/);
  const street = unitStart < 0 ? clean : clean.slice(0, unitStart).trim();
  const unit = unitStart < 0 ? "" : clean.slice(unitStart).replace(/^(?:APT|APARTMENT)\b/, "UNIT");
  const normalized = street.replace(/\b(\d+)(?:ST|ND|RD|TH)\b/g, "$1")
    .split(" ").map(token => aliases[token] ?? token).join(" ");
  return [normalized, unit].filter(Boolean).join(" ");
}

function zip5(value: unknown): string | undefined {
  return text(value).match(/^(\d{5})(?:-\d{4})?$/)?.[1];
}

function mailingCityZip(value: unknown): { city?: string; zip?: string } {
  const match = text(value).match(/^(.+?),?\s+FL\s+(\d{5})(?:-\d{4}|\s+\d{4})?$/i);
  return match ? { city: match[1].replace(/,$/, "").trim(), zip: match[2] } : {};
}

/** Retain all recorded owners, including trusts and companies. Format unambiguous LAST, FIRST names. */
function formatOwner(value: string): string {
  if (/\b(?:TR|TRUST|TRUSTEE|TRUSTEES|LLC|INC|CORP|LTD|LP|LLP|ESTATE|CO)\b/i.test(value)) return value;
  const match = value.match(/^([^,]+),\s*([^,]+)$/);
  if (!match) return value;
  const last = match[1].trim();
  const firstNames = match[2].split(/\s*&\s*/).map(name => name.trim()).filter(Boolean);
  return firstNames.length ? `${firstNames.join(" & ")} ${last}` : value;
}

export function parseBrowardPA(parcel: BrowardParcel): ParsedPAData {
  const folio = text(parcel.folioNumber);
  const firstLine = text(parcel.situsAddress1);
  const secondLine = text(parcel.situsAddress2);
  if (!/^\d{12}$/.test(folio) || !firstLine) {
    throw new Error("Broward: parcel response is missing its folio or physical street address.");
  }
  // The audited parcel has a separate situs city and ZIP, and no second situs line.
  // Retain an explicit unit line; fail safely on an unrecognized second line rather than drop it.
  if (secondLine && !/^(?:#|UNIT\b|APT\b|APARTMENT\b|BLDG\b|BUILDING\b|SUITE\b|STE\b)/i.test(secondLine)) {
    throw new Error("Broward: additional physical address line requires manual verification.");
  }
  const street = [firstLine, secondLine].filter(Boolean).join(" ");
  const owners = [...new Set([text(parcel.ownerName1), text(parcel.ownerName2)].filter(Boolean))];
  const data: ParsedPAData = {
    folio,
    street,
    ownerName: owners.length ? owners.map(formatOwner).join("; ") : undefined,
    legalDescription: text(parcel.legal) || undefined,
    city: text(parcel.situsCity) || undefined,
    zip: zip5(parcel.situsZipCode),
  };
  const warnings: string[] = [];
  const mailingStreet = text(parcel.mailingAddress1);
  const mailing = mailingCityZip(parcel.mailingAddress2);
  if (mailingStreet && normalizeBrowardStreet(street) === normalizeBrowardStreet(mailingStreet)) {
    // Physical address is always authoritative. Borrow only missing city/ZIP from a matching mailing street.
    data.city ??= mailing.city;
    data.zip ??= mailing.zip;
  }
  if (!data.city || !data.zip) warnings.push("Broward did not supply a complete verified location city and ZIP. Verify the search address.");
  data.siteAddress = [street, [data.city, data.zip].filter(Boolean).join(", ")].filter(Boolean).join(" ");

  const year = typeof parcel.actualAge === "number" ? String(parcel.actualAge) : text(parcel.actualAge);
  if (/^\d{4}$/.test(year) && Number(year) >= 1000 && Number(year) <= new Date().getFullYear() + 1) {
    data.yearBuilt = Number(year);
  }
  // The observed response provides a millage code, not a governing municipality.
  // A postal city is not necessarily the permitting jurisdiction. Do not guess.
  data.municipality = text(parcel.municipality) || undefined;
  if (!data.municipality) warnings.push("Broward municipality is not verified from the parcel record. Confirm the permitting jurisdiction manually.");
  if (warnings.length) data.addressWarning = warnings.join(" ");
  return data;
}
