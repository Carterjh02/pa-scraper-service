/** Physical-address comparison and search formatting shared by the audited county adapters.
 * Keep this pure module in sync with PermitPapers' lib/propertyAppraiser/normalizeAddress.ts.
 * Never drop apartment/building identifiers to make a comparison succeed.
 */
const suffixes: Record<string, string> = {
  STREET: "ST", STREE: "ST", AVENUE: "AVE", BOULEVARD: "BLVD", TERRACE: "TER",
  DRIVE: "DR", ROAD: "RD", COURT: "CT", LANE: "LN", CIRCLE: "CIR", PLACE: "PL",
  HIGHWAY: "HWY", PARKWAY: "PKWY", TRAIL: "TRL", WAY: "WAY", WY: "WAY",
  LOOP: "LOOP", PATH: "PATH", WALK: "WALK", SQUARE: "SQ", BEND: "BND", CRESCENT: "CRES",
};
const suffixTokens = new Set([...Object.keys(suffixes), ...Object.values(suffixes)]);
const directions: Record<string, string> = {
  NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W", NORTHEAST: "NE", NORTHWEST: "NW",
  SOUTHEAST: "SE", SOUTHWEST: "SW",
};
const directionTokens = new Set([...Object.keys(directions), ...Object.values(directions)]);
const qualifierAliases: Record<string, string> = { BUILDING: "BLDG", FLOOR: "FLR", SUITE: "STE" };
const qualifiers = /\b(?:BLDG|BUILDING|SUITE|STE|FLOOR|FLR|LOT|ROOM|RM)\b/;
const unitToken = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/;

function clean(value: string): string {
  return value.toUpperCase().replace(/[.,]/g, " ").replace(/\b([NSEW])\s+([EW])\b/g, "$1$2")
    .replace(/\s+/g, " ").trim();
}

export function parseStreetAddress(value: string): { street: string; unit?: string } {
  let street = clean(value);
  let unit: string | undefined;
  // Require an actual separator before a designator (do not turn e.g. UNITAS into UNIT AS).
  const explicit = street.match(/(?:\s+(?:APARTMENT|APT|UNIT)\s*#?\s+|\s+(?:APARTMENT|APT|UNIT)\s*#\s*|\s*#\s*)([A-Z0-9]+(?:-[A-Z0-9]+)*)$/);
  if (explicit && explicit.index !== undefined) {
    street = street.slice(0, explicit.index).trim();
    unit = explicit[1];
  } else {
    const tokens = street.split(" ");
    const last = tokens[tokens.length - 1];
    const previous = tokens[tokens.length - 2];
    // Only infer an unmarked unit after a known terminal street suffix, never a numbered route.
    const numberedRoute = /\b(?:STATE|COUNTY|US|U S|FEDERAL|INTERSTATE)\s+(?:ROAD|RD|HIGHWAY|HWY|ROUTE|RT)\b|\b(?:SR|CR|US|ROUTE|RT|HIGHWAY|HWY)\s+\d+\b/.test(street);
    if (tokens.length >= 4 && /^\d+[A-Z]?$/.test(tokens[0]) && suffixTokens.has(previous) &&
        unitToken.test(last) && (/\d/.test(last) || (/^[A-Z]$/.test(last) && !directionTokens.has(last))) &&
        !numberedRoute && !qualifiers.test(street)) {
      unit = tokens.pop();
      street = tokens.join(" ");
    }
  }
  const tokens = street.split(" ");
  // Normalize directional words, and the terminal street suffix rather than a word inside a street name.
  const qualifierIndex = tokens.findIndex(token => /^(?:BLDG|BUILDING|SUITE|STE|FLOOR|FLR|LOT|ROOM|RM)$/.test(token));
  const lastStreetIndex = (qualifierIndex < 0 ? tokens.length : qualifierIndex) - 1;
  const suffixIndex = directionTokens.has(tokens[lastStreetIndex]) ? lastStreetIndex - 1 : lastStreetIndex;
  street = tokens.map((token, i) => {
    if (i === suffixIndex) return suffixes[token] ?? token;
    if (i <= lastStreetIndex) return directions[token] ?? token;
    return qualifierAliases[token] ?? token;
  }).join(" ").trim();
  // Preserve numbered road suffixes (e.g. STATE ROAD 7) instead of treating the route as a unit.
  street = street.replace(/\b(STATE|COUNTY|US|U S|FEDERAL) (ROAD|HIGHWAY) (?=\d)/g,
    (_, prefix: string, suffix: string) => `${prefix} ${suffixes[suffix]} `);
  return { street, unit };
}

/** Search input uses the # convention observed in Broward. Preserve ordinal spelling for site search. */
export function formatSearchAddress(value: string): string {
  const { street, unit } = parseStreetAddress(value);
  return unit ? `${street} # ${unit}` : street;
}

/** Comparison accepts ordinal spelling differences but keeps house and unit identifiers exact. */
export function normalizeStreet(value: string): string {
  const { street, unit } = parseStreetAddress(value);
  const tokens = street.split(" ");
  const qualifierIndex = tokens.findIndex(token => /^(?:BLDG|STE|FLR|LOT|ROOM|RM)$/.test(token));
  const normalized = tokens.map((token, index) => index > 0 && (qualifierIndex < 0 || index < qualifierIndex)
    ? token.replace(/^(\d+)(?:ST|ND|RD|TH)$/, "$1") : token).join(" ");
  return unit ? `${normalized} UNIT ${unit}` : normalized;
}

export function sameStreet(left?: string, right?: string): boolean {
  if (!left?.trim() || !right?.trim()) return false;
  return normalizeStreet(left) === normalizeStreet(right);
}

export function zip5(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().match(/^(\d{5})(?:-\d{4}|\s+\d{4})?$/)?.[1] : undefined;
}

export interface PropertyAddress { street: string; city: string; state: "FL"; zip: string }
export interface AddressMismatch {
  status: "address_mismatch";
  requestedAddress: PropertyAddress;
  suggestedAddress: PropertyAddress;
  mismatchedFields: Array<"city" | "zip">;
}

/** Call only after a unique parcel has been identified. City/ZIP must come from
 * the physical location or a mailing address proven to match that location.
 * A missing locality is never invented as part of a correction suggestion.
 */
export function checkPropertyAddress(
  requested: { street: string; city?: string; zip?: string },
  found: { street?: string; city?: string; zip?: string },
): AddressMismatch | undefined {
  if (!sameStreet(requested.street, found.street)) {
    throw new Error("Selected parcel street or unit does not match the requested physical address.");
  }
  const requestedCity = requested.city?.trim() ?? "";
  const foundCity = found.city?.trim() ?? "";
  const requestedZip = zip5(requested.zip);
  const foundZip = zip5(found.zip);
  const fields: AddressMismatch["mismatchedFields"] = [];
  if (requestedCity && foundCity && clean(requestedCity) !== clean(foundCity)) fields.push("city");
  if (requestedZip && foundZip && requestedZip !== foundZip) fields.push("zip");
  if (!fields.length) return undefined;
  if (!foundCity || !foundZip || !requestedCity || !requestedZip || !found.street) {
    throw new Error("The property locality differs, but a complete corrected city and ZIP could not be verified. Verify the address manually.");
  }
  return {
    status: "address_mismatch",
    requestedAddress: { street: requested.street, city: requestedCity, state: "FL", zip: requested.zip?.trim() ?? requestedZip },
    suggestedAddress: { street: found.street, city: foundCity, state: "FL", zip: foundZip },
    mismatchedFields: fields,
  };
}

export class AddressMismatchError extends Error {
  constructor(public readonly correction: AddressMismatch) {
    super("Property city or ZIP differs from the requested address.");
    this.name = "AddressMismatchError";
  }
}
