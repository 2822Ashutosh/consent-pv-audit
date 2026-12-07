#!/usr/bin/env node
'use strict';
/**
 * Local web UI for consent-pv-audit.
 *
 * Start:  node src/server.js            (then open http://localhost:7788)
 *         node src/server.js --port 8080
 *
 * The Excel/CSV file is parsed in the browser with SheetJS (served from node_modules,
 * no network needed), so the server only ever receives a plain list of URLs.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const playwright = require('playwright');
const { auditSite, buildScenarios } = require('./runner.js');
const { writeReports } = require('./report.js');
const { normalizeUrl } = require('./input.js');

const ROOT = path.join(__dirname, '..');
const OUTPUT_ROOT = path.join(ROOT, 'output');

/* ------------------------------------------------------------------ *
 * Run registry
 * ------------------------------------------------------------------ */
const runs = new Map();

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
  );
}

function defaultOptions(body) {
  const n = (v, d, lo, hi) => {
    const x = parseInt(v, 10);
    if (!Number.isFinite(x)) return d;
    return Math.min(hi, Math.max(lo, x));
  };
  const only = Array.isArray(body.scenarios) && body.scenarios.length ? body.scenarios : null;
  return {
    only,
    searchCount: n(body.searchCount, 2, 0, 10),
    controlJourney: body.controlJourney !== false,
    pdf: body.pdf !== false,
    toggleProof: body.toggleProof !== false,
    embedScreenshots: body.embedScreenshots !== false,
    headed: !!body.headed,
    concurrency: n(body.concurrency, 1, 1, 6),
    settle: n(body.settle, 9000, 2000, 60000),
    timeout: n(body.timeout, 45000, 10000, 180000),
    bannerTimeout: n(body.bannerTimeout, 12000, 2000, 60000),
    width: 1440,
    height: 900,
    locale: 'en-US',
    userAgent: null,
  };
}

/** How many steps a run should produce, so progress can be shown per step. */
function expectedSteps(opts, siteCount) {
  const scenarios = buildScenarios(opts);
  let perSite = 0;
  for (const sc of scenarios) {
    perSite += 2; // load + consent
    if (opts.toggleProof !== false) perSite += 1; // preference-centre proof shot
    if (sc.journey) perSite += 1 + opts.searchCount; // internal link + searches
  }
  return perSite * siteCount;
}

async function pool(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        out[i] = await worker(items[i], i);
      }
    })
  );
  return out;
}

async function executeRun(rec) {
  const opts = rec.options;
  rec.status = 'running';
  rec.log.push('Launching Chromium (' + (opts.headed ? 'headed' : 'headless') + ')...');

  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: !opts.headed });
  } catch (e) {
    rec.status = 'error';
    rec.error = 'Could not launch Chromium: ' + String((e && e.message) || e);
    rec.log.push(rec.error);
    return;
  }

  const outDirs = { root: rec.outDir, screenshots: path.join(rec.outDir, 'screenshots') };
  fs.mkdirSync(outDirs.screenshots, { recursive: true });

  const siteIndex = new Map(rec.urls.map((u, i) => [u, i]));
  opts.shouldStop = () => rec.cancelled;
  opts.onProgress = (ev) => {
    const i = siteIndex.get(ev.site);
    if (i === undefined) return;
    const site = rec.sites[i];
    site.scenarios = site.scenarios || [];
    let sc = site.scenarios.find((x) => x.id === ev.scenario);
    if (!sc) {
      sc = { id: ev.scenario, label: ev.scenarioLabel, steps: [], consent: null };
      site.scenarios.push(sc);
    }
    if (ev.type === 'step') {
      sc.steps.push(ev.step);
      rec.stepsDone++;
      if (ev.step.verdict === 'FAIL') rec.failCount++;
    } else if (ev.type === 'consent') {
      sc.consent = ev.consent;
      sc.cmpInfo = ev.cmp;
      sc.gatingNotes = ev.gatingNotes || [];
    }
  };
  rec.browserRef = browser;

  const run = {
    startedAt: new Date(rec.startedAt).toISOString(),
    engine: 'chromium',
    options: {
      scenarios: buildScenarios(opts).map((s) => s.id),
      searchCount: opts.searchCount,
      controlJourney: opts.controlJourney,
      viewport: opts.width + 'x' + opts.height,
      settle: opts.settle,
    },
    sites: [],
  };

  try {
    const results = await pool(rec.urls, opts.concurrency, async (url, i) => {
      if (rec.cancelled) {
        rec.sites[i].status = 'skipped';
        return null;
      }
      rec.sites[i].status = 'running';
      const log = (m) => {
        rec.log.push('[' + shortHost(url) + '] ' + String(m).trim());
        if (rec.log.length > 800) rec.log.splice(0, rec.log.length - 800);
      };
      log('starting');
      let site;
      try {
        site = await auditSite(browser, url, opts, outDirs, log);
      } catch (e) {
        site = {
          url,
          slug: url.replace(/[^a-z0-9]+/gi, '_'),
          scenarios: [],
          error: String((e && e.stack) || e),
          summary: { overall: 'BLOCKED', pass: 0, fail: 0, warn: 0, failures: [String((e && e.message) || e)] },
        };
      }
      const s = site.summary || {};
      rec.sites[i].status = site.stopped ? 'stopped' : 'done';
      rec.sites[i].overall = s.overall || '?';
      rec.sites[i].pass = s.pass || 0;
      rec.sites[i].fail = s.fail || 0;
      rec.sites[i].warn = s.warn || 0;
      rec.sites[i].cmp = s.cmp || '';
      rec.sites[i].failures = s.failures || [];
      rec.done++;
      log('done -> ' + rec.sites[i].overall);
      return site;
    });

    run.sites = results.filter(Boolean);
    run.finishedAt = new Date().toISOString();
    const files = await writeReports(run, outDirs, { pdf: opts.pdf !== false });

    rec.status = rec.cancelled ? 'stopped' : 'done';
    rec.reportUrl = '/output/' + rec.id + '/report.html';
    rec.xlsxUrl = '/output/' + rec.id + '/report.xlsx';
    rec.jsonUrl = '/output/' + rec.id + '/results.json';
    rec.pdfUrl = files.pdf ? '/output/' + rec.id + '/report.pdf' : null;
    if (files.xlsxError) rec.log.push('Excel could not be written: ' + files.xlsxError);
    if (files.pdfError) rec.log.push('PDF could not be written: ' + files.pdfError);
    rec.log.push('Reports written to output/' + rec.id);
  } catch (e) {
    rec.status = 'error';
    rec.error = String((e && e.stack) || e);
    rec.log.push('Run failed: ' + rec.error.split('\n')[0]);
  } finally {
    try {
      await browser.close();
    } catch {}
  }
}

function shortHost(u) {
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return u;
  }
}

/* ------------------------------------------------------------------ *
 * HTTP plumbing
 * ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.map': 'application/json; charset=utf-8',
};

function send(res, code, body, type) {
  res.writeHead(code, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendJson(res, code, obj) {
  send(res, code, JSON.stringify(obj), MIME['.json']);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Serve a file only if it really sits inside the allowed directory. */
function serveFile(res, baseDir, relPath) {
  const target = path.resolve(baseDir, '.' + path.sep + relPath);
  const base = path.resolve(baseDir);
  if (target !== base && !target.startsWith(base + path.sep)) {
    return send(res, 403, 'forbidden');
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(target).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, 'bad request');
  }
  const p = decodeURIComponent(url.pathname);

  if (p === '/' || p === '/index.html') {
    return serveFile(res, path.join(__dirname, 'ui'), 'index.html');
  }
  if (p === '/ui.js' || p === '/ui.css') {
    return serveFile(res, path.join(__dirname, 'ui'), p.slice(1));
  }
  if (p === '/vendor/xlsx.js') {
    return serveFile(res, path.join(ROOT, 'node_modules', 'xlsx', 'dist'), 'xlsx.full.min.js');
  }
  if (p.startsWith('/output/')) {
    return serveFile(res, OUTPUT_ROOT, p.slice('/output/'.length));
  }

  if (p === '/api/run' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      return sendJson(res, 400, { error: 'invalid JSON body' });
    }
    const raw = Array.isArray(body.urls) ? body.urls : [];
    const seen = new Set();
    const urls = [];
    const rejected = [];
    for (const u of raw) {
      const n = normalizeUrl(u);
      if (!n) {
        if (String(u || '').trim()) rejected.push(String(u).trim());
        continue;
      }
      const k = n.replace(/\/$/, '').toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      urls.push(n);
    }
    if (!urls.length) return sendJson(res, 400, { error: 'No usable URLs were supplied.', rejected });
    if (urls.length > 300) return sendJson(res, 400, { error: 'Too many URLs in one run (limit 300).' });

    const id = 'run-' + stamp();
    const rec = {
      id,
      status: 'queued',
      startedAt: Date.now(),
      urls,
      rejected,
      options: defaultOptions(body),
      outDir: path.join(OUTPUT_ROOT, id),
      log: [],
      done: 0,
      stepsDone: 0,
      failCount: 0,
      cancelled: false,
      sites: urls.map((u) => ({ url: u, status: 'pending', scenarios: [] })),
    };
    rec.stepsExpected = expectedSteps(rec.options, urls.length);
    runs.set(id, rec);
    executeRun(rec).catch((e) => {
      rec.status = 'error';
      rec.error = String((e && e.stack) || e);
    });
    return sendJson(res, 200, { runId: id, urls, rejected, scenarios: buildScenarios(rec.options).map((s) => s.id) });
  }

  if (p.startsWith('/api/stop/') && req.method === 'POST') {
    const rec = runs.get(p.slice('/api/stop/'.length));
    if (!rec) return sendJson(res, 404, { error: 'unknown run' });
    rec.cancelled = true;
    rec.log.push('Stop requested — finishing the step in flight, then writing the report.');
    return sendJson(res, 200, { ok: true, status: rec.status });
  }

  if (p.startsWith('/api/run/')) {
    const id = p.slice('/api/run/'.length);
    const rec = runs.get(id);
    if (!rec) return sendJson(res, 404, { error: 'unknown run' });
    return sendJson(res, 200, {
      id: rec.id,
      status: rec.status,
      error: rec.error || null,
      total: rec.urls.length,
      done: rec.done,
      stepsDone: rec.stepsDone,
      stepsExpected: rec.stepsExpected,
      failCount: rec.failCount,
      cancelled: rec.cancelled,
      sites: rec.sites,
      log: rec.log.slice(-200),
      reportUrl: rec.reportUrl || null,
      xlsxUrl: rec.xlsxUrl || null,
      jsonUrl: rec.jsonUrl || null,
      pdfUrl: rec.pdfUrl || null,
      elapsedMs: Date.now() - rec.startedAt,
    });
  }

  if (p === '/api/runs') {
    const list = fs.existsSync(OUTPUT_ROOT)
      ? fs
          .readdirSync(OUTPUT_ROOT, { withFileTypes: true })
          .filter((d) => d.isDirectory() && fs.existsSync(path.join(OUTPUT_ROOT, d.name, 'report.html')))
          .map((d) => ({
            name: d.name,
            reportUrl: '/output/' + d.name + '/report.html',
            mtime: fs.statSync(path.join(OUTPUT_ROOT, d.name, 'report.html')).mtimeMs,
          }))
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, 25)
      : [];
    return sendJson(res, 200, { runs: list });
  }

  return send(res, 404, 'not found');
});

const argPort = (() => {
  const i = process.argv.indexOf('--port');
  return i !== -1 ? parseInt(process.argv[i + 1], 10) : NaN;
})();
const PORT = Number.isFinite(argPort) ? argPort : 7788;

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(
      '\nPort ' + PORT + ' is already in use.\n' +
        '  Either the UI is already running (open http://localhost:' + PORT + '),\n' +
        '  or start it elsewhere:  node src/server.js --port ' + (PORT + 1) + '\n'
    );
    process.exit(1);
  }
  console.error('\nServer error: ' + String((e && e.message) || e));
  process.exit(1);
});

// Only listen when run directly, so the module can be required by tests.
if (require.main === module) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log('\nconsent-pv-audit UI running at  http://localhost:' + PORT + '\n');
    console.log('  output folder: ' + OUTPUT_ROOT);
    console.log('  stop with Ctrl+C\n');
  });
}

module.exports = { server, PORT };
