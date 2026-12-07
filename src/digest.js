'use strict';
/** Print a compact digest of a results.json file. Run: node src/digest.js <results.json> */
const fs = require('fs');
const file = process.argv[2] || 'output/results.json';
const run = JSON.parse(fs.readFileSync(file, 'utf8'));

for (const site of run.sites) {
  console.log('\n=============================================================');
  console.log('SITE: ' + site.url + '   overall=' + (site.summary || {}).overall);
  console.log('CMP: ' + (site.summary || {}).cmp);
  if (site.error) console.log('SITE ERROR: ' + String(site.error).split('\n')[0]);
  for (const sc of site.scenarios) {
    console.log('\n  SCENARIO ' + sc.label + (sc.error ? '  [ERROR: ' + String(sc.error).split('\n')[0] + ']' : ''));
    console.log('    consent: ' + ((sc.consent && sc.consent.adapter) || '-') + ' -> ' + ((sc.consent && sc.consent.method) || 'FAILED'));
    for (const st of sc.steps) {
      console.log(
        '    [' + st.verdict.padEnd(7) + '] ' + st.title +
        '\n              url: ' + st.url +
        '\n              expect=' + (st.expectPV === null ? 'observe' : st.expectPV ? 'PV' : 'NO PV') + '  pvCount=' + st.pvCount
      );
      for (const p of st.pageViews || []) console.log('              PV: ' + p.summary);
      const others = (st.beacons || []).filter((b) => b.type !== 'page_view');
      const seen = new Set();
      for (const b of others) {
        if (seen.has(b.summary)) continue;
        seen.add(b.summary);
        if (seen.size > 6) break;
        console.log('              ..  ' + b.summary);
      }
      const kinds = {};
      for (const e of st.pageEvents || []) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
      if (Object.keys(kinds).length)
        console.log('              js: ' + Object.entries(kinds).map(([k, v]) => k + ' x' + v).join(', '));
      for (const n of st.notes || []) console.log('              note: ' + n);
    }
  }
}
