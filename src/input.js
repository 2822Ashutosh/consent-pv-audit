'use strict';
/** Load the list of site URLs from a single --url, or from an Excel/CSV/TXT file. */

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const URL_COLUMN_HINTS = /^(url|urls|site|sites|website|websites|domain|domains|link|links|page|homepage)$/i;

/** localhost, *.localhost, 127.x.x.x and ::1 are valid audit targets — staging builds live there. */
const LOCAL_HOST_RE = /^(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;

function isLocalHostname(h) {
  return LOCAL_HOST_RE.test(h) || /\.localhost$/i.test(h);
}

function normalizeUrl(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  s = s.replace(/^["']|["']$/g, '');
  if (/^#/.test(s)) return null;

  if (!/^https?:\/\//i.test(s)) {
    if (!/^[a-z0-9[]/i.test(s)) return null;
    const hostPart = s.split(/[/?#]/)[0].replace(/:\d+$/, '');
    const local = isLocalHostname(hostPart);
    if (!local && !/\./.test(s)) return null;
    // A local address almost never speaks https, so do not force it to.
    s = (local ? 'http://' : 'https://') + s;
  }

  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (!u.hostname.includes('.') && !isLocalHostname(u.hostname)) return null;
    return u.href;
  } catch {
    return null;
  }
}

function fromSheet(ws) {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '' });
  if (!rows.length) return [];
  const out = [];

  // Find a header cell that names a URL column; otherwise scan every cell.
  const header = rows[0].map((c) => String(c).trim());
  let col = header.findIndex((h) => URL_COLUMN_HINTS.test(h));
  if (col === -1) {
    col = header.findIndex((h) => /url|site|domain|link/i.test(h));
  }

  if (col !== -1) {
    for (let r = 1; r < rows.length; r++) {
      const v = normalizeUrl(rows[r][col]);
      if (v) out.push(v);
    }
    // Header row itself may already be data (file without headers).
    const maybe = normalizeUrl(header[col]);
    if (maybe && !URL_COLUMN_HINTS.test(header[col]) && !/url|site|domain|link/i.test(header[col])) {
      out.unshift(maybe);
    }
    if (out.length) return out;
  }

  // Fallback: any cell that looks like a URL or host.
  for (const row of rows) {
    for (const cell of row) {
      const v = normalizeUrl(cell);
      if (v) out.push(v);
    }
  }
  return out;
}

function loadFromFile(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error('Input file not found: ' + abs);
  const ext = path.extname(abs).toLowerCase();

  if (ext === '.txt') {
    return fs
      .readFileSync(abs, 'utf8')
      .split(/\r?\n/)
      .map(normalizeUrl)
      .filter(Boolean);
  }

  const wb = XLSX.readFile(abs, { cellDates: false });
  let urls = [];
  for (const name of wb.SheetNames) {
    urls = urls.concat(fromSheet(wb.Sheets[name]));
  }
  return urls;
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const u of list) {
    const k = u.replace(/\/$/, '').toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(u);
  }
  return out;
}

function loadSites({ url, file }) {
  let list = [];
  if (url) {
    const arr = Array.isArray(url) ? url : [url];
    for (const u of arr) {
      const n = normalizeUrl(u);
      if (!n) throw new Error('Not a usable URL: ' + u);
      list.push(n);
    }
  }
  if (file) list = list.concat(loadFromFile(file));
  list = dedupe(list);
  if (!list.length) throw new Error('No usable URLs found. Pass --url <site> or --file <sites.xlsx>');
  return list;
}

module.exports = { loadSites, normalizeUrl, loadFromFile };
