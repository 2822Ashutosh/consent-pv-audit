'use strict';
/** Diagnostic: what search inputs and analytics script tags exist on a page.
 *  Run: node tools/debug-page.js <url> [secondUrl] */
const playwright = require('playwright');
const OT = require('../src/onetrust.js');

(async () => {
  const url = process.argv[2];
  if (!url) {
    console.error('usage: node tools/debug-page.js <url> [urlAfterSearch]');
    process.exit(2);
  }
  const browser = await playwright.chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  for (const target of [url, process.argv[3]].filter(Boolean)) {
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((e) => console.log('nav: ' + e.message));
    await page.waitForTimeout(8000);

    console.log('\n################ ' + page.url());

    const scan = await OT.scanScriptGating(page);
    const list = scan.scripts || [];
    console.log(
      '\n-- scanScriptGating: ' + list.length + ' vendor match(es), ' + scan.totalScripts +
        ' script tags, ' + scan.otBlockedCount + ' OneTrust-blocked, OT present=' + scan.otPresent
    );
    for (const n of OT.summariseGating(scan)) console.log('   NOTE: ' + n);
    for (const s of list.slice(0, 12)) {
      console.log('   ' + s.vendor + ' | gated=' + s.gated + ' cat=' + (s.categories || '-') + ' type=' + (s.type || '-') + ' | ' + s.src.slice(0, 90));
    }

    const allScripts = await page.evaluate(() =>
      Array.from(document.querySelectorAll('script')).map((s) => ({
        src: (s.src || '').slice(0, 110),
        type: s.getAttribute('type') || '',
        cls: String(s.className || '').slice(0, 60),
        inline: s.src ? '' : (s.textContent || '').slice(0, 60).replace(/\s+/g, ' '),
      }))
    );
    console.log('\n-- total <script> tags: ' + allScripts.length);
    const interesting = allScripts.filter((s) =>
      /tagmanager|gtm|gtag|analytics|tiqcdn|utag|adobedtm|appmeasurement|alloy|omtrdc/i.test(s.src + s.inline + s.cls)
    );
    console.log('-- analytics-looking tags: ' + interesting.length);
    for (const s of interesting.slice(0, 12)) {
      console.log('   src=' + (s.src || '(inline) ' + s.inline) + ' | type=' + (s.type || '-') + ' | class=' + (s.cls || '-'));
    }

    const inputs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input,textarea,[role="searchbox"],[contenteditable="true"]')).map((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || '',
          name: el.getAttribute('name') || '',
          id: el.id || '',
          ph: el.getAttribute('placeholder') || '',
          aria: el.getAttribute('aria-label') || '',
          cls: String(el.className || '').slice(0, 50),
          visible: r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.display !== 'none',
        };
      })
    );
    const searchy = inputs.filter((i) =>
      /search|^q$|^s$/i.test(i.type + ' ' + i.name + ' ' + i.id + ' ' + i.ph + ' ' + i.aria + ' ' + i.cls)
    );
    console.log('\n-- search-like inputs: ' + searchy.length + ' (of ' + inputs.length + ' inputs)');
    for (const i of searchy.slice(0, 10)) {
      console.log('   <' + i.tag + ' type=' + (i.type || '-') + ' name=' + (i.name || '-') + ' id=' + (i.id || '-') +
        ' placeholder="' + i.ph + '" aria="' + i.aria + '"> visible=' + i.visible + ' class=' + i.cls);
    }

    const toggles = await page.evaluate(() =>
      Array.from(document.querySelectorAll('button,a,[role="button"]'))
        .filter((el) => /search/i.test((el.getAttribute('aria-label') || '') + ' ' + (el.className || '') + ' ' + (el.id || '')))
        .slice(0, 8)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            aria: el.getAttribute('aria-label') || '',
            cls: String(el.className || '').slice(0, 50),
            id: el.id || '',
            visible: r.width > 2 && r.height > 2,
          };
        })
    );
    console.log('\n-- search toggles: ' + toggles.length);
    for (const t of toggles) console.log('   <' + t.tag + ' aria="' + t.aria + '" id=' + (t.id || '-') + '> visible=' + t.visible + ' class=' + t.cls);
  }

  await browser.close();
})();
