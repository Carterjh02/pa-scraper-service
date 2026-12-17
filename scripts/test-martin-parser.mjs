// Run after npm run build. All checks are offline and make no storage writes.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { formatMartinStreet, martinRecordStreet, selectMartinCandidate, parseMartinSiteAddress, normalizeMartinOwners, parseMartinYear } from '../dist/parsers/martin.js';
import { checkPropertyAddress, sameStreet } from '../dist/address.js';

// Minimal fields from the supplied Martin audit's public search response.
const audited = { AIN: 22929, PIN: '06-38-41-007-000-00420-6', PCNLink: '063841007000004206', SitusAddress: '1009 SW SAND OAK DR PALM CITY FL', SitusCity: 'PALM CITY' };
assert.equal(martinRecordStreet(audited), '1009 SW SAND OAK DR');
assert.deepEqual(selectMartinCandidate([audited, audited], '1009 Southwest Sand Oak Drive'), { ain: '22929', pin: audited.PIN, street: '1009 SW SAND OAK DR', city: 'PALM CITY' });
assert.throws(() => selectMartinCandidate([audited, { ...audited, AIN: 123, PIN: '06-38-41-007-000-00421-6', PCNLink: '063841007000004216' }], '1009 SW SAND OAK DR'), /multiple distinct parcels/);
assert.throws(() => selectMartinCandidate([{ ...audited, PCNLink: '123' }], '1009 SW SAND OAK DR'), /invalid parcel/);
assert.equal(selectMartinCandidate([audited], '1009 SW SAND OAK DR #2'), undefined);
assert.equal(formatMartinStreet('4886 Southeast Askew Avenue'), '4886 SE ASKEW AVE');
assert.equal(formatMartinStreet('6980 se Winged foot dr'), '6980 SE WINGED FOOT DR');
assert.equal(formatMartinStreet('3200 SE Aster Lane'), '3200 SE ASTER LN');
for (const address of ['2929 SE Ocean Blvd #120-5', '2929 Southeast Ocean Boulevard UNIT 120-5', '2929 SE Ocean Blvd APT 120-5', '2929 SE Ocean Blvd 120-5']) {
  assert.equal(formatMartinStreet(address), '2929 SE OCEAN BLVD 120-5');
  assert(sameStreet(address, '2929 SE OCEAN BLVD 120-5'));
}
assert.equal(formatMartinStreet('123 Main Street # 002A'), '123 MAIN ST 002A');
assert.equal(formatMartinStreet('15741 63rd Place North'), '15741 63RD PL N');
assert.equal(formatMartinStreet('123 State Road 7'), '123 STATE RD 7');
const condo = { ...audited, SitusAddress: '2929 SE OCEAN BLVD 120-5 STUART FL', SitusCity: 'STUART' };
assert.equal(selectMartinCandidate([condo], '2929 SE OCEAN BLVD #120-5').ain, '22929');
assert.equal(selectMartinCandidate([condo], '2929 SE OCEAN BLVD #120-6'), undefined);
const site = parseMartinSiteAddress('1009 SW SAND OAK DR\nPALM CITY FL, 34990');
assert.deepEqual(site, { street: '1009 SW SAND OAK DR', city: 'PALM CITY', zip: '34990' });
assert.deepEqual(parseMartinSiteAddress('1009 SW SAND OAK DR PALM CITY FL, 34990', 'PALM CITY'), site);
assert.throws(() => parseMartinSiteAddress('1009 SW SAND OAK DR\nPALM CITY FL'), /could not be verified/);
assert.equal(checkPropertyAddress({street: site.street, city: 'PALM CITY', zip: '34991'}, site).status, 'address_mismatch');
assert.equal(checkPropertyAddress({street: site.street, city: 'STUART', zip: '34990'}, site).suggestedAddress.city, 'PALM CITY');
assert.throws(() => checkPropertyAddress({street: '1009 SW SAND OAK DR #1'}, site), /does not match/);
assert.equal(normalizeMartinOwners(['KONOPELKO DOUGLAS', 'KONOPELKO TRISHA']), 'DOUGLAS & TRISHA KONOPELKO');
assert.equal(normalizeMartinOwners(['SMITH JOHN M', 'SMITH JANE S', 'SMITH ROBERT']), 'JOHN & JANE SMITH');
assert.equal(normalizeMartinOwners(['SMITH JOHN M', 'DOE JANE S']), 'JOHN SMITH & JANE DOE');
assert.equal(normalizeMartinOwners(['SMITH JOHN M', 'SMITH JOHN M TR']), 'JOHN SMITH');
assert.equal(normalizeMartinOwners(['SMITH JOHN M TRUST']), 'JOHN SMITH');
assert.equal(normalizeMartinOwners(['A & B PROPERTY HOLDINGS LLC']), 'A & B PROPERTY HOLDINGS LLC');
assert.equal(normalizeMartinOwners(['A B PROPERTY HOLDINGS L.L.C.']), 'A B PROPERTY HOLDINGS L.L.C.');
assert.equal(normalizeMartinOwners(['SMITH, JOHN M']), 'JOHN SMITH');
assert.equal(parseMartinYear('1997'), 1997);
assert.equal(parseMartinYear('N/A'), undefined);
assert.equal(parseMartinYear('9999'), undefined);
// Optional: pass the extracted audit's network-assets/0089.json to validate the actual response.
if (process.argv[2]) {
  const data = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const candidate = selectMartinCandidate(data.records, '1009 SW SAND OAK DR');
  assert.equal(candidate.pin, audited.PIN);
  assert.equal(normalizeMartinOwners([data.records[0].PrimaryOwner, data.records[0].SecondaryOwner]), 'DOUGLAS & TRISHA KONOPELKO');
  assert.equal(data.records[0].LegalDescription.trim(), "HUNTER'S CREEK, A P.U.D., LOT 42");
  console.log('Captured Martin JSON verified.');
}
console.log('Martin address, unit, parcel, owner, locality correction and year checks passed.');
