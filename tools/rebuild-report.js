'use strict';
/** Regenerate report.html / report.xlsx from an existing results.json without re-auditing.
 *  Run: node tools/rebuild-report.js output/run-xxxx/results.json */
const fs = require('fs');
const path = require('path');
const { writeReports } = require('../src/report.js');

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/rebuild-report.js <path/to/results.json>');
  process.exit(2);
}
const abs = path.resolve(file);
const run = JSON.parse(fs.readFileSync(abs, 'utf8'));
const root = path.dirname(abs);
(async () => {
  const out = await writeReports(run, { root, screenshots: path.join(root, 'screenshots') }, {
    pdf: process.argv.indexOf('--no-pdf') === -1,
  });
  console.log('rebuilt:');
  console.log('  ' + out.html);
  if (out.xlsx) console.log('  ' + out.xlsx);
  else console.log('  Excel failed: ' + out.xlsxError);
  if (out.pdf) console.log('  ' + out.pdf);
  else if (out.pdfError) console.log('  PDF failed: ' + out.pdfError);
})();
