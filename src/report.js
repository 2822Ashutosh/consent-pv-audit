'use strict';
/**
 * Deliverables pipeline: results.json, a self-contained report.html, the formatted
 * workbook (src/workbook.js) and the PDF printed from the HTML (src/pdf.js).
 */

const fs = require('fs');
const path = require('path');
const { writeWorkbook } = require('./workbook.js');
const { writePdf } = require('./pdf.js');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

const VERDICT_CLASS = {
  PASS: 'v-pass',
  FAIL: 'v-fail',
  WARN: 'v-warn',
  INFO: 'v-info',
  SKIPPED: 'v-skip',
  BLOCKED: 'v-block',
  INCONCLUSIVE: 'v-warn',
  INCOMPLETE: 'v-warn',
};

/* ------------------------------------------------------------------ *
 * HTML
 * ------------------------------------------------------------------ */
/** Colour the page-view count by whether it matches what the step expected. */
function pvClass(st) {
  if (st.expectPV === null || st.expectPV === undefined) return '';
  if (st.expectPV) return st.pvCount > 0 ? 'good' : 'bad';
  return st.pvCount === 0 ? 'good' : 'bad';
}

function stepHtml(site, sc, st) {
  const expectation =
    st.expectPV === null || st.expectPV === undefined
      ? 'Observation only'
      : st.expectPV
        ? 'Page view MUST fire'
        : 'NO page view allowed';

  const pvList = (st.pageViews || [])
    .map((p) => '<li class="bad">' + esc(p.summary) + '</li>')
    .join('');
  const beaconList = (st.beacons || [])
    .map(
      (b) =>
        '<li class="' +
        (b.type === 'page_view' ? 'bad' : '') +
        '"><code>' +
        esc(b.type) +
        '</code> ' +
        esc(b.summary) +
        '<div class="u">' +
        esc(b.method + ' ' + b.url) +
        '</div></li>'
    )
    .join('');
  const evList = (st.pageEvents || [])
    .map(
      (e) =>
        '<li><code>' +
        esc(e.kind) +
        '</code> <span class="u">' +
        esc(e.url) +
        '</span>' +
        (e.detail ? '<pre>' + esc(JSON.stringify(e.detail).slice(0, 600)) + '</pre>' : '') +
        '</li>'
    )
    .join('');

  return `
  <div class="step">
    <div class="step-head">
      <span class="badge ${VERDICT_CLASS[st.verdict] || 'v-info'}">${esc(st.verdict)}</span>
      <h4>${esc(st.title)}</h4>
    </div>
    <table class="kv">
      <tr><th>URL at this step</th><td><a href="${esc(st.url)}" target="_blank" rel="noreferrer">${esc(st.url)}</a></td></tr>
      <tr><th>Expectation</th><td>${esc(expectation)}</td></tr>
      <tr><th>Page views detected</th><td><b class="${pvClass(st)}">${st.pvCount}</b></td></tr>
      ${st.undecodedCount ? `<tr><th>Undecoded analytics hits</th><td><b class="bad">${st.undecodedCount}</b> — event type unreadable, verify by hand</td></tr>` : ''}
    </table>
    ${(st.notes || []).length ? '<ul class="notes">' + st.notes.map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul>' : ''}
    ${
      st.screenshot
        ? `<a class="shot" href="${esc(st.screenshot)}" target="_blank" title="open the full-resolution screenshot"><img loading="lazy" src="${esc(st.screenshotJpg || st.screenshot)}" alt="${esc(st.title)}"></a>`
        : '<p class="u">no screenshot captured</p>'
    }
    ${pvList ? '<details open><summary>Page view beacons (' + (st.pageViews || []).length + ')</summary><ul class="bl">' + pvList + '</ul></details>' : ''}
    ${beaconList ? '<details><summary>All tracker beacons (' + (st.beacons || []).length + ')</summary><ul class="bl">' + beaconList + '</ul></details>' : ''}
    ${evList ? '<details><summary>Tag-manager calls in page (' + (st.pageEvents || []).length + ')</summary><ul class="bl">' + evList + '</ul></details>' : ''}
  </div>`;
}

/** Category-by-category proof that the consent choice actually landed. */
function verificationHtml(consent) {
  const v = consent.verification;
  if (!v || !Array.isArray(v.rows) || !v.rows.length) return '';
  const rows = v.rows
    .map(
      (r) => `<tr class="${r.ok ? '' : 'row-bad'}">
        <td><code>${esc(r.id)}</code></td>
        <td>${esc(r.name || '')}</td>
        <td>${r.want ? 'ON' : 'OFF'}</td>
        <td class="${r.ok ? 'good' : 'bad'}">${r.got ? 'ON' : 'OFF'}</td>
        <td>${r.cookie === null || r.cookie === undefined ? '&mdash;' : r.cookie ? 'ON' : 'OFF'}</td>
        <td>${r.critical ? '<b>decisive</b>' : 'advisory'}</td>
        <td>${
          r.alwaysActive ? 'always active' : r.ok ? 'ok' : r.notSettable ? 'not settable on this site' : 'MISMATCH'
        }</td>
      </tr>`
    )
    .join('');
  return `
    <details class="verify" ${v.ok ? '' : 'open'}>
      <summary>Consent verification &mdash; ${v.ok ? 'all categories took the requested value' : esc(v.reason || 'mismatch')}</summary>
      <table class="mini">
        <thead><tr><th>Group</th><th>Name</th><th>Requested</th><th>Active</th><th>Cookie</th><th>Weight</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${v.advisoryReason ? '<p class="u">' + esc(v.advisoryReason) + '</p>' : ''}
      <p class="u">OnetrustActiveGroups at the time of the check: <code>${esc(v.activeRaw || '(empty)')}</code></p>
      <p class="u">Only the <b>decisive</b> categories decide whether consent counts as applied: anything that had to be switched OFF, plus the performance category itself.</p>
    </details>`;
}

/** Which analytics tags the consent platform can actually hold back. */
function gatingHtml(scan) {
  if (!scan) return '';
  const list = Array.isArray(scan) ? scan : scan.scripts || [];
  const meta = Array.isArray(scan) ? {} : scan;
  if (!list.length) {
    if (!meta.otPresent) return '';
    return `
    <details class="verify">
      <summary>Tag gating &mdash; no analytics script tag identified in the markup</summary>
      <p class="u">${meta.totalScripts || 0} script tag(s) on the page, ${
        meta.otBlockedCount || 0
      } of them held by OneTrust. The analytics tags are most likely injected from a first-party loader or a worker, so consent control cannot be judged from the markup here &mdash; the beacon results below are what counts.</p>
    </details>`;
  }
  const ungated = list.filter((s) => !s.gated && !s.otIgnored).length;
  const rows = list
    .map(
      (s) => `<tr class="${s.gated || s.otIgnored ? '' : 'row-bad'}">
        <td>${esc(s.vendor)}</td>
        <td class="${s.gated ? 'good' : s.otIgnored ? '' : 'bad'}">${
          s.gated ? 'gated' + (s.categories ? ' (' + esc(s.categories) + ')' : '') : s.otIgnored ? 'ot-ignored' : 'NOT GATED'
        }</td>
        <td><code>${esc(s.type || '(none)')}</code></td>
        <td class="u">${esc(s.src)}</td>
      </tr>`
    )
    .join('');
  return `
    <details class="verify" ${ungated ? 'open' : ''}>
      <summary>Tag gating &mdash; ${list.length} analytics script tag(s), ${
        ungated ? '<b class="bad">' + ungated + ' not under consent control</b>' : 'all under consent control'
      }</summary>
      <table class="mini">
        <thead><tr><th>Vendor</th><th>Consent control</th><th>type</th><th>Source</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="u">A tag with no <code>optanon-category-*</code> class and a live <code>type</code> cannot be stopped by the consent platform at all &mdash; only logic inside the tag itself can hold it back.</p>
    </details>`;
}

function scenarioHtml(site, sc) {
  const fails = sc.steps.filter((s) => s.verdict === 'FAIL').length;
  const v = sc.error ? 'BLOCKED' : fails ? 'FAIL' : 'PASS';
  const consent = sc.consent || {};
  const ver = consent.verification;
  return `
  <section class="scenario">
    <div class="sc-head">
      <span class="badge ${VERDICT_CLASS[v]}">${v}</span>
      <h3>${esc(sc.label)}</h3>
    </div>
    <p class="why">${esc(sc.why || '')}</p>
    <table class="kv">
      <tr><th>CMP detected</th><td>${esc((sc.cmp && sc.cmp.detected && sc.cmp.detected.join(', ')) || 'not detected')}</td></tr>
      <tr><th>Banner found</th><td>${sc.cmp && sc.cmp.bannerVisible ? esc(sc.cmp.bannerSelector) : 'no'}</td></tr>
      <tr><th>Consent applied by</th><td>${esc(consent.adapter || '-')} &mdash; <code>${esc(consent.method || 'failed')}</code></td></tr>
      <tr><th>Consent verified</th><td>${
        ver
          ? ver.ok
            ? '<span class="good">yes &mdash; every category matches what was requested</span>'
            : '<span class="bad">NO &mdash; ' + esc(ver.reason) + '</span>'
          : consent.consentRecordChanged === false
            ? '<span class="bad">not verified, and the stored consent record did not change</span>'
            : 'not available for this platform' + (consent.consentRecordChanged ? ' (consent record did change)' : '')
      }</td></tr>
    </table>
    ${consent.downgradeReason ? '<p class="err">' + esc(consent.downgradeReason) + '</p>' : ''}
    ${verificationHtml(consent)}
    ${gatingHtml(sc.scriptGating)}
    ${sc.error ? '<p class="err">' + esc(sc.error) + '</p>' : ''}
    ${sc.steps.map((st) => stepHtml(site, sc, st)).join('')}
  </section>`;
}

function siteHtml(site) {
  const s = site.summary || {};
  return `
  <article class="site" id="site-${esc(site.slug)}">
    <div class="site-head">
      <span class="badge big ${VERDICT_CLASS[s.overall] || 'v-info'}">${esc(s.overall || '')}</span>
      <h2>${esc(site.url)}</h2>
    </div>
    <table class="kv">
      <tr><th>CMP</th><td>${esc(s.cmp || '')}</td></tr>
      <tr><th>Steps</th><td>${s.pass || 0} pass &middot; <b class="${s.fail ? 'bad' : ''}">${s.fail || 0} fail</b> &middot; ${s.warn || 0} warn &middot; ${s.skipped || 0} skipped &middot; ${s.blocked || 0} blocked</td></tr>
      <tr><th>Fires before any consent choice</th><td>${
        s.firesPageViewBeforeConsent
          ? '<span class="bad">YES &mdash; a page view leaves the browser on page load, while the banner is still on screen and nothing has been agreed to. This is a prior-consent breach in its own right, separate from how the site behaves after a choice is made.</span>'
          : '<span class="good">no &mdash; nothing fired before the banner was answered</span>'
      }</td></tr>
      <tr><th>Control (page view fires under Accept All)</th><td>${
        s.controlPageViewSeenOnAccept === null || s.controlPageViewSeenOnAccept === undefined
          ? 'not tested'
          : s.controlPageViewSeenOnAccept
            ? '<span class="good">yes — so a missing page view under Reject All is meaningful</span>'
            : '<span class="bad">NO — no page view fired even with full consent, so the reject results prove nothing. Check tagging before reading this report.</span>'
      }</td></tr>
      ${(s.failures || []).length ? '<tr><th>Failures</th><td><ul class="notes">' + s.failures.map((f) => '<li class="bad">' + esc(f) + '</li>').join('') + '</ul></td></tr>' : ''}
    </table>
    ${site.scenarios.map((sc) => scenarioHtml(site, sc)).join('')}
  </article>`;
}

function writeHtml(run, file) {
  const totals = run.sites.reduce(
    (a, s) => {
      const x = s.summary || {};
      a.pass += x.pass || 0;
      a.fail += x.fail || 0;
      a.warn += x.warn || 0;
      if (x.overall === 'FAIL') a.sitesFail++;
      else if (x.overall === 'PASS') a.sitesPass++;
      else a.sitesOther++;
      return a;
    },
    { pass: 0, fail: 0, warn: 0, sitesPass: 0, sitesFail: 0, sitesOther: 0 }
  );

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Consent vs Page View audit</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  :root{
    --bg:#fafafa; --card:#ffffff; --raised:#f4f4f5; --ink:#18181b; --muted:#71717a; --line:#e4e4e7;
    --accent:#4f46e5; --accent-soft:#eef2ff;
    --pass:#15803d; --pass-bg:#dcfce7; --fail:#dc2626; --fail-bg:#fee2e2;
    --warn:#b45309; --warn-bg:#fef3c7; --info:#475569; --info-bg:#f1f5f9;
    --shadow:0 1px 2px rgba(24,24,27,.06);
    --font:"Inter",ui-sans-serif,system-ui,-apple-system,"Segoe UI Variable Display","Segoe UI",Roboto,Arial,sans-serif;
    --mono:ui-monospace,"Cascadia Code",SFMono-Regular,Consolas,monospace;
  }
  @media (prefers-color-scheme:dark){
    :root:not([data-theme="light"]){
      --bg:#09090b; --card:#121214; --raised:#18181b; --ink:#fafafa; --muted:#a1a1aa; --line:#27272a;
      --accent:#818cf8; --accent-soft:#1e1b4b;
      --pass:#4ade80; --pass-bg:#052e16; --fail:#f87171; --fail-bg:#450a0a;
      --warn:#fbbf24; --warn-bg:#422006; --info:#94a3b8; --info-bg:#1e293b;
      --shadow:0 1px 3px rgba(0,0,0,.6);
    }
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased;
    font-family:var(--font);font-size:14px;line-height:1.55}
  .wrap{max-width:1100px;margin:0 auto;padding:28px 16px 80px}
  h1{font-size:27px;margin:0 0 6px;letter-spacing:-.4px;font-weight:650}
  h2{font-size:20px;margin:0}
  h3{font-size:17px;margin:0}
  h4{font-size:15px;margin:0}
  code{font-family:var(--mono);font-size:11.5px;background:var(--accent-soft);
    color:var(--accent);padding:1.5px 5px;border-radius:4px;font-weight:500}
  pre{font-family:var(--mono);font-size:10.5px;line-height:1.55;background:var(--raised);padding:9px;border-radius:7px;overflow:auto;margin:6px 0 0;color:var(--muted)}
  a{color:inherit}
  .lede{color:var(--muted);margin:0 0 22px}
  .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:0 0 26px}
  .tile{background:var(--card);border:1px solid var(--line);border-radius:11px;padding:14px 16px;box-shadow:var(--shadow)}
  .tile b{display:block;font-size:24px;line-height:1.2}
  .tile span{color:var(--muted);font-size:12px}
  table.idx{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);
    border-radius:11px;overflow:hidden;margin:0 0 30px;box-shadow:var(--shadow)}
  table.idx th,table.idx td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);font-size:13px;vertical-align:top}
  table.idx th{background:var(--raised);font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
  table.idx tr:last-child td{border-bottom:0}
  .site{background:var(--card);border:1px solid var(--line);border-radius:13px;padding:22px;margin:0 0 26px;box-shadow:var(--shadow)}
  .site-head,.sc-head,.step-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .site-head{margin-bottom:12px}
  .site-head h2{word-break:break-all}
  .scenario{border:1px solid var(--line);border-radius:11px;padding:16px;margin:16px 0 0;background:var(--raised)}
  .why{color:var(--muted);font-size:13px;margin:8px 0 10px}
  .step{border-top:1px solid var(--line);padding:14px 0 4px;margin-top:12px}
  .step-head{margin-bottom:8px}
  table.kv{border-collapse:collapse;width:100%;margin:6px 0 10px}
  table.kv th{text-align:left;width:230px;color:var(--muted);font-weight:500;font-size:12.5px;padding:3px 10px 3px 0;vertical-align:top}
  table.kv td{padding:3px 0;font-size:13px;word-break:break-word}
  .badge{display:inline-block;padding:2px 10px;border-radius:5px;font-size:11px;font-weight:700;letter-spacing:.05em;color:#fff;background:var(--info)}
  .badge.big{font-size:13px;padding:4px 12px}
  .badge{color:inherit}
  .v-pass{background:var(--pass-bg);color:var(--pass)}
  .v-fail{background:var(--fail-bg);color:var(--fail)}
  .v-warn{background:var(--warn-bg);color:var(--warn)}
  .v-info{background:var(--info-bg);color:var(--info)}
  .v-skip{background:var(--raised);color:var(--muted)}
  .v-block{background:var(--accent-soft);color:var(--accent)}
  .good{color:var(--pass);font-weight:600}
  .bad{color:var(--fail);font-weight:600}
  .err{color:var(--fail);font-size:12.5px;white-space:pre-wrap}
  ul.notes{margin:4px 0 10px;padding-left:20px;font-size:12.5px;color:var(--muted)}
  ul.bl{margin:8px 0 0;padding-left:18px;font-size:12px}
  ul.bl li{margin-bottom:7px;word-break:break-all}
  .u{color:var(--muted);font-size:11px;word-break:break-all}
  details{margin:8px 0 0;font-size:13px}
  summary{cursor:pointer;color:var(--muted);font-size:12.5px}
  details.verify{margin:10px 0 2px;border:1px solid var(--line);border-radius:9px;padding:11px 14px;background:var(--card)}
  details.verify summary{font-size:12.5px;color:var(--accent);font-weight:600;cursor:pointer}
  table.mini{width:100%;border-collapse:collapse;margin:9px 0 4px;font-size:11.5px}
  table.mini th{text-align:left;color:var(--muted);font-weight:600;padding:4px 7px;border-bottom:1px solid var(--line);
    text-transform:uppercase;letter-spacing:.03em;font-size:10.5px}
  table.mini td{padding:4px 7px;border-bottom:1px solid var(--line);vertical-align:top;word-break:break-all}
  table.mini tr:last-child td{border-bottom:0}
  table.mini tr.row-bad{background:rgba(179,38,30,.08)}
  a.shot{display:block;margin:10px 0 0;border:1px solid var(--line);border-radius:9px;overflow:hidden;background:#000;transition:border-color .15s}
  a.shot:hover{border-color:var(--accent)}
  a.shot img{display:block;width:100%;height:auto}
  @media print{
    body{background:#fff}
    .wrap{max-width:none;padding:0}
    .site{break-inside:auto;page-break-inside:auto;box-shadow:none;border-color:#d4d4d8}
    .scenario{break-inside:avoid-page}
    .step{break-inside:avoid;page-break-inside:avoid}
    .site-head{break-after:avoid;page-break-after:avoid}
    .sc-head,.step-head{break-after:avoid;page-break-after:avoid}
    a.shot img{max-height:300px;object-fit:contain;object-position:top}
    details{break-inside:avoid}
    details>summary{display:none}
    table.idx{break-inside:auto}
    table.idx tr{break-inside:avoid}
    .tiles{break-inside:avoid}
    a{color:inherit;text-decoration:none}
  }
</style></head><body><div class="wrap">
<h1>Consent vs Page View audit</h1>
<p class="lede">
  Tealium / Adobe Analytics page-view behaviour under each consent choice.
  Run ${esc(run.startedAt)} &middot; ${run.sites.length} site(s) &middot; engine ${esc(run.engine || 'chromium')}.
  Adobe rule applied: a <code>/b/ss/</code> hit <b>without</b> a <code>pe</code> parameter is a page view; <code>pe=lnk_*</code> is a link event and is not counted.
</p>

<div class="tiles">
  <div class="tile"><b class="good">${totals.sitesPass}</b><span>sites passed</span></div>
  <div class="tile"><b class="bad">${totals.sitesFail}</b><span>sites failed</span></div>
  <div class="tile"><b>${totals.sitesOther}</b><span>inconclusive / blocked</span></div>
  <div class="tile"><b class="good">${totals.pass}</b><span>checks passed</span></div>
  <div class="tile"><b class="bad">${totals.fail}</b><span>checks failed</span></div>
  <div class="tile"><b>${totals.warn}</b><span>warnings</span></div>
</div>

<table class="idx">
  <thead><tr><th>Site</th><th>CMP</th><th>Result</th><th>Pass</th><th>Fail</th><th>Notes</th></tr></thead>
  <tbody>
  ${run.sites
    .map((s) => {
      const x = s.summary || {};
      return `<tr>
        <td><a href="#site-${esc(s.slug)}">${esc(s.url)}</a></td>
        <td>${esc(x.cmp || '')}</td>
        <td><span class="badge ${VERDICT_CLASS[x.overall] || 'v-info'}">${esc(x.overall || '')}</span></td>
        <td>${x.pass || 0}</td>
        <td class="${x.fail ? 'bad' : ''}">${x.fail || 0}</td>
        <td>${esc((x.failures || []).slice(0, 3).join(' ; '))}</td>
      </tr>`;
    })
    .join('')}
  </tbody>
</table>

${run.sites.map(siteHtml).join('')}
</div></body></html>`;

  fs.writeFileSync(file, html, 'utf8');
  return file;
}

/**
 * Write every deliverable. The PDF is produced from the HTML, so the HTML must exist
 * first; a PDF failure never costs you the rest of the reports.
 */
async function writeReports(run, outDirs, opts) {
  opts = opts || {};
  const json = path.join(outDirs.root, 'results.json');
  fs.writeFileSync(json, JSON.stringify(run, null, 2), 'utf8');

  const html = writeHtml(run, path.join(outDirs.root, 'report.html'));

  let xlsx = null;
  let xlsxError = null;
  try {
    xlsx = await writeWorkbook(run, path.join(outDirs.root, 'report.xlsx'), outDirs.root);
  } catch (e) {
    xlsxError = String((e && e.message) || e);
  }

  let pdf = null;
  let pdfError = null;
  if (opts.pdf !== false) {
    try {
      pdf = await writePdf(html, path.join(outDirs.root, 'report.pdf'), {
        title: 'Consent → Page View audit',
        when: new Date(run.startedAt).toLocaleString(),
      });
    } catch (e) {
      pdfError = String((e && e.message) || e);
    }
  }

  return { json, xlsx, html, pdf, xlsxError, pdfError };
}

module.exports = { writeReports, writeHtml };
