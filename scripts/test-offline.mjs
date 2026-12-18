import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const files = ['test-address-normalization.mjs','test-palm-beach-special.mjs','test-broward-parser.mjs','test-broward-new-website.mjs','test-broward-flow.mjs','test-martin-parser.mjs','test-saint-lucie-parser.mjs','test-saint-lucie-flow.mjs','test-browser-mode.mjs'];
let failed = 0;
for (const name of files) {
  console.log(`\n--- ${name} ---`);
  const result = spawnSync(process.execPath,[fileURLToPath(new URL(name,import.meta.url))],{stdio:'inherit'});
  if (result.status !== 0) { failed++; console.error(`FAILED: ${name}`,result.error || result.signal || ''); }
}
console.log(`\nOffline checks: ${files.length-failed}/${files.length} suites passed.`);
process.exitCode = failed ? 1 : 0;
