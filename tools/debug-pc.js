'use strict';
/** Diagnostic: what OneTrust preference-centre launchers exist, and does the PC open?
 *  Run: node tools/debug-pc.js <url> */
const playwright = require('playwright');
const OT = require('../src/onetrust.js');
const cmp = require('../src/cmp.js');
const { probeScript } = require('../src/probe.js');

(async () => {
  const url = process.argv[2];
  if (!url) {
    console.error('usage: node tools/debug-pc.js <url>');
    process.exit(2);
  }
  const browser = await playwright.chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(probeScript);
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await cmp.waitForBanner(page, 12000);
  await page.waitForTimeout(4000);

  console.log('\n--- before any choice ---');
  await dump(page);

  const detected = await cmp.detectCmp(page);
  console.log('detected:', detected.join(', '));
  const applied = await cmp.applyConsent(page, 'performance_opt_out', detected, {});
  console.log('\napplied ok=' + applied.ok + ' via ' + (applied.method || applied.reason));
  await page.waitForTimeout(3000);

  console.log('\n--- after the choice was saved ---');
  await dump(page);

  const shown = await OT.showPerformanceCategory(page, ['C0002', 'BG152']);
  console.log('\nshowPerformanceCategory:', JSON.stringify(shown));

  await browser.close();
})();

async function dump(page) {
  const info = await page.evaluate(() => {
    const sels = [
      '#onetrust-pc-sdk',
      '#onetrust-banner-sdk',
      '#onetrust-pc-btn-handler',
      '.ot-sdk-show-settings',
      '#ot-sdk-btn',
      '#ot-sdk-btn-floating',
      '.ot-floating-button__open',
      '.ot-floating-button',
      '[aria-label*="cookie" i]',
      '[title*="Manage Cookie" i]',
    ];
    const out = {};
    for (const s of sels) {
      let els = [];
      try {
        els = Array.from(document.querySelectorAll(s));
      } catch (e) {}
      out[s] = els.map((e) => {
        const r = e.getBoundingClientRect();
        const cs = getComputedStyle(e);
        return {
          tag: e.tagName.toLowerCase(),
          w: Math.round(r.width),
          h: Math.round(r.height),
          disp: cs.display,
          vis: cs.visibility,
          text: (e.innerText || '').trim().slice(0, 40),
        };
      });
    }
    const pc = document.querySelector('#onetrust-pc-sdk');
    return {
      sels: out,
      pcToggles: pc ? pc.querySelectorAll('input[id^="ot-group-id-"], input[data-optanongroupid]').length : -1,
      OneTrustApi: window.OneTrust
        ? Object.keys(window.OneTrust).filter((k) => typeof window.OneTrust[k] === 'function').join(', ')
        : 'none',
      activeGroups: window.OnetrustActiveGroups || '',
    };
  });
  for (const [sel, els] of Object.entries(info.sels)) {
    if (!els.length) continue;
    console.log('  ' + sel + ' ->');
    for (const e of els.slice(0, 3)) {
      console.log(
        '      <' + e.tag + '> ' + e.w + 'x' + e.h + ' ' + e.disp + '/' + e.vis + ' "' + e.text.replace(/\n/g, ' ') + '"'
      );
    }
  }
  console.log('  pc toggles in DOM:', info.pcToggles);
  console.log('  activeGroups:', JSON.stringify(info.activeGroups));
  console.log('  OneTrust fns:', info.OneTrustApi.slice(0, 220));
}
