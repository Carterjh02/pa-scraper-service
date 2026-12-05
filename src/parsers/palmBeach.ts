import type { ParsedPAData } from "../types.js";
import { normalizeOwnerNames } from "./nameUtils.js";

/**
 * Types for the Palm Beach JSON model
 */
interface PalmBeachModel {
  propertyDetail: {
    Location?: string;
    Municipality?: string;
    AddressLine1?: string;
    AddressLine2?: string;
    AddressLine3?: string;
    ZipCode?: string | null;
    FormattedPCN?: string;
    LegalDesc?: string;
  };
  ownerInfo?: string[];
  structuralDetails?: { StructuralElements?: Array<{ BuildingNumber?: string | number; ElementName?: string; ElementValue?: string | number }> };
}

/**
 * Parse Palm Beach Property Appraiser HTML using embedded JSON model
 * (Restored legacy logic — identical behavior to deployed version)
 */
export function parsePalmBeachPA(html: string): ParsedPAData {
  const data: ParsedPAData = {};

  /* ---------------------------------------------------------
     EXTRACT JSON MODEL (robust for Browserless)
  --------------------------------------------------------- */
  const modelMatch = html.match(/var\s+model\s*=\s*(\{[\s\S]*?\});/i);
  if (!modelMatch) {
    console.log("❌ PalmBeach: JSON model not found");
    return data;
  }

  let model: PalmBeachModel;
  try {
    model = JSON.parse(modelMatch[1]);
  } catch (err) {
    console.log("❌ PalmBeach: Failed to parse JSON model", err);
    return data;
  }

  const pd = model.propertyDetail || {};
  const owners = model.ownerInfo || [];

  /* ---------------------------------------------------------
     OWNER NAME
  --------------------------------------------------------- */

  // 1. Clean raw Palm Beach owner strings
  // 1. Clean raw Palm Beach owner strings
  let cleanedOwners = owners
    .map(o => {
      // Remove HTML ampersands
      let cleaned = o.replace(/&/g, "").trim();
  
      // Remove single-letter tokens (middle initials, stray characters)
      cleaned = cleaned
        .split(/\s+/)
        .filter(token => token.length > 1)   // keep only tokens longer than 1 char
        .join(" ");
  
      return cleaned;
    })
    .filter(o => o.length > 0);  
  
  // 2. Palm Beach sometimes returns 3+ owners; keep only first two
  if (cleanedOwners.length > 2) {
    cleanedOwners = cleanedOwners.slice(0, 2);
  }
  
  // 3. Branch: single-owner vs multi-owner
  if (cleanedOwners.length === 1) {
    const parts = cleanedOwners[0].split(/\s+/);
  
    if (parts.length === 2) {
      // Case: LAST FIRST
      const last = parts[0];
      const first = parts[1];
      data.ownerName = `${first} ${last}`.trim();
    }
  
    else if (parts.length >= 3) {
      const last = parts[0];
      const second = parts[1];
      const tail = parts[parts.length - 1];
  
      // If tail is a single letter → middle initial → ignore it
      if (/^[A-Z]$/i.test(tail)) {
        data.ownerName = `${second} ${last}`.trim();
      } else {
        // Tail is a full name → treat tail as FIRST NAME
        data.ownerName = `${last} ${tail}`.trim();
      }
    }
  
    else {
      data.ownerName = cleanedOwners[0];
    }
  }
  
  else if (cleanedOwners.length > 1) {
    // Multi-owner → use Broward-style normalization
    data.ownerName = normalizeOwnerNames(cleanedOwners);
  }

  /* ---------------------------------------------------------
     ADDRESS EXTRACTION
  --------------------------------------------------------- */
  const line1 = pd.AddressLine1?.trim();
  const line3 = pd.AddressLine3?.trim();

  const location = pd.Location?.trim();
  data.siteAddress = location;
  data.street = location;
  data.municipality = pd.Municipality?.trim() || undefined;

  let mailingCity: string | undefined = undefined;
  let mailingZip: string | undefined = undefined;

  if (line3) {
    const parts = line3.split(/\s+/);

    // ZIP is always first 5 digits
    const zipSegment = parts.find((p: string) => /^\d{5}(?:-\d{4})?$/.test(p)) || "";
    const zipMatch = zipSegment.match(/\d{5}/);
    mailingZip = zipMatch ? zipMatch[0] : undefined;

    // City is everything before the state (FL)
    const flIndex = parts.findIndex(p => p.toUpperCase() === "FL");
    if (flIndex > 0) {
      mailingCity = parts.slice(0, flIndex).join(" ");
    }
  }

  /* ---------------------------------------------------------
     PARTIAL MATCH RULE
  --------------------------------------------------------- */
  function normalize(s: string): string {
    return s.replace(/\s+/g, " ").trim().toUpperCase();
  }
  
  // physical address from PA
  const physicalStreet = normalize(location || "");
  
  // Compare site street with the address attached to the city/ZIP data.
  const searchedStreet = normalize(line1 || "");
  
  // Do not use address-line city/ZIP when the two streets differ.
  const streetsMatch =
    physicalStreet &&
    searchedStreet &&
    physicalStreet === searchedStreet &&
    !pd.AddressLine2?.trim();
  
  // If physical matches search → use mailing city + zip
  if (streetsMatch) {
    data.city = mailingCity;
    data.zip = mailingCity ? mailingZip : undefined;
  } else {
    // fallback: use physical address city/state/zip from search input
    // (these are filled later in fillPdf)
    data.city = undefined;
    data.zip = undefined;
    data.addressWarning = "Mailing address differs from the property location or contains an additional address line. City and ZIP must be verified against the search address.";
  }

  /* ---------------------------------------------------------
     FOLIO / PARCEL ID
  --------------------------------------------------------- */
  if (pd.FormattedPCN) {
    data.folio = pd.FormattedPCN.trim();
  }

  /* ---------------------------------------------------------
     LEGAL DESCRIPTION
  --------------------------------------------------------- */
  if (pd.LegalDesc) {
    data.legalDescription = pd.LegalDesc.replace(/\s+/g, " ").trim();
  }

  // Match the year to the same building as the Building 1 sketch.
  const year = model.structuralDetails?.StructuralElements?.find(element =>
    String(element.BuildingNumber) === "1" &&
    element.ElementName?.trim().toLowerCase() === "year built"
  )?.ElementValue;
  const yearText = String(year ?? "").trim();
  if (/^\d{4}$/.test(yearText) && Number(yearText) >= 1000 && Number(yearText) <= new Date().getFullYear() + 1) {
    data.yearBuilt = Number(yearText);
  }
  return data;
}
