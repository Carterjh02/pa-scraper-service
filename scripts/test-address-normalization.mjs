// Run after npm run build. Pure regression tests; no network or Supabase calls.
import assert from "node:assert/strict";
import { formatSearchAddress, sameStreet, checkPropertyAddress, zip5 } from "../dist/address.js";
import { isBrowardFolio, parseBrowardPA } from "../dist/parsers/broward.js";
import { parsePalmBeachPA } from "../dist/parsers/palmBeach.js";

for (const input of [
  "8135 Sunrise Lakes Boulevard UNIT 208", "8135 Sunrise Lakes Blvd APT 208",
  "8135 Sunrise Lakes Blvd APARTMENT 208", "8135 Sunrise Lakes Blvd #208",
  "8135 Sunrise Lakes Blvd # 208", "8135 Sunrise Lakes Blvd 208", "8135 Sunrise Lakes Blvd APT#208",
]) assert.equal(formatSearchAddress(input), "8135 SUNRISE LAKES BLVD # 208");
assert.equal(formatSearchAddress("2607 Northwest 104 Avenue Unit 107"), "2607 NW 104 AVE # 107");
assert.equal(formatSearchAddress("2607 NW 104 Avenue 107"), "2607 NW 104 AVE # 107");
assert.equal(formatSearchAddress("123 Main Street APT 002B"), "123 MAIN ST # 002B");
assert.equal(formatSearchAddress("123 Main Street #2-104"), "123 MAIN ST # 2-104");
assert.equal(formatSearchAddress("123 Main St BLDG 2 UNIT 104"), "123 MAIN ST BLDG 2 # 104");
assert.equal(formatSearchAddress("123 State Road 7"), "123 STATE RD 7");
assert.equal(formatSearchAddress("500 US Highway 1"), "500 US HWY 1");
assert.equal(formatSearchAddress("2128 NW 138th Terrace"), "2128 NW 138TH TER");
assert(sameStreet("2128 NW 138th Ter", "2128 NW 138 TERRACE"));
assert(sameStreet("123 Main St BLDG 2 UNIT 104", "123 Main Street Building 2 #104"));
assert(!sameStreet("123 MAIN ST BLDG 1 UNIT 104", "123 MAIN ST BLDG 2 UNIT 104"));
assert(!sameStreet("123 MAIN ST BLDG 1ST UNIT 104", "123 MAIN ST BLDG 1 UNIT 104"));
assert(!sameStreet("123 MAIN ST #208", "123 MAIN ST #208A"));
assert(!sameStreet("123 MAIN ST #208", "123 MAIN ST #0208"));
assert(!sameStreet("123 MAIN ST #208", "123 MAIN ST"));
assert(!sameStreet("123 MAIN ST #208", "124 MAIN ST #208"));
assert(!sameStreet("123 MAIN ST #208", "123 MAIN AVE #208"));
assert(!sameStreet("123 STATE ROAD 7", "123 STATE ROAD #7"));
assert(!sameStreet("", ""));
assert.equal(zip5("33322-6340"), "33322");
assert.equal(zip5("33470 3326"), "33470");

const requested = { street: "8135 Sunrise Lakes Blvd APT 208", city: "SUNRISE", zip: "33321" };
const found = { street: "8135 SUNRISE LAKES BOULEVARD # 208", city: "SUNRISE", zip: "33322" };
const mismatch = checkPropertyAddress(requested, found);
assert.equal(mismatch.status, "address_mismatch");
assert.deepEqual(mismatch.mismatchedFields, ["zip"]);
assert.deepEqual(mismatch.requestedAddress, { ...requested, state: "FL" });
assert.deepEqual(mismatch.suggestedAddress, { ...found, state: "FL" });
assert.deepEqual(checkPropertyAddress({ ...requested, city: "TAMARAC", zip: "33322" }, found).mismatchedFields, ["city"]);
assert.deepEqual(checkPropertyAddress({ ...requested, city: "TAMARAC" }, found).mismatchedFields, ["city", "zip"]);
assert.equal(checkPropertyAddress({ ...requested, zip: "33322-0000", city: " sunrise " }, found), undefined);
assert.throws(() => checkPropertyAddress(requested, { ...found, street: "8135 SUNRISE LAKES BLVD # 209" }), /street or unit/);
assert.throws(() => checkPropertyAddress(requested, { ...found, city: undefined }), /complete corrected city and ZIP/);
assert.equal(checkPropertyAddress(requested, { street: found.street }), undefined);

for (const folio of ["494128DD0200", "494130MA0070", "012345678901"]) assert(isBrowardFolio(folio));
for (const folio of ["494128DD020", "494128/DD0200", "../494128DD0200", 494128020000]) assert(!isBrowardFolio(folio));
const condo = { folioNumber: "494128DD0200", situsAddress1: found.street,
  situsCity: "SUNRISE", situsZipCode: "33322", ownerName1: "EXAMPLE, ALEX", actualAge: "1974",
  mailingAddress1: "4873 NW 108 PATH", mailingAddress2: "DORAL, FL 33178" };
const parsedCondo = parseBrowardPA(condo);
assert.equal(parsedCondo.folio, "494128DD0200");
assert.equal(parsedCondo.city, "SUNRISE");
assert.equal(parsedCondo.zip, "33322");
assert.equal(parsedCondo.yearBuilt, 1974);
assert.deepEqual(checkPropertyAddress(requested, parsedCondo).mismatchedFields, ["zip"]);
const condo2 = parseBrowardPA({ ...condo, folioNumber: "494130MA0070", situsAddress1: "2607 NW 104 AVENUE # 107", situsZipCode: "33322-6340", actualAge: "1988" });
assert.equal(condo2.folio, "494130MA0070");
assert.equal(condo2.zip, "33322");
assert.equal(condo2.yearBuilt, 1988);

const palmModel = { propertyDetail: { Location: "17104 TANGERINE BLVD", AddressLine1: "17104 TANGERINE BOULEVARD", AddressLine2: " ", AddressLine3: "LOXAHATCHEE FL 33470 3326", Municipality: "UNINCORPORATED", FormattedPCN: "00-40-42-35-00-000-2230", LegalDesc: "EXAMPLE" }, ownerInfo: ["EXAMPLE ALEX"], structuralDetails: { StructuralElements: [{ BuildingNumber: "1", ElementName: "Year Built", ElementValue: "2003" }] } };
const asHtml = model => `<script>var model = ${JSON.stringify(model)};</script>`;
const palm = parsePalmBeachPA(asHtml(palmModel));
assert.equal(palm.zip, "33470");
assert.equal(palm.city, "LOXAHATCHEE");
assert.equal(palm.yearBuilt, 2003);
assert.equal(palm.municipality, "UNINCORPORATED");
assert.deepEqual(checkPropertyAddress({ street: "17104 TANGERINE BOULEVARD", city: "LOXAHATCHEE", zip: "33471" }, palm).mismatchedFields, ["zip"]);
const unrelatedMail = parsePalmBeachPA(asHtml({ ...palmModel, propertyDetail: { ...palmModel.propertyDetail, AddressLine1: "123 OTHER ST", AddressLine3: "MIAMI FL 33101" } }));
assert.equal(unrelatedMail.city, undefined);
assert.equal(unrelatedMail.zip, undefined);
assert.equal(unrelatedMail.street, "17104 TANGERINE BLVD");
assert.match(unrelatedMail.addressWarning, /mailing address/i);
const palmUnit = parsePalmBeachPA(asHtml({ ...palmModel, propertyDetail: { ...palmModel.propertyDetail, Location: "123 MAIN ST #208", AddressLine1: "123 MAIN STREET", AddressLine2: "APT 208" } }));
assert.equal(palmUnit.zip, "33470");
const wrongMailUnit = parsePalmBeachPA(asHtml({ ...palmModel, propertyDetail: { ...palmModel.propertyDetail, Location: "123 MAIN ST #208", AddressLine1: "123 MAIN STREET", AddressLine2: "APT 209" } }));
assert.equal(wrongMailUnit.zip, undefined);
console.log("Address normalization, condo folio, locality correction and Palm Beach regression checks passed.");
