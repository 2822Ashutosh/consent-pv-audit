'use strict';
/**
 * Diagnostic: load a page and print every request the classifier recognises, plus any
 * request that *looks* analytics-ish but was not classified — which is how you find a
 * vendor endpoint the detector is missing.
 *
 * Run: node tools/probe-site.js https://www.example.com [waitMs]
 */
const playwright = require('playwright');
const { classify } = require('../src/detect.js');
const { probeScript } = require('../src/probe.js');

const SUSPICIOUS =
  /collect|analytics|metrics|beacon|track|tag|telemetry|\/ee\/|\/b\/ss\/|omtrdc|demdex|tiqcdn|tealium|adobedc|adobedtm|sstats|smetrics|dpm\./i;

(async () => {
  const url = process.argv[2];
  const waitMs = parseInt(process.argv[3], 10) || 15000;
  if (!url) {
    console.error('usage: node tools/probe-site.js <url> [waitMs]');
    process.exit(2);
  }

  const browser = await playwright.chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(probeScript);

  const known = [];
  const unknown = [];
  ctx.on('request', (req) => {
    let u = '';
    try {
      u = req.url();
    } catch {
      return;
    }
    let post = null;
    try {
      post = req.postData();
    } catch {}
    if (!post) {
      try {
        const b = req.postDataBuffer();
        if (b && b.length) post = b.toString('utf8');
      } catch {}
    }
    let method = 'GET';
    try {
      method = req.method();
    } catch {}
    const c = classify(u, post, method);
    if (c) known.push(method + ' ' + c.summary);
    else if (SUSPICIOUS.test(u)) unknown.push(method + ' ' + u.slice(0, 180));
  });

  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => {
    console.log('navigation issue: ' + e.message);
  });
  await page.waitForTimeout(waitMs);

  const globals = await page
    .evaluate(() => ({
      href: location.href,
      utag: typeof window.utag,
      utagVersion: window.utag && window.utag.cfg ? String(window.utag.cfg.v || '') : '',
      s_appmeasurement: typeof window.s,
      s_account: window.s && window.s.account ? String(window.s.account) : '',
      alloy: typeof window.alloy,
      alloyNS: window.__alloyNS || null,
      adobeDataLayer: Array.isArray(window.adobeDataLayer) ? window.adobeDataLayer.length : null,
      digitalData: typeof window.digitalData,
      utag_data: typeof window.utag_data,
      OneTrust: typeof window.OneTrust,
      probeEvents: window.__CPA__ ? window.__CPA__.events.map((e) => e.kind) : null,
    }))
    .catch((e) => ({ error: e.message }));

  console.log('\n=== page globals ===');
  console.log(JSON.stringify(globals, null, 2));

  console.log('\n=== classified requests (' + known.length + ') ===');
  const counts = {};
  for (const k of known) counts[k] = (counts[k] || 0) + 1;
  for (const [k, n] of Object.entries(counts)) console.log('  x' + n + '  ' + k);

  console.log('\n=== unclassified but analytics-looking (' + unknown.length + ') ===');
  const seen = new Set();
  for (const u of unknown) {
    const key = u.split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    console.log('  ' + u);
  }

  await browser.close();
})();
