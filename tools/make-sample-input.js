'use strict';
/** Writes input/sites.sample.xlsx — a template site list. Run: node tools/make-sample-input.js */
const path = require('path');
const XLSX = require('xlsx');

const rows = [
  ['url', 'notes (optional column, ignored by the tool)'],
  ['https://www.example.com', 'replace these rows with your own sites'],
  ['https://www.anothersite.com', ''],
  ['thirdsite.co.in', 'protocol is optional'],
];

const wb = XLSX.utils.book_new();
const ws = XLSX.utils.aoa_to_sheet(rows);
ws['!cols'] = [{ wch: 46 }, { wch: 46 }];
XLSX.utils.book_append_sheet(wb, ws, 'Sites');

const out = path.join(__dirname, '..', 'input', 'sites.sample.xlsx');
XLSX.writeFile(wb, out);
console.log('wrote ' + out);
