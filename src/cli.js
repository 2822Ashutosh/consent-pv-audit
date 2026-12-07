#!/usr/bin/env node
'use strict';
/**
 * consent-pv-audit — CLI
 *
 * Audits each site under four consent states and checks whether the Tealium / Adobe
 * Analytics page view fires when it should and stays silent when it must.
 */

const fs = require('fs');
const path = require('path');
const playwright = require('playwright');
const { loadSites } = require('./input.js');
const { auditSite, buildScenarios } = require('./runner.js');
const { writeReports } = require('./report.js');

const HELP = `
consent-pv-audit — consent vs page-view audit for Tealium + Adobe Analytics

USAGE
  node src/cli.js --url https://example.com
  node src/cli.js --file input/sites.xlsx
  node src/cli.js --file input/sites.csv --concurrency 2 --headed

INPUT
  --url <url>            Audit a single site. May be repeated.
  --file <path>          .xlsx / .xls / .csv / .txt list of sites. A column headed
                         url / site / domain / link is used when present, otherwise
                         every cell that looks like a URL is picked up.

SCENARIOS (all four run by default)
  accept_all             Accept All           -> page view MUST fire
  reject_all             Reject All           -> no page view anywhere in the journey
  performance_opt_in     Performance on only  -> page view MUST fire
  performance_opt_out    Performance off      -> no page view anywhere in the journey
  --only <ids>           Comma-separated subset of the ids above.

JOURNEY (runs after Reject All and Performance Opt-Out, with NO page refresh)
  1. click a same-domain internal link and re-check for a page view
  2. use the site's own search box twice with random terms and re-check again
  --searches <n>         Number of internal searches per journey (default 2).
  --no-toggle-proof      Skip the extra shot that reopens the consent preference centre
                         to show the Analytics/Performance switch as a visitor sees it.
  --no-control-journey   Skip the same journey under Accept All. The control journey
                         is what proves an internal click DOES fire a page view when
                         consented, so leaving it on makes the Reject All result
                         defensible. On by default.

BROWSER
  --headed               Show the browser (default: headless).
  --engine <name>        chromium (default) | firefox | webkit
  --concurrency <n>      Sites audited in parallel (default 1).
  --width / --height     Viewport (default 1440x900).
  --locale <tag>         Browser locale (default en-US).
  --user-agent <ua>      Override the user agent.
  --settle <ms>          Max quiet-network wait after each action (default 9000).
  --timeout <ms>         Navigation/action timeout (default 45000).
  --banner-timeout <ms>  How long to wait for the consent banner (default 12000).

OUTPUT
  --no-pdf               Skip the PDF export (it reopens the report in Chromium).
  --no-embed-screenshots Do not carry screenshots inside the Excel workbook.
  --out <dir>            Output directory (default output/run-<timestamp>).
                         Produces report.html, report.xlsx, results.json and
                         screenshots/<site>/<scenario>/<nn>-<step>.png
`;

function parseArgs(argv) {
  const o = {
    url: [],
    file: null,
    out: null,
    headed: false,
    engine: 'chromium',
    concurrency: 1,
    width: 1440,
    height: 900,
    locale: 'en-US',
    userAgent: null,
    settle: 9000,
    timeout: 45000,
    bannerTimeout: 12000,
    searchCount: 2,
    controlJourney: true,
    only: null,
    pdf: true,
    embedScreenshots: true,
    toggleProof: true,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '-h':
      case '--help':
        console.log(HELP);
        process.exit(0);
        break;
      case '--url':
        o.url.push(next());
        break;
      case '--file':
        o.file = next();
        break;
      case '--out':
        o.out = next();
        break;
      case '--headed':
        o.headed = true;
        break;
      case '--engine':
        o.engine = next();
        break;
      case '--concurrency':
        o.concurrency = Math.max(1, parseInt(next(), 10) || 1);
        break;
      case '--width':
        o.width = parseInt(next(), 10) || 1440;
        break;
      case '--height':
        o.height = parseInt(next(), 10) || 900;
        break;
      case '--locale':
        o.locale = next();
        break;
      case '--user-agent':
        o.userAgent = next();
        break;
      case '--settle':
        o.settle = parseInt(next(), 10) || 9000;
        break;
      case '--timeout':
        o.timeout = parseInt(next(), 10) || 45000;
        break;
      case '--banner-timeout':
        o.bannerTimeout = parseInt(next(), 10) || 12000;
        break;
      case '--searches':
        o.searchCount = Math.max(0, parseInt(next(), 10));
        break;
      case '--no-control-journey':
        o.controlJourney = false;
        break;
      case '--no-pdf':
        o.pdf = false;
        break;
      case '--no-toggle-proof':
        o.toggleProof = false;
        break;
      case '--no-embed-screenshots':
        o.embedScreenshots = false;
        break;
      case '--only':
        o.only = String(next())
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      default:
        if (/^--/.test(a)) {
          console.error('Unknown option: ' + a + '\nRun with --help for usage.');
          process.exit(2);
        } else if (!o.url.length && !o.file) {
          o.url.push(a); // allow a bare URL as the first argument
        }
    }
  }
  return o;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
  );
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const opts = parseArgs(process.argv);

  let sites;
  try {
    sites = loadSites({ url: opts.url, file: opts.file });
  } catch (e) {
    console.error('\n' + String((e && e.message) || e));
    console.log(HELP);
    process.exit(2);
  }

  const root = path.resolve(opts.out || path.join('output', 'run-' + stamp()));
  const outDirs = { root, screenshots: path.join(root, 'screenshots') };
  fs.mkdirSync(outDirs.screenshots, { recursive: true });

  const scenarioList = buildScenarios(opts);
  console.log('\nconsent-pv-audit');
  console.log('  sites        : ' + sites.length);
  console.log('  scenarios    : ' + scenarioList.map((s) => s.id).join(', '));
  console.log('  searches     : ' + opts.searchCount + ' per journey');
  console.log('  engine       : ' + opts.engine + (opts.headed ? ' (headed)' : ' (headless)'));
  console.log('  concurrency  : ' + opts.concurrency);
  console.log('  output       : ' + root + '\n');

  const browserType = playwright[opts.engine];
  if (!browserType) {
    console.error('Unknown engine: ' + opts.engine + ' (use chromium, firefox or webkit)');
    process.exit(2);
  }
  const browser = await browserType.launch({ headless: !opts.headed });

  const run = {
    startedAt: new Date().toISOString(),
    engine: opts.engine,
    options: {
      scenarios: scenarioList.map((s) => s.id),
      searchCount: opts.searchCount,
      controlJourney: opts.controlJourney,
      viewport: opts.width + 'x' + opts.height,
      settle: opts.settle,
    },
    sites: [],
  };

  let done = 0;
  const results = await pool(sites, opts.concurrency, async (siteUrl, i) => {
    const tag = '[' + (i + 1) + '/' + sites.length + '] ';
    const log = (m) => console.log(tag.replace(/./g, ' ') + m);
    console.log(tag + siteUrl);
    let site;
    try {
      site = await auditSite(browser, siteUrl, opts, outDirs, log);
    } catch (e) {
      site = {
        url: siteUrl,
        slug: siteUrl.replace(/[^a-z0-9]+/gi, '_'),
        scenarios: [],
        error: String((e && e.stack) || e),
        summary: { overall: 'BLOCKED', pass: 0, fail: 0, warn: 0, failures: [String((e && e.message) || e)] },
      };
    }
    done++;
    const s = site.summary || {};
    console.log(
      tag + '=> ' + (s.overall || '?') + '  (' + (s.pass || 0) + ' pass / ' + (s.fail || 0) + ' fail)  [' + done + ' of ' + sites.length + ' complete]'
    );
    return site;
  });

  run.sites = results.filter(Boolean);
  run.finishedAt = new Date().toISOString();

  await browser.close();

  const files = await writeReports(run, outDirs, { pdf: opts.pdf });

  console.log('\n--- Summary ---');
  for (const s of run.sites) {
    const x = s.summary || {};
    console.log(
      '  ' +
        String(x.overall || '?').padEnd(13) +
        String(x.fail || 0).padStart(2) +
        ' fail  ' +
        s.url +
        (x.cmp && x.cmp !== 'not detected' ? '   [' + x.cmp + ']' : '')
    );
    for (const f of (x.failures || []).slice(0, 6)) console.log('                 - ' + f);
    if (x.controlPageViewSeenOnAccept === false) {
      console.log('                 ! no page view fired even under Accept All — tagging needs checking first');
    }
  }
  console.log('\nReports:');
  console.log('  ' + files.html);
  console.log('  ' + files.xlsx);
  console.log('  ' + files.json);
  console.log('  screenshots in ' + outDirs.screenshots + '\n');

  const anyFail = run.sites.some((s) => (s.summary || {}).overall === 'FAIL');
  process.exit(anyFail ? 1 : 0);
}

main().catch((e) => {
  console.error('\nFatal: ' + String((e && e.stack) || e));
  process.exit(1);
});
