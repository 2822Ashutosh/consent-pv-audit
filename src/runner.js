'use strict';
/**
 * Scenario runner.
 *
 * Every scenario runs in a brand-new browser context (no cookies, no storage), so one
 * consent choice can never leak into the next. Within a scenario the page is NEVER
 * reloaded after consent is set — internal navigation happens by actually clicking a
 * link, and search happens by typing into the site's own search box, which is what the
 * audit is supposed to prove.
 */

const path = require('path');
const fs = require('fs');
const { classify, isTrackingPageView, isTrackerHit, isUndecoded } = require('./detect.js');
const { probeScript } = require('./probe.js');
const cmp = require('./cmp.js');
const { overrideFor, asList } = require('./overrides.js');

const SEARCH_WORDS = [
  'insurance',
  'login',
  'offers',
  'contact',
  'support',
  'pricing',
  'careers',
  'privacy',
  'shipping',
  'returns',
];

function randomTerm(i) {
  const word = SEARCH_WORDS[Math.floor(Math.random() * SEARCH_WORDS.length)];
  const noise = Math.random().toString(36).slice(2, 7);
  return i === 0 ? word : word + ' ' + noise;
}

function slugify(s) {
  return String(s)
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9._-]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

function registrableDomain(host) {
  const parts = String(host).split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  // Good enough for audit purposes (handles co.uk / com.au style suffixes).
  const twoLevelTlds = /^(co|com|net|org|gov|edu|ac|or|ne|go)\.[a-z]{2}$/i;
  const last2 = parts.slice(-2).join('.');
  if (twoLevelTlds.test(last2)) return parts.slice(-3).join('.');
  return last2;
}

/* ------------------------------------------------------------------ *
 * Scenario definitions
 * ------------------------------------------------------------------ */
function buildScenarios(opts) {
  const list = [
    {
      id: 'accept_all',
      label: 'Accept All',
      action: 'accept_all',
      expectPV: true,
      journey: !!opts.controlJourney,
      journeyExpectPV: true,
      why: 'With full consent the analytics page view must fire.',
    },
    {
      id: 'reject_all',
      label: 'Reject All',
      action: 'reject_all',
      expectPV: false,
      journey: true,
      journeyExpectPV: false,
      why: 'With consent refused no page view may fire — not on the landing page, not on internal navigation, not on internal search.',
    },
    {
      id: 'performance_opt_in',
      label: 'Performance Opt-In',
      action: 'performance_opt_in',
      expectPV: true,
      journey: false,
      journeyExpectPV: true,
      why: 'Performance/analytics category consented: the page view must fire.',
    },
    {
      id: 'performance_opt_out',
      label: 'Performance Opt-Out',
      action: 'performance_opt_out',
      expectPV: false,
      journey: true,
      journeyExpectPV: false,
      why: 'Performance/analytics category refused (everything else allowed): no page view may fire anywhere in the journey.',
    },
  ];
  if (opts.only && opts.only.length) return list.filter((s) => opts.only.includes(s.id));
  return list;
}

/* ------------------------------------------------------------------ *
 * Beacon collection
 * ------------------------------------------------------------------ */
function attachCollector(context) {
  const beacons = [];
  const onRequest = (req) => {
    let url;
    try {
      url = req.url();
    } catch {
      return;
    }
    // postData() returns null for binary/beacon payloads, so fall back to the raw
    // buffer. Without this a page view sent as a sendBeacon POST would be invisible.
    let post = null;
    try {
      post = req.postData();
    } catch {
      post = null;
    }
    if (!post) {
      try {
        const buf = req.postDataBuffer();
        if (buf && buf.length) post = buf.toString('utf8');
      } catch {
        /* leave undecoded */
      }
    }
    let method = 'GET';
    try {
      method = req.method();
    } catch {}
    const b = classify(url, post, method);
    if (b) {
      b.ts = Date.now();
      try {
        b.frameUrl = req.frame() ? req.frame().url() : '';
      } catch {
        b.frameUrl = '';
      }
      beacons.push(b);
    }
  };
  context.on('request', onRequest);
  return beacons;
}

/**
 * Wait for the network to go quiet with respect to *tracking* beacons.
 *
 * When the step expects a page view, a quiet moment is not enough to stop waiting —
 * page views often arrive several seconds after the navigation settles, and cutting the
 * window short would report a false failure. In that case keep waiting for the full
 * window until the page view actually shows up.
 */
async function settle(page, beacons, minMs, maxMs, opt) {
  opt = opt || {};
  const from = opt.fromIndex || 0;
  const start = Date.now();
  let lastCount = beacons.length;
  let lastChange = Date.now();
  await page.waitForTimeout(Math.min(minMs, maxMs));
  while (Date.now() - start < maxMs) {
    if (beacons.length !== lastCount) {
      lastCount = beacons.length;
      lastChange = Date.now();
    }
    const satisfied = opt.requirePv ? beacons.slice(from).some(isTrackingPageView) : true;
    if (satisfied && Date.now() - lastChange > 2500) break;
    await page.waitForTimeout(250);
  }
}

async function readPageEvents(page, sinceTs) {
  const evs = await page
    .evaluate(() => (window.__CPA__ ? window.__CPA__.events.slice(-400) : []))
    .catch(() => []);
  return evs.filter((e) => !sinceTs || e.t >= sinceTs);
}

/* ------------------------------------------------------------------ *
 * Screenshot with baked-in evidence overlay
 * ------------------------------------------------------------------ */
async function shoot(page, file, info, opts) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    await page.evaluate((i) => window.__cpaOverlay && window.__cpaOverlay(i), info);
  } catch {}
  await page.waitForTimeout(220);
  let ok = false;
  try {
    await page.screenshot({ path: file, fullPage: false });
    ok = true;
  } catch (e) {
    // A navigation mid-screenshot is not fatal for the audit.
    try {
      await page.waitForTimeout(600);
      await page.screenshot({ path: file, fullPage: false });
      ok = true;
    } catch {}
  }

  // A JPEG copy at the same resolution, purely so the workbook can carry the evidence
  // without a PNG-sized file. The PNG stays as the crisp original on disk.
  let jpg = null;
  if (ok && opts.embedScreenshots !== false) {
    const target = file.replace(/\.png$/i, '.jpg');
    try {
      await page.screenshot({ path: target, type: 'jpeg', quality: 72, fullPage: false });
      jpg = target;
    } catch {
      jpg = null;
    }
  }

  try {
    await page.evaluate(() => window.__cpaOverlayOff && window.__cpaOverlayOff());
  } catch {}
  return { png: ok ? file : null, jpg };
}

function beaconLine(list) {
  const pv = list.filter(isTrackingPageView);
  const undec = list.filter(isUndecoded);
  const other = list.filter((b) => !isTrackingPageView(b) && !isUndecoded(b) && isTrackerHit(b));
  const bits = [];
  if (pv.length) bits.push(pv.length + ' PAGE VIEW: ' + pv.slice(0, 2).map((b) => b.summary).join(' // '));
  if (undec.length) bits.push(undec.length + ' undecoded analytics hit (verify by hand)');
  if (other.length)
    bits.push(other.length + ' non-PV tracker hit: ' + other.slice(0, 2).map((b) => b.summary).join(' // '));
  const line = bits.length ? bits.join('  |  ') : 'no analytics page view detected';
  // Keep the screenshot overlay to a readable height; the full list is in the report.
  return line.length > 190 ? line.slice(0, 187) + '...' : line;
}

/* ------------------------------------------------------------------ *
 * Evidence panel data
 * ------------------------------------------------------------------ */
const PANEL_MAX_ROWS = 7;

function hhmmss(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** A short, human identifier for a beacon — the "account / detail" column. */
function beaconDetail(b) {
  const bits = [];
  if (b.rsid) bits.push('rsid=' + b.rsid);
  if (b.measurementId) bits.push(b.measurementId);
  if (b.account) bits.push(b.account + (b.profile ? ' / ' + b.profile : ''));
  if (b.pageName) bits.push('pageName=' + b.pageName);
  if (b.pe) bits.push('pe=' + b.pe + (b.linkName ? ' (' + b.linkName + ')' : ''));
  if (b.tealiumEvent) bits.push('tealium_event=' + b.tealiumEvent);
  if (b.eventTypes && b.eventTypes.length) bits.push(b.eventTypes.join(','));
  if (b.eventNames && b.eventNames.length) bits.push('en=' + b.eventNames.join(','));
  if (b.consentMode) bits.push(b.consentMode);
  if (b.file) bits.push(b.file);
  if (!bits.length) {
    try {
      bits.push(new URL(b.url).hostname);
    } catch {
      bits.push(b.url || '');
    }
  }
  const s = bits.join(' · ');
  return s.length > 150 ? s.slice(0, 147) + '…' : s;
}

function beaconKind(b) {
  if (isTrackingPageView(b)) return { kind: 'pv', type: 'Page View' };
  if (isUndecoded(b)) return { kind: 'other', type: 'Undecoded' };
  if (b.type === 'link') return { kind: 'link', type: 'Link / Event' };
  if (b.type === 'library') return { kind: 'lib', type: 'Library' };
  if (b.type === 'id_sync') return { kind: 'id', type: 'ID Sync' };
  if (b.type === 'personalization') return { kind: 'other', type: 'Personalization' };
  return { kind: 'other', type: 'Other' };
}

/** Page views first so the decisive row is always visible, then the rest in order. */
function panelBeacons(stepBeacons) {
  const pv = stepBeacons.filter(isTrackingPageView);
  const rest = stepBeacons.filter((b) => !isTrackingPageView(b));
  const ordered = pv.concat(rest);
  const rows = ordered.slice(0, PANEL_MAX_ROWS).map((b) => {
    const k = beaconKind(b);
    return {
      type: k.type,
      kind: k.kind,
      vendor: b.vendorLabel,
      account: beaconDetail(b),
      time: hhmmss(b.ts),
    };
  });
  return { rows, more: Math.max(0, ordered.length - rows.length) };
}

/** Shorten a consent category name so a row of chips stays readable. */
function shortCategory(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  const pretty = n.length > 24 ? n.slice(0, 22).replace(/[\s,(]+$/, '') + '…' : n;
  return pretty.replace(/\s+/g, ' ');
}

const PERF_CATEGORY_RE = /performance|analyt|statistic|measurement/i;

/**
 * Turn whatever the consent platform reported into the chips and the performance
 * state the evidence panel shows. Reads the verified category states where the
 * platform exposes them, rather than assuming the scenario's intent took effect.
 */
function buildConsentPanel(panel, applied, scenario) {
  panel.chips = null;
  panel.performance = null;
  panel.note = '';

  const rows = applied && applied.verification && applied.verification.rows;
  if (rows && rows.length) {
    panel.chips = rows.map((r) => {
      const isPerf = /^C0002$/i.test(r.id) || PERF_CATEGORY_RE.test(r.name || '');
      if (isPerf) panel.performance = r.got ? 'ON' : 'OFF';
      const label = (r.id + ' ' + shortCategory(r.name)).trim();
      return { label, on: !!r.got, perf: isPerf };
    });
    panel.note = applied.verification.ok ? 'verified against OnetrustActiveGroups' : 'not fully verified';
    return;
  }

  // Tealium reports the categories it applied rather than a per-group state.
  const cats = applied && applied.categories;
  if (cats && Array.isArray(cats.all) && cats.all.length) {
    const on = new Set((cats.applied || []).map(String));
    panel.chips = cats.all.map((c) => {
      const isPerf = PERF_CATEGORY_RE.test(String(c));
      if (isPerf) panel.performance = on.has(String(c)) ? 'ON' : 'OFF';
      return { label: shortCategory(String(c)), on: on.has(String(c)), perf: isPerf };
    });
    panel.note = 'Tealium consent categories';
    return;
  }

  // No category detail available: fall back to what the scenario asked for, and say so.
  if (applied && applied.ok) {
    if (scenario.id === 'accept_all') panel.performance = 'ON';
    else if (scenario.id === 'reject_all') panel.performance = 'OFF';
    else if (scenario.id === 'performance_opt_in') panel.performance = 'ON';
    else if (scenario.id === 'performance_opt_out') panel.performance = 'OFF';
    panel.note = 'as requested (platform exposes no category detail)';
  }
}

/* ------------------------------------------------------------------ *
 * Step evaluation
 * ------------------------------------------------------------------ */
function judge(stepBeacons, expectPV) {
  const pv = stepBeacons.filter(isTrackingPageView);
  const undecoded = stepBeacons.filter(isUndecoded);
  if (expectPV) {
    return { verdict: pv.length > 0 ? 'PASS' : undecoded.length ? 'WARN' : 'FAIL', pv, undecoded };
  }
  // A confirmed page view fails outright. An analytics hit we could not decode is not
  // proof of a page view, but it is not proof of compliance either — so it warns.
  if (pv.length) return { verdict: 'FAIL', pv, undecoded };
  return { verdict: undecoded.length ? 'WARN' : 'PASS', pv, undecoded };
}

/* ------------------------------------------------------------------ *
 * Internal link discovery + click
 * ------------------------------------------------------------------ */
const LINK_AVOID_RE =
  /logout|sign.?out|log.?in|sign.?in|register|cart|basket|checkout|account|download|\.pdf$|\.zip$|\.jpg$|\.png$|tel:|mailto:|javascript:|#$/i;

async function clickInternalLink(page, baseUrl, ov) {
  const baseDomain = registrableDomain(new URL(baseUrl).hostname);

  // An explicit override selector short-circuits link discovery for this site.
  for (const sel of asList((ov || {}).internalLink)) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) === 0) continue;
    if (!(await loc.isVisible().catch(() => false))) continue;
    const href = await loc.getAttribute('href').catch(() => null);
    const text = ((await loc.innerText().catch(() => '')) || '').trim().slice(0, 60);
    const before = page.url();
    try {
      await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
      await Promise.all([
        page.waitForURL((u) => String(u) !== before, { timeout: 20000 }).catch(() => {}),
        loc.click({ timeout: 10000 }),
      ]);
      await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
      return {
        ok: page.url() !== before,
        target: { href, text, score: 'override:' + sel },
        from: before,
        to: page.url(),
        sameDomain: registrableDomain(new URL(page.url()).hostname) === baseDomain,
        reason: page.url() === before ? 'URL did not change after clicking override selector' : null,
      };
    } catch (e) {
      /* fall through to discovery */
    }
  }

  const pick = await page
    .evaluate(
      ({ baseDomain, avoidSrc, currentHref }) => {
        const avoid = new RegExp(avoidSrc, 'i');
        const reg = (host) => {
          const p = String(host).split('.').filter(Boolean);
          if (p.length <= 2) return p.join('.');
          const two = /^(co|com|net|org|gov|edu|ac|or|ne|go)\.[a-z]{2}$/i;
          return two.test(p.slice(-2).join('.')) ? p.slice(-3).join('.') : p.slice(-2).join('.');
        };
        const anchors = Array.from(document.querySelectorAll('a[href]'));
        const scored = [];
        for (const a of anchors) {
          const href = a.href || '';
          if (!href || !/^https?:/i.test(href)) continue;
          let u;
          try {
            u = new URL(href);
          } catch {
            continue;
          }
          if (reg(u.hostname) !== baseDomain) continue;
          if (u.href.replace(/#.*$/, '') === String(currentHref).replace(/#.*$/, '')) continue;
          if (avoid.test(href)) continue;
          if ((a.getAttribute('target') || '').toLowerCase() === '_blank') continue;
          if (a.hasAttribute('download')) continue;
          const txt = (a.innerText || a.textContent || '').trim();
          if (!txt) continue;
          if (avoid.test(txt)) continue;
          const r = a.getBoundingClientRect();
          const cs = getComputedStyle(a);
          if (r.width < 8 || r.height < 8) continue;
          if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') continue;
          // Prefer in-viewport, content-ish links with a real path.
          let score = 0;
          if (u.pathname && u.pathname !== '/') score += 3;
          if (r.top >= 0 && r.top < window.innerHeight) score += 2;
          if (txt.length > 3 && txt.length < 40) score += 1;
          if (a.closest('nav,header')) score += 1;
          scored.push({ score, href: u.href, text: txt.slice(0, 60) });
        }
        scored.sort((x, y) => y.score - x.score);
        if (!scored.length) return null;
        const best = scored[0];
        const el = anchors.find((a) => a.href === best.href);
        if (el) el.setAttribute('data-cpa-link', '1');
        return best;
      },
      { baseDomain, avoidSrc: LINK_AVOID_RE.source, currentHref: page.url() }
    )
    .catch(() => null);

  if (!pick) return { ok: false, reason: 'no suitable same-domain internal link found' };

  const before = page.url();
  try {
    const loc = page.locator('[data-cpa-link="1"]').first();
    await loc.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await Promise.all([
      page.waitForURL((u) => String(u) !== before, { timeout: 20000 }).catch(() => {}),
      loc.click({ timeout: 10000 }),
    ]);
  } catch (e) {
    return { ok: false, reason: 'click failed: ' + String((e && e.message) || e), target: pick };
  }
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
  return {
    ok: page.url() !== before,
    target: pick,
    from: before,
    to: page.url(),
    sameDomain: registrableDomain(new URL(page.url()).hostname) === baseDomain,
    reason: page.url() === before ? 'URL did not change after click' : null,
  };
}

/* ------------------------------------------------------------------ *
 * Internal search
 * ------------------------------------------------------------------ */
const SEARCH_INPUT_SELECTORS = [
  'input[type="search"]',
  'input[name="q"]',
  'input[name="s"]',
  'input[name*="search" i]',
  'input[id*="search" i]',
  'input[placeholder*="search" i]',
  'input[aria-label*="search" i]',
  '[role="searchbox"]',
  'input[class*="search" i]',
];

const SEARCH_TOGGLE_SELECTORS = [
  'button[aria-label*="search" i]',
  'a[aria-label*="search" i]',
  '[data-testid*="search" i][role="button"]',
  'button[class*="search" i]',
  '[class*="search-toggle" i]',
  '[class*="search-icon" i]',
];

async function findSearchInput(page, ov) {
  const inputSels = asList((ov || {}).searchInput).concat(SEARCH_INPUT_SELECTORS);
  const toggleSels = asList((ov || {}).searchToggle).concat(SEARCH_TOGGLE_SELECTORS);

  // Search boxes and their toggles usually live in a header, so start from the top.
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(350);

  // Pages often carry several elements matching the same search selector — a visible
  // header box and a hidden duplicate for the mobile layout — and which one comes first
  // in the DOM changes between renders. Check every match, not just the first.
  const firstVisible = async (sel) => {
    const all = page.locator(sel);
    const n = await all.count().catch(() => 0);
    for (let i = 0; i < Math.min(n, 8); i++) {
      const loc = all.nth(i);
      if (await loc.isVisible().catch(() => false)) {
        if (await loc.isEnabled().catch(() => true)) return loc;
      }
    }
    return null;
  };

  for (const sel of inputSels) {
    const loc = await firstVisible(sel);
    if (loc) return { loc, sel };
  }
  // Search box may be behind an icon/toggle.
  for (const sel of toggleSels) {
    const t = await firstVisible(sel);
    if (!t) continue;
    await t.click({ timeout: 4000 }).catch(() => {});
    await page.waitForTimeout(800);
    for (const isel of inputSels) {
      const loc = await firstVisible(isel);
      if (loc) return { loc, sel: isel, viaToggle: sel };
    }
  }
  return null;
}

/**
 * Empty a search box that a previous search left filled. Controlled inputs (React and
 * friends) often ignore fill(''), so escalate: fill -> select-and-delete -> backspaces.
 * Returns whatever is still in the box.
 */
async function clearInput(page, loc) {
  const read = () => loc.inputValue().catch(() => '');
  if (!(await read())) return '';

  await loc.focus().catch(() => {});
  await loc.fill('').catch(() => {});
  if (!(await read())) return '';

  await loc.click({ timeout: 4000 }).catch(() => {});
  await page.keyboard.press('ControlOrMeta+a').catch(() => {});
  await page.keyboard.press('Delete').catch(() => {});
  let left = await read();
  if (!left) return '';

  await page.keyboard.press('End').catch(() => {});
  for (let i = 0; i < Math.min(left.length + 5, 90); i++) {
    await page.keyboard.press('Backspace').catch(() => {});
  }
  return await read();
}

/**
 * The whole point of the journey is that consent stays as the visitor left it. If the
 * recorded decision changes mid-journey — a second banner auto-accepting, a cookie being
 * rewritten on navigation — then a "no page view" result cannot be trusted, so say so.
 */
async function consentDrift(page, baseline) {
  if (!baseline) return null;
  const now = await cmp.consentSignature(page);
  if (!now || now === baseline) return null;
  return (
    'CONSENT CHANGED during this step, so the result below is not a clean test of the ' +
    'original choice. Before: ' + baseline + '  |  now: ' + now
  );
}

/** Click the submit control belonging to the search box, for widgets that ignore Enter. */
async function submitSearchForm(page, inputLoc) {
  const marked = await inputLoc
    .evaluate((el) => {
      const form = el.closest('form');
      const scope = form || el.parentElement || document;
      const candidates = Array.from(
        scope.querySelectorAll(
          'button[type="submit"],input[type="submit"],button[aria-label*="search" i],button[class*="search" i],[role="button"][aria-label*="search" i]'
        )
      );
      for (const c of candidates) {
        const r = c.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        c.setAttribute('data-cpa-submit', '1');
        return true;
      }
      return false;
    })
    .catch(() => false);

  if (!marked) return null;
  try {
    await page.locator('[data-cpa-submit="1"]').first().click({ timeout: 5000 });
    return 'submit button';
  } catch (e) {
    return null;
  } finally {
    await page
      .evaluate(() =>
        document.querySelectorAll('[data-cpa-submit]').forEach((e) => e.removeAttribute('data-cpa-submit'))
      )
      .catch(() => {});
  }
}

/** Type character by character so the site's own keystroke handlers run. */
async function typeInto(loc, text) {
  if (typeof loc.pressSequentially === 'function') {
    await loc.pressSequentially(text, { delay: 45 });
  } else {
    await loc.type(text, { delay: 45 });
  }
}

async function doInternalSearch(page, term, ov) {
  const found = await findSearchInput(page, ov);
  if (!found) return { ok: false, reason: 'no internal search box found on this page', term };
  const before = page.url();
  let typed = '';
  let residue = '';
  let submitMethod = null;
  try {
    await found.loc.click({ timeout: 5000 });
    // Clear whatever a previous search left behind, then type so the site's own
    // keystroke handlers (autosuggest, submit enabling) actually run.
    const leftover = await clearInput(page, found.loc);
    await typeInto(found.loc, term);
    typed = await found.loc.inputValue().catch(() => '');
    if (typed && typed !== term) {
      // Some widgets re-insert text; force the exact term before submitting.
      await found.loc.fill(term).catch(() => {});
      typed = await found.loc.inputValue().catch(() => typed);
    }
    if (leftover) residue = leftover;

    // Let any typeahead settle before submitting, or the Enter key gets swallowed.
    await page.waitForTimeout(700);
    await Promise.all([
      page.waitForURL((u) => String(u) !== before, { timeout: 12000 }).catch(() => {}),
      found.loc.press('Enter'),
    ]);

    // Some search widgets ignore Enter and need their submit button.
    if (page.url() === before) {
      const submitted = await submitSearchForm(page, found.loc);
      if (submitted) {
        submitMethod = submitted;
        await page.waitForURL((u) => String(u) !== before, { timeout: 12000 }).catch(() => {});
      }
    }
  } catch (e) {
    return { ok: false, reason: 'search interaction failed: ' + String((e && e.message) || e), term };
  }
  await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
  return {
    ok: true,
    term,
    typed,
    residue,
    submitMethod,
    selector: found.sel,
    viaToggle: found.viaToggle || null,
    from: before,
    to: page.url(),
    navigated: page.url() !== before,
  };
}

/* ------------------------------------------------------------------ *
 * Run one scenario
 * ------------------------------------------------------------------ */
async function runScenario(browser, siteUrl, scenario, opts, outDirs) {
  const result = {
    id: scenario.id,
    label: scenario.label,
    why: scenario.why,
    steps: [],
    cmp: null,
    consent: null,
    error: null,
  };

  const ov = overrideFor(siteUrl);
  const settleMax = ov.settleMs || opts.settle;
  if (ov._matchedKey) result.override = ov._matchedKey;

  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    userAgent: opts.userAgent || undefined,
    locale: opts.locale || 'en-US',
    ignoreHTTPSErrors: true,
  });
  const beacons = attachCollector(context);
  await context.addInitScript(probeScript);

  const page = await context.newPage();
  page.setDefaultTimeout(opts.timeout);

  const siteSlug = slugify(siteUrl);
  const shotDir = path.join(outDirs.screenshots, siteSlug, scenario.id);
  let shotIdx = 0;

  // What the evidence panel shows about consent. Filled in once the choice is applied
  // and verified, so every screenshot after that carries the real category states.
  const consentPanel = { performance: null, chips: null, note: '' };

  const addStep = async (def) => {
    const idx = String(++shotIdx).padStart(2, '0');
    const file = path.join(shotDir, idx + '-' + def.key + '.png');
    const stepBeacons = beacons.slice(def.startIndex);
    const pageEvents = await readPageEvents(page, def.startTs);
    const { verdict, pv, undecoded } = def.expectPV === null
      ? {
          verdict: 'INFO',
          pv: stepBeacons.filter(isTrackingPageView),
          undecoded: stepBeacons.filter(isUndecoded),
        }
      : judge(stepBeacons, def.expectPV);

    const notes = (def.notes || []).slice();
    if (undecoded.length) {
      notes.push(
        undecoded.length +
          ' analytics request(s) could not be decoded (' +
          Array.from(new Set(undecoded.map((b) => b.vendorLabel))).join(', ') +
          '), so this step is reported as a warning rather than a pass. Verify these by hand.'
      );
    }

    let url = '';
    try {
      url = page.url();
    } catch {}

    // A site that fires its page view before the banner is answered has nothing left to
    // fire once consent is granted. That is a prior-consent problem, not a missing page
    // view, so report it as a warning instead of a misleading failure.
    let computed = verdict;
    if (def.expectPV === true && pv.length === 0 && def.priorPvCount > 0) {
      computed = 'WARN';
      notes.push(
        'No new page view fired after this consent choice, but ' +
          def.priorPvCount +
          ' page view(s) had already fired before any consent was given. The tag fires too early rather than not at all — see the prior-consent finding on the previous step.'
      );
    }

    // A pass only counts while the consent decision held. If it moved under us, the
    // step proves nothing either way.
    if (def.consentDrifted && computed === 'PASS') computed = 'WARN';

    // Some steps are diagnostics rather than compliance checks. They still report what
    // happened, but they must not turn a compliant site into a failed one.
    if (def.softFail && computed === 'FAIL') {
      computed = 'WARN';
      if (def.softFailNote) notes.push(def.softFailNote);
    }

    const finalVerdict = def.forceVerdict || computed;
    const panel = panelBeacons(stepBeacons);
    const shot = await shoot(
      page,
      file,
      {
        site: siteUrl,
        scenario: scenario.label,
        step: def.title,
        url,
        expectPV: def.expectPV,
        pvCount: pv.length,
        verdict: finalVerdict,
        time: new Date().toLocaleString(),
        performance: consentPanel.performance,
        consent: consentPanel.chips,
        consentNote: consentPanel.note,
        pvNote: def.pvNote,
        pvGoodOverride: def.pvGoodOverride,
        beacons: panel.rows,
        more: panel.more,
      },
      opts
    );

    const step = {
      key: def.key,
      title: def.title,
      url,
      expectPV: def.expectPV,
      verdict: finalVerdict,
      pvCount: pv.length,
      undecodedCount: undecoded.length,
      pageViews: pv.map((b) => ({ vendor: b.vendorLabel, summary: b.summary, url: b.url })),
      beacons: stepBeacons.map((b) => ({
        vendor: b.vendorLabel,
        type: b.type,
        summary: b.summary,
        url: b.url,
        method: b.method,
      })),
      pageEvents: pageEvents.map((e) => ({ kind: e.kind, url: e.url, detail: e.detail })),
      notes,
      screenshot: path.relative(outDirs.root, file).split(path.sep).join('/'),
      screenshotJpg: shot.jpg ? path.relative(outDirs.root, shot.jpg).split(path.sep).join('/') : null,
    };
    result.steps.push(step);
    if (typeof opts.onProgress === 'function') {
      try {
        opts.onProgress({
          type: 'step',
          site: siteUrl,
          scenario: scenario.id,
          scenarioLabel: scenario.label,
          step: {
            key: step.key,
            title: step.title,
            url: step.url,
            verdict: step.verdict,
            expectPV: step.expectPV,
            pvCount: step.pvCount,
            undecodedCount: step.undecodedCount,
            screenshot: step.screenshot,
            notes: step.notes,
            pageViews: step.pageViews,
            beaconCount: (step.beacons || []).length,
          },
        });
      } catch (e) {
        /* progress reporting must never break a run */
      }
    }
    return step;
  };

  try {
    /* ---- Step 1: load, before any consent ---- */
    let t0 = Date.now();
    let i0 = beacons.length;
    let navResp = null;
    let navError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        navResp = await page.goto(siteUrl, { waitUntil: 'domcontentloaded', timeout: opts.timeout });
        navError = null;
        break;
      } catch (e) {
        navError = String((e && e.message) || e);
        // DNS and connection blips need longer than a moment to clear.
        if (attempt < 3) await page.waitForTimeout(2500 * attempt);
      }
    }
    if (navError && !navResp) throw new Error('could not load the page after 3 attempts: ' + navError);
    const bannerSel = await cmp.waitForBanner(page, opts.bannerTimeout);
    await settle(page, beacons, 2500, settleMax);

    result.cmp = {
      detected: await cmp.detectCmp(page),
      bannerSelector: bannerSel,
      bannerVisible: !!bannerSel,
      httpStatus: navResp ? navResp.status() : null,
      navAttemptsFailed: navError ? 1 : 0,
    };

    // Is the analytics tag actually under the consent platform's control at all?
    result.scriptGating = await cmp.OT.scanScriptGating(page);
    const gatingNotes = cmp.OT.summariseGating(result.scriptGating);

    const preNotes = [];
    if (!bannerSel) preNotes.push('No consent banner detected within ' + opts.bannerTimeout + 'ms.');
    const prePv = beacons.slice(i0).filter(isTrackingPageView);

    // Plenty of sites fire their page view the moment the page loads, before the visitor
    // has answered the banner. Where a banner IS shown, that is a prior-consent breach in
    // its own right — the most important thing this tool can find — so it fails outright
    // rather than hiding in a warning. With no banner, consent may simply not be required
    // in this region, so it stays a warning.
    const priorConsentBreach = prePv.length > 0 && !!bannerSel;
    result.priorConsentPv = prePv.length;
    result.bannerShown = !!bannerSel;

    if (prePv.length) {
      preNotes.push(
        (priorConsentBreach ? 'PRIOR-CONSENT BREACH: ' : '') +
          prePv.length +
          ' page view(s) fired BEFORE any consent choice was made' +
          (bannerSel
            ? ', while the consent banner was on screen. Analytics ran without permission, whatever the visitor chose afterwards.'
            : '. No banner was shown here, so consent may not be required in this region — confirm with an EU/UK exit point.')
      );
      for (const b of prePv.slice(0, 3)) preNotes.push('  fired: ' + b.summary);
    }
    for (const g of gatingNotes) preNotes.push(g);
    await addStep({
      key: 'load-before-consent',
      title: 'Landing page loaded, no consent choice made yet',
      startIndex: i0,
      startTs: t0,
      expectPV: null,
      forceVerdict: priorConsentBreach ? 'FAIL' : prePv.length ? 'WARN' : 'INFO',
      pvNote: prePv.length
        ? priorConsentBreach
          ? 'fired with NO consent choice made'
          : 'fired on load, no banner shown'
        : bannerSel
          ? 'nothing fired before the choice'
          : 'no banner shown in this region',
      pvGoodOverride: prePv.length ? (priorConsentBreach ? false : null) : true,
      notes: preNotes,
    });

    /* ---- Step 2: apply the consent choice ---- */
    t0 = Date.now();
    i0 = beacons.length;
    const applied = await cmp.applyConsent(page, scenario.action, result.cmp.detected, ov);
    result.consent = applied;
    await settle(page, beacons, 3000, settleMax, {
      fromIndex: i0,
      requirePv: scenario.expectPV === true,
    });
    const consentState = await cmp.readConsentState(page);
    result.consentState = consentState;

    // Feed the evidence panel the real category states before the first screenshot that
    // should show them, so the consent step itself carries the performance toggle.
    buildConsentPanel(consentPanel, applied, scenario);

    // Close any banner still covering the page, or the journey clicks below will fail.
    const overlay = applied.ok ? await cmp.dismissOverlayIfPresent(page) : { wasOpen: false };
    result.overlayAfterConsent = overlay;

    const consentNotes = [
      applied.ok
        ? 'Consent applied via ' + applied.adapter + ' — ' + applied.method
        : 'COULD NOT APPLY CONSENT. Attempts: ' +
          (applied.attempts || []).map((a) => a.adapter + (a.error ? ' (' + a.error + ')' : '')).join('; '),
    ];
    if (applied.toggles && applied.toggles.length) {
      const perf = applied.toggles.filter((t) => t.kind === 'performance');
      consentNotes.push(
        'Preference centre: ' +
          applied.toggles.length +
          ' toggles seen, ' +
          perf.length +
          ' classified as performance/analytics' +
          (perf.length ? ' (' + perf.map((p) => p.label).join(' | ') + ')' : '')
      );
    }
    if (applied.verification) {
      const v = applied.verification;
      consentNotes.push(
        'Consent verified against OnetrustActiveGroups: ' +
          (v.ok ? 'all categories took the requested value' : v.reason) +
          ' [' + (v.activeRaw || '(empty)') + ']'
      );
      for (const r of v.rows || []) {
        consentNotes.push(
          '  ' + r.id + ' ' + (r.name || '') + ' -> requested ' + (r.want ? 'ON' : 'OFF') +
            ', actual ' + (r.got ? 'ON' : 'OFF') +
            (r.cookie === null || r.cookie === undefined ? '' : ', cookie ' + (r.cookie ? 'ON' : 'OFF')) +
            (r.alwaysActive ? ' (always active by configuration)' : '') +
            (r.critical ? ' [decisive]' : '') +
            (r.ok ? '' : r.notSettable ? '  <-- not settable on this site' : '  <-- MISMATCH')
        );
      }
      if (v.advisoryReason) consentNotes.push(v.advisoryReason);
    }
    if (applied.downgradeReason) consentNotes.push(applied.downgradeReason);
    if (applied.consentRecordChanged === false && applied.ok) {
      consentNotes.push('Warning: the stored consent record did not change during this action.');
    }
    if (overlay.wasOpen) {
      consentNotes.push(
        overlay.closed
          ? 'Consent UI was still on screen after the choice and was closed' +
            (overlay.method ? ' via ' + overlay.method : '') + ' before continuing.'
          : 'Consent UI (' + overlay.selector + ') was still on screen and could not be closed; it may have blocked the journey steps below.'
      );
    }
    // Only the API path reports an explicit per-group state; via the preference centre
    // the groups carry their live value instead, and the verification rows above
    // already say requested-vs-actual for every one of them.
    if (applied.groups && applied.groups.some((g) => g.state !== undefined)) {
      consentNotes.push(
        'OneTrust payload: ' +
          applied.groups
            .filter((g) => g.state !== undefined)
            .map((g) => g.id + '=' + g.state)
            .join(', ')
      );
    }
    if (applied.categories) {
      consentNotes.push(
        'Tealium categories: all=[' +
          (applied.categories.all || []).join(',') +
          '] performance=[' +
          (applied.categories.perf || []).join(',') +
          '] applied=[' +
          (applied.categories.applied || []).join(',') +
          ']'
      );
    }

    await addStep({
      key: 'after-' + scenario.action,
      title: scenario.label + ' applied (no page refresh)',
      startIndex: i0,
      startTs: t0,
      expectPV: scenario.expectPV,
      forceVerdict: applied.ok ? null : 'BLOCKED',
      priorPvCount: prePv.length,
      notes: consentNotes,
    });

    const consentBaseline = await cmp.consentSignature(page);
    result.consentSignature = consentBaseline;

    if (typeof opts.onProgress === 'function') {
      try {
        opts.onProgress({
          type: 'consent',
          site: siteUrl,
          scenario: scenario.id,
          scenarioLabel: scenario.label,
          consent: {
            ok: applied.ok,
            adapter: applied.adapter,
            method: applied.method,
            reason: applied.reason || applied.downgradeReason || null,
            verified: applied.verification ? applied.verification.ok : null,
            activeGroups: applied.verification ? applied.verification.activeRaw : null,
            rows: applied.verification ? applied.verification.rows : null,
            advisory: applied.verification ? applied.verification.advisoryReason : null,
          },
          cmp: result.cmp,
          gatingNotes,
        });
      } catch (e) {}
    }

    if (!applied.ok) {
      result.error =
        'Consent could not be applied or verified; downstream steps skipped so that no false pass is reported. ' +
        (applied.reason || applied.downgradeReason || '');
      await context.close();
      return result;
    }

    /* ---- Proof shot: the preference centre showing the performance toggle ---- *
     * A cookie value is evidence, but the switch a visitor would actually see is
     * the evidence a reader trusts. Opened read-only and closed again.           */
    if (opts.toggleProof !== false && (result.cmp.detected || []).includes('onetrust')) {
      t0 = Date.now();
      i0 = beacons.length;
      const perfIds = (consentPanel.chips || [])
        .filter((c) => c.perf)
        .map((c) => String(c.label).split(' ')[0]);
      let pc = { ok: false, reason: 'not attempted' };
      try {
        pc = await cmp.OT.showPerformanceCategory(page, perfIds);
      } catch (e) {
        pc = { ok: false, reason: String((e && e.message) || e) };
      }
      await settle(page, beacons, 1200, Math.min(settleMax, 5000));

      const notes = [];
      let verdict = 'SKIPPED';
      if (pc.ok) {
        notes.push('Preference centre reopened via ' + pc.opened + ' (no setting was changed here).');
        if (pc.nav) notes.push('Category shown: "' + pc.nav + '"');
        if (pc.toggleFound) {
          const shown = pc.toggleOn ? 'ON' : 'OFF';
          const expected = consentPanel.performance;
          notes.push(
            'The ' + (pc.label || pc.groupId) + ' switch is visibly ' + shown +
              (expected ? ', and the stored consent says ' + expected + '.' : '.')
          );
          if (expected && shown !== expected) {
            verdict = 'FAIL';
            notes.push(
              'MISMATCH: the preference centre shows ' + shown + ' while the consent record says ' +
                expected + '. A visitor checking their settings would be told something untrue.'
            );
          } else {
            verdict = 'PASS';
          }
        } else {
          notes.push('The performance toggle could not be located in the preference centre markup.');
          verdict = 'SKIPPED';
        }
      } else {
        notes.push('Could not show the preference centre: ' + pc.reason);
      }

      await addStep({
        key: 'performance-toggle-proof',
        title: 'Preference centre — Analytics/Performance toggle as the visitor sees it',
        startIndex: i0,
        startTs: t0,
        expectPV: null,
        forceVerdict: verdict,
        pvNote: 'consent UI shown as proof — not a page-view check',
        pvGoodOverride: null,
        notes,
      });

      await cmp.OT.closePreferenceCentre(page).catch(() => {});
      await cmp.dismissOverlayIfPresent(page).catch(() => {});
    }

    /* ---- Journey steps: internal link click, then two internal searches ---- *
     * Deliberately no page refresh anywhere below this line.                   */
    if (scenario.journey) {
      // Under Accept All the journey is a control, not a compliance check: it exists to
      // show that an internal click DOES fire a page view when consented. If it does
      // not, that is worth knowing but it is not the site failing the audit.
      const isControl = scenario.id === 'accept_all';
      const controlNote =
        'This is the Accept All control journey, not a compliance check. No page view fired here even with full consent, which means the "no page view" results under Reject All cannot be read as proof on their own — check how this site tags internal navigation.';

      // Internal link click
      t0 = Date.now();
      i0 = beacons.length;
      const link = await clickInternalLink(page, siteUrl, ov);
      await settle(page, beacons, 3000, settleMax, {
        fromIndex: i0,
        requirePv: link.ok && scenario.journeyExpectPV === true,
      });
      const linkDrift = await consentDrift(page, consentBaseline);
      const linkNotes = [];
      if (linkDrift) linkNotes.push(linkDrift);
      if (link.ok) {
        linkNotes.push('Clicked internal link "' + (link.target && link.target.text) + '" -> ' + link.to);
        linkNotes.push('Same registrable domain as the audited site: ' + (link.sameDomain ? 'yes' : 'NO'));
        linkNotes.push('No page refresh was performed; navigation came from the click itself.');
      } else {
        linkNotes.push('Internal link step could not run: ' + link.reason);
      }
      await addStep({
        key: 'internal-link-click',
        title: 'Internal link clicked (same domain), consent unchanged',
        startIndex: i0,
        startTs: t0,
        expectPV: link.ok ? scenario.journeyExpectPV : null,
        forceVerdict: link.ok ? null : 'SKIPPED',
        softFail: isControl,
        softFailNote: controlNote,
        consentDrifted: !!linkDrift,
        notes: linkNotes,
      });

      // Two internal searches
      for (let s = 0; s < opts.searchCount; s++) {
        const term = randomTerm(s);
        t0 = Date.now();
        i0 = beacons.length;
        const sr = await doInternalSearch(page, term, ov);
        await settle(page, beacons, 3000, settleMax, {
          fromIndex: i0,
          requirePv: sr.ok && scenario.journeyExpectPV === true,
        });
        const searchDrift = await consentDrift(page, consentBaseline);
        const notes = [];
        if (searchDrift) notes.push(searchDrift);
        if (sr.ok) {
          notes.push(
            'Searched for "' +
              term +
              '" using ' +
              sr.selector +
              (sr.viaToggle ? ' (opened via ' + sr.viaToggle + ')' : '') +
              (sr.typed && sr.typed !== term ? ' — box actually contained "' + sr.typed + '"' : '')
          );
          if (sr.residue) {
            notes.push(
              'The previous search term could not be cleared from the box (left "' +
                sr.residue +
                '"), so the query submitted was a combination. The page-view check is unaffected.'
            );
          }
          if (sr.submitMethod) notes.push('Enter did not submit; used the ' + sr.submitMethod + ' instead.');
          notes.push('Results URL: ' + sr.to + (sr.navigated ? '' : ' (no URL change — in-page results)'));
        } else {
          notes.push('Search ' + (s + 1) + ' could not run: ' + sr.reason);
        }
        // Results rendered in place are not a new page, so a site may legitimately not
        // send a page view. Do not call that a failure when a page view was expected.
        const inPageResults = sr.ok && !sr.navigated;
        await addStep({
          key: 'internal-search-' + (s + 1),
          title: 'Internal search #' + (s + 1) + ' for "' + term + '"',
          startIndex: i0,
          startTs: t0,
          expectPV: sr.ok ? scenario.journeyExpectPV : null,
          forceVerdict: sr.ok ? null : 'SKIPPED',
          consentDrifted: !!searchDrift,
          softFail: isControl || inPageResults,
          softFailNote: inPageResults
            ? 'The search returned results in place without a URL change, so no new page view is necessarily expected here. Reported as a warning rather than a failure.'
            : controlNote,
          notes,
        });
      }
    }
  } catch (e) {
    result.error = String((e && e.stack) || e);
  } finally {
    try {
      await context.close();
    } catch {}
  }

  return result;
}

/* ------------------------------------------------------------------ *
 * Run every scenario for one site
 * ------------------------------------------------------------------ */
async function auditSite(browser, siteUrl, opts, outDirs, log) {
  const started = Date.now();
  const site = {
    url: siteUrl,
    slug: slugify(siteUrl),
    startedAt: new Date(started).toISOString(),
    scenarios: [],
  };

  for (const sc of buildScenarios(opts)) {
    if (typeof opts.shouldStop === 'function' && opts.shouldStop()) {
      site.stopped = true;
      log('    stopped before: ' + sc.label);
      break;
    }
    log('    - scenario: ' + sc.label);
    if (typeof opts.onProgress === 'function') {
      try {
        opts.onProgress({ type: 'scenario-start', site: siteUrl, scenario: sc.id, scenarioLabel: sc.label });
      } catch (e) {}
    }
    let r;
    try {
      r = await runScenario(browser, siteUrl, sc, opts, outDirs);
    } catch (e) {
      r = { id: sc.id, label: sc.label, steps: [], error: String((e && e.stack) || e) };
    }
    const fails = r.steps.filter((s) => s.verdict === 'FAIL').length;
    log(
      '      -> ' +
        r.steps.length +
        ' steps, ' +
        fails +
        ' fail' +
        (r.error ? ' (error: ' + String(r.error).split('\n')[0] + ')' : '')
    );
    site.scenarios.push(r);
  }

  site.durationMs = Date.now() - started;
  site.summary = summarizeSite(site);
  return site;
}

function summarizeSite(site) {
  let pass = 0,
    fail = 0,
    warn = 0,
    skipped = 0,
    blocked = 0;
  const failures = [];
  for (const sc of site.scenarios) {
    for (const st of sc.steps) {
      if (st.verdict === 'PASS') pass++;
      else if (st.verdict === 'FAIL') {
        fail++;
        failures.push(sc.label + ' / ' + st.title + ' (PV seen: ' + st.pvCount + ')');
      } else if (st.verdict === 'WARN') warn++;
      else if (st.verdict === 'SKIPPED') skipped++;
      else if (st.verdict === 'BLOCKED') blocked++;
    }
  }
  // Firing before the banner is answered shows up once per scenario, but it is one
  // finding about the site, so report it once and loudly.
  const priorScenarios = site.scenarios.filter((s) => s.priorConsentPv > 0 && s.bannerShown);
  const firesBeforeConsent = priorScenarios.length > 0;
  if (firesBeforeConsent) {
    const worst = Math.max.apply(null, priorScenarios.map((s) => s.priorConsentPv));
    failures.unshift(
      'Fires a page view on load, before any consent choice (' +
        worst +
        ' page view(s), seen in ' +
        priorScenarios.length +
        ' of ' +
        site.scenarios.length +
        ' scenarios)'
    );
  }

  // A scenario that never produced a step did not run at all — usually a network blip.
  // Reporting the site as a clean pass would hide that a whole check is missing.
  const notRun = site.scenarios.filter((s) => !(s.steps || []).length);
  if (notRun.length) {
    failures.push(
      notRun.length +
        ' scenario(s) did not run and were not tested: ' +
        notRun
          .map((s) => s.label + (s.error ? ' (' + String(s.error).split('\n')[0].slice(0, 90) + ')' : ''))
          .join('; ')
    );
  }

  const cmpInfo = site.scenarios.map((s) => s.cmp).find((c) => c && c.detected && c.detected.length);
  // Control check: did a page view ever fire under Accept All? If not, "no PV on reject"
  // proves nothing, so the whole site result is inconclusive.
  const accept = site.scenarios.find((s) => s.id === 'accept_all');
  const acceptPv = accept ? accept.steps.some((s) => s.pvCount > 0) : null;
  return {
    pass,
    fail,
    warn,
    skipped,
    blocked,
    failures,
    cmp: cmpInfo ? cmpInfo.detected.join(', ') : 'not detected',
    scenariosNotRun: notRun.length,
    overall:
      fail > 0
        ? 'FAIL'
        : notRun.length
          ? 'INCOMPLETE'
          : acceptPv === false
            ? 'INCONCLUSIVE'
            : blocked > 0
              ? 'BLOCKED'
              : 'PASS',
    controlPageViewSeenOnAccept: acceptPv,
    firesPageViewBeforeConsent: firesBeforeConsent,
  };
}

module.exports = { auditSite, buildScenarios, slugify, registrableDomain };
