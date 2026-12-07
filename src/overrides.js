'use strict';
/**
 * Per-site overrides.
 *
 * The generic adapters cover most sites, but a custom-built consent banner or an
 * unusual search widget sometimes needs to be pointed at directly. Add an entry keyed
 * by hostname or registrable domain in config/overrides.json and it wins over the
 * heuristics for that site only.
 */

const fs = require('fs');
const path = require('path');

let CACHE = null;

function loadOverrides(file) {
  if (CACHE && !file) return CACHE;
  const target = file || path.join(__dirname, '..', 'config', 'overrides.json');
  let data = {};
  if (fs.existsSync(target)) {
    try {
      const raw = fs.readFileSync(target, 'utf8').replace(/^﻿/, '');
      data = JSON.parse(raw);
    } catch (e) {
      console.error('Warning: could not parse ' + target + ' (' + e.message + '); overrides ignored.');
      data = {};
    }
  }
  // Strip comment keys so the file can document itself.
  const clean = {};
  for (const k of Object.keys(data)) {
    if (/^(\/\/|#|_)/.test(k)) continue;
    clean[k.toLowerCase()] = data[k];
  }
  if (!file) CACHE = clean;
  return clean;
}

function registrable(host) {
  const p = String(host).split('.').filter(Boolean);
  if (p.length <= 2) return p.join('.');
  const two = /^(co|com|net|org|gov|edu|ac|or|ne|go)\.[a-z]{2}$/i;
  return two.test(p.slice(-2).join('.')) ? p.slice(-3).join('.') : p.slice(-2).join('.');
}

/** Resolve the override block for a site URL: exact host first, then registrable domain. */
function overrideFor(siteUrl, file) {
  const all = loadOverrides(file);
  let host = '';
  try {
    host = new URL(siteUrl).hostname.toLowerCase();
  } catch {
    return {};
  }
  const candidates = [host, host.replace(/^www\./, ''), registrable(host)];
  for (const c of candidates) {
    if (all[c]) return Object.assign({ _matchedKey: c }, all[c]);
  }
  return {};
}

function asList(v) {
  if (!v) return [];
  return Array.isArray(v) ? v.filter(Boolean) : [v];
}

module.exports = { loadOverrides, overrideFor, asList, registrable };
