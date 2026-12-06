// Run after npm run build. Uses synthetic property information only.
import assert from "node:assert/strict";
import { normalizeBrowardStreet, parseBrowardPA } from "../dist/parsers/broward.js";

const sample = {
  folioNumber: "012345678901",
  ownerName1: "EXAMPLE, ALEX & TAYLOR",
  ownerName2: "EXAMPLE FAMILY TRUST",
  situsAddress1: "100 NW 138 TERRACE",
  situsCity: "PEMBROKE PINES",
  situsZipCode: "33028",
  mailingAddress1: "100 NW 138TH TER",
  mailingAddress2: "PEMBROKE PINES, FL 33028",
  legal: "EXAMPLE LEGAL DESCRIPTION",
  actualAge: "1999",
  effectiveAge: "2000",
  millageCode: "2613",
};
assert.equal(normalizeBrowardStreet(sample.situsAddress1), normalizeBrowardStreet(sample.mailingAddress1));
assert.notEqual(normalizeBrowardStreet("100 NW 138 TER UNIT 1"), normalizeBrowardStreet("100 NW 138 TER UNIT 2"));
assert.notEqual(normalizeBrowardStreet("100 NW 138 TER UNIT 1ST"), normalizeBrowardStreet("100 NW 138 TER UNIT 1"));
assert.equal(normalizeBrowardStreet("100 NW 138 TER #1A"), normalizeBrowardStreet("100 NW 138 TER APT 1A"));
const result = parseBrowardPA(sample);
assert.equal(result.street, sample.situsAddress1);
assert.equal(result.folio, sample.folioNumber);
assert.equal(result.city, "PEMBROKE PINES");
assert.equal(result.zip, "33028");
assert.equal(result.yearBuilt, 1999);
assert.match(result.ownerName, /EXAMPLE FAMILY TRUST/);
assert.equal(result.municipality, undefined);
assert.match(result.addressWarning, /municipality/i);
const otherMail = parseBrowardPA({ ...sample, mailingAddress1: "PO BOX 12", mailingAddress2: "MIAMI, FL 33101" });
assert.equal(otherMail.street, sample.situsAddress1);
assert.equal(otherMail.city, "PEMBROKE PINES");
assert.equal(otherMail.zip, "33028");
const missingPhysicalCity = { ...sample, situsCity: null, situsZipCode: null };
assert.equal(parseBrowardPA(missingPhysicalCity).zip, "33028");
assert.equal(parseBrowardPA({ ...missingPhysicalCity, mailingAddress1: "PO BOX 12" }).zip, undefined);
assert.equal(parseBrowardPA({ ...sample, actualAge: null }).yearBuilt, undefined);
assert.throws(() => parseBrowardPA({ ...sample, situsAddress1: null }));
assert.equal(parseBrowardPA({ ...sample, situsAddress2: "UNIT 2" }).street, `${sample.situsAddress1} UNIT 2`);
console.log("Broward parser checks passed.");
