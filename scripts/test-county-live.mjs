// Sequential tests; each case uses a fresh browser, and failures do not stop other counties.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const [county='all',...flags]=process.argv.slice(2);
const suites={palmbeach:['test-palm-beach-live.mjs'],broward:['test-broward-live.mjs'],martin:['test-martin-live.mjs','--baseline','--bonus'],saintlucie:['test-saint-lucie-live.mjs']};
if(county!=='all'&&!Object.hasOwn(suites,county))throw Error('Choose palmbeach, broward, martin, saintlucie or all.');
let failed=0;const selected=county==='all'?Object.keys(suites):[county];
for(const name of selected){
  const [script,...defaults]=suites[name];console.log(`\n=== ${name.toUpperCase()} ===`);
  const result=spawnSync(process.execPath,[fileURLToPath(new URL(script,import.meta.url)),...defaults,...flags],{stdio:'inherit'});
  if(result.status!==0){failed++;console.error(`CHECK REQUIRED: ${name}`,result.error||result.signal||'');}
}
console.log(`County live suites: ${selected.length-failed}/${selected.length} passed.`);process.exitCode=failed?1:0;
