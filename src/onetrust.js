'use strict';
/**
 * Dedicated OneTrust adapter.
 *
 * OneTrust is the platform this audit meets most often, and the one where a silent
 * failure is most dangerous: if `UpdateConsent` quietly does nothing, Reject All would
 * "pass" simply because consent was never refused in the first place. So every action
 * here is followed by a verification against `OnetrustActiveGroups` and the
 * `OptanonConsent` cookie, and the caller is told when reality does not match intent.
 *
 * Three ways to set consent are tried, in order:
 *   1. the JS API           (OneTrust.AllowAll / RejectAll / UpdateConsent)
 *   2. the preference centre (real #ot-group-id-* toggles, then Save)
 *   3. the banner buttons    (handled by the generic adapter in cmp.js)
 */

const PERF_NAME_RE = /performance|analyt|statistic|measurement/i;
const NECESSARY_NAME_RE = /strictly necessary|necessary|essential|required/i;

/* ------------------------------------------------------------------ *
 * Readiness
 * ------------------------------------------------------------------ */
async function waitReady(page, timeout = 12000) {
  return page
    .waitForFunction(
      () => {
        const OT = window.OneTrust;
        if (!OT || typeof OT.GetDomainData !== 'function') return false;
        try {
          const d = OT.GetDomainData();
          return !!(d && Array.isArray(d.Groups) && d.Groups.length);
        } catch (e) {
          return false;
        }
      },
      null,
      { timeout }
    )
    .then(() => true)
    .catch(() => false);
}

/* ------------------------------------------------------------------ *
 * Group metadata and live state
 * ------------------------------------------------------------------ */
async function readGroups(page) {
  return page
    .evaluate(() => {
      const parseCookie = (name) => {
        const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
        return m ? decodeURIComponent(m[1]) : '';
      };
      // OptanonConsent carries the authoritative record, e.g. groups=C0001:1,C0002:0
      const optanon = parseCookie('OptanonConsent');
      const cookieGroups = {};
      const gm = /(?:^|&)groups=([^&]*)/.exec(optanon);
      if (gm) {
        for (const pair of decodeURIComponent(gm[1]).split(',')) {
          const [id, val] = pair.split(':');
          if (id) cookieGroups[id.trim()] = val === '1';
        }
      }

      let data = null;
      try {
        data = window.OneTrust && typeof window.OneTrust.GetDomainData === 'function'
          ? window.OneTrust.GetDomainData()
          : null;
      } catch (e) {
        data = null;
      }

      const activeRaw = String(window.OnetrustActiveGroups || '');
      const active = new Set(activeRaw.split(',').map((s) => s.trim()).filter(Boolean));

      const flat = [];
      const walk = (groups, parentId) => {
        if (!Array.isArray(groups)) return;
        for (const g of groups) {
          const id = String(g.CustomGroupId || g.OptanonGroupId || '').trim();
          if (id) {
            flat.push({
              id,
              name: String(g.GroupName || ''),
              description: String(g.GroupDescription || '').slice(0, 180),
              status: String(g.Status || ''),
              parent: parentId || null,
              hasToggle: g.ShowSubgroup !== undefined ? true : true,
              active: active.has(id),
              cookieValue: Object.prototype.hasOwnProperty.call(cookieGroups, id) ? cookieGroups[id] : null,
            });
          }
          if (Array.isArray(g.SubGroups) && g.SubGroups.length) walk(g.SubGroups, id);
        }
      };
      if (data) walk(data.Groups, null);

      return {
        groups: flat,
        activeRaw,
        cookieGroups,
        hasCookie: !!optanon,
        geolocation: data && data.geolocation ? data.geolocation : null,
        bannerShown: !!document.querySelector('#onetrust-banner-sdk'),
      };
    })
    .catch(() => null);
}

/** Always-active categories stay on whatever the visitor chooses — that is configuration, not a failure. */
function isAlwaysActive(g) {
  return /always active/i.test(g.status || '');
}

function isNecessary(g) {
  return /^C0001$/i.test(g.id) || NECESSARY_NAME_RE.test(g.name) || isAlwaysActive(g);
}

function isPerformance(g, forcedIds) {
  if (forcedIds && forcedIds.length) {
    return forcedIds.some((f) => String(f).toUpperCase() === g.id.toUpperCase());
  }
  // Match on the group NAME and id only. Targeting groups describe themselves with
  // words like "analytics" and "measure", so descriptions are not safe to match on.
  return /^C0002$/i.test(g.id) || PERF_NAME_RE.test(g.name);
}

/**
 * What every category should look like after an action, and which of those
 * expectations the scenario actually stands or falls on.
 *
 * Sites routinely carry a category that cannot be switched on at all — deprecated, or
 * simply absent from the preference centre. Failing the whole scenario over that would
 * block real audits for no reason, so expectations are split:
 *
 *   want OFF  -> always critical. Something left on can still fire tracking.
 *   want ON   -> critical only for the performance category, which is the one the
 *                page-view question actually hinges on. Everything else is advisory:
 *                it only affects how cleanly performance was isolated.
 *
 * Returns { desired: {id: bool}, critical: [id], labels: {id: name} }.
 */
function expectedState(action, groups, forcedPerfIds) {
  const desired = {};
  const critical = [];
  const labels = {};
  for (const g of groups) {
    if (g.parent) continue; // decide on top-level categories only
    const nec = isNecessary(g);
    const perf = isPerformance(g, forcedPerfIds);
    let want;
    if (action === 'accept_all') want = true;
    else if (action === 'reject_all') want = nec;
    else if (action === 'performance_opt_in') want = nec || perf;
    else if (action === 'performance_opt_out') want = nec || !perf;
    else want = null;
    if (want === null) continue;
    desired[g.id] = want;
    labels[g.id] = g.name;
    if (!want || (want && perf && !nec)) critical.push(g.id);
  }
  return { desired, critical, labels };
}

/* ------------------------------------------------------------------ *
 * Applying consent
 * ------------------------------------------------------------------ */
async function applyViaApi(page, action, desired) {
  return page
    .evaluate(
      ({ action, desired }) => {
        const OT = window.OneTrust;
        if (!OT) return null;
        try {
          if (action === 'accept_all' && typeof OT.AllowAll === 'function') {
            OT.AllowAll();
            return 'OneTrust.AllowAll()';
          }
          if (action === 'reject_all' && typeof OT.RejectAll === 'function') {
            OT.RejectAll();
            return 'OneTrust.RejectAll()';
          }
          if (typeof OT.UpdateConsent === 'function') {
            const payload = Object.keys(desired)
              .map((id) => id + ':' + (desired[id] ? 1 : 0))
              .join(',');
            if (!payload) return null;
            OT.UpdateConsent('Category', payload);
            return 'OneTrust.UpdateConsent("Category","' + payload + '")';
          }
        } catch (e) {
          return null;
        }
        return null;
      },
      { action, desired }
    )
    .catch(() => null);
}

async function pcIsOpen(page, timeout = 7000) {
  return page
    .waitForFunction(
      () => {
        const el = document.querySelector('#onetrust-pc-sdk');
        if (!el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
        if (el.getBoundingClientRect().height < 80) return false;
        // The category toggles must have rendered, or there is nothing to set yet.
        return !!el.querySelector('input[id^="ot-group-id-"], input[data-optanongroupid]');
      },
      null,
      { timeout }
    )
    .then(() => true)
    .catch(() => false);
}

/**
 * Open the preference centre. The visible "Cookie Settings" control is tried first
 * because that is what a visitor would press; ToggleInfoDisplay is the fallback, and it
 * is what makes the audit still possible in regions where no banner is shown at all.
 */
async function openPreferenceCentre(page) {
  if (await pcIsOpen(page, 500)) return 'already open';

  // The persistent "Manage Cookie Preferences" launcher is what a visitor would use to
  // check their own settings, so try it before falling back to the SDK call.
  const openers = [
    '#onetrust-pc-btn-handler',
    '.ot-sdk-show-settings',
    '#ot-sdk-btn',
    '.optanon-show-settings',
    '#ot-sdk-btn-floating',
    '.ot-floating-button__open',
    '#ot-sdk-btn-floating button',
    '[title*="Manage Cookie Preferences" i]',
    '[aria-label*="Manage Cookie Preferences" i]',
    '[aria-label*="cookie preference" i]',
  ];
  for (const sel of openers) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) === 0) continue;
    if (!(await loc.isVisible().catch(() => false))) continue;
    await loc.click({ timeout: 5000 }).catch(() => {});
    if (await pcIsOpen(page)) return 'click ' + sel;
  }

  const viaApi = await page
    .evaluate(() => {
      const OT = window.OneTrust;
      if (OT && typeof OT.ToggleInfoDisplay === 'function') {
        OT.ToggleInfoDisplay();
        return true;
      }
      return false;
    })
    .catch(() => false);
  if (viaApi && (await pcIsOpen(page))) return 'OneTrust.ToggleInfoDisplay()';

  return null;
}

/** Set each category toggle in the preference centre, then save. */
async function applyViaPreferenceCentre(page, desired) {
  const opened = await openPreferenceCentre(page);
  if (!opened) return { ok: false, reason: 'preference centre would not open' };

  await page.waitForTimeout(600);

  const toggled = await page
    .evaluate((desired) => {
      const report = [];
      for (const id of Object.keys(desired)) {
        const want = !!desired[id];
        const input =
          document.querySelector('#ot-group-id-' + CSS.escape(id)) ||
          document.querySelector('input[data-optanongroupid="' + CSS.escape(id) + '"]') ||
          document.querySelector('input[name="ot-group-id-' + CSS.escape(id) + '"]');
        if (!input) {
          report.push({ id, found: false, want });
          continue;
        }
        const was = !!input.checked;
        if (was !== want) {
          const label =
            document.querySelector('label[for="' + CSS.escape(input.id) + '"]') ||
            input.closest('.ot-tgl') ||
            input;
          try {
            label.click();
          } catch (e) {
            try {
              input.click();
            } catch (e2) {}
          }
        }
        report.push({ id, found: true, was, want, now: !!input.checked });
      }
      return report;
    }, desired)
    .catch(() => []);

  await page.waitForTimeout(400);

  let saved = null;
  for (const sel of ['.save-preference-btn-handler', '#onetrust-pc-sdk .save-preference-btn-handler']) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) === 0) continue;
    if (!(await loc.isVisible().catch(() => false))) continue;
    try {
      await loc.click({ timeout: 5000 });
      saved = sel;
      break;
    } catch (e) {
      /* try next */
    }
  }

  const missing = toggled.filter((t) => !t.found).map((t) => t.id);
  return {
    ok: !!saved,
    reason: saved ? null : 'could not click Save in the preference centre',
    opened,
    saved,
    toggles: toggled,
    missing,
  };
}

/* ------------------------------------------------------------------ *
 * Verification
 * ------------------------------------------------------------------ */
/**
 * Compare what we asked for with what OneTrust actually recorded.
 * `OnetrustActiveGroups` is the live signal tags read; `OptanonConsent` is the stored
 * record. Both are reported, and a mismatch on the live signal is what matters.
 */
async function verify(page, desired, critical) {
  const state = await readGroups(page);
  if (!state) return { ok: false, reason: 'OneTrust state could not be read' };

  const criticalSet = new Set(critical || Object.keys(desired));
  const active = new Set(state.activeRaw.split(',').map((s) => s.trim()).filter(Boolean));
  const rows = [];
  const mismatches = [];
  const advisory = [];
  const byId = new Map(state.groups.map((g) => [g.id, g]));

  for (const id of Object.keys(desired)) {
    const want = !!desired[id];
    const got = active.has(id);
    const g = byId.get(id) || { id, name: '', status: '' };
    const alwaysOn = isAlwaysActive(g);
    const matched = got === want || (alwaysOn && got);
    const isCritical = criticalSet.has(id);
    const row = {
      id,
      name: g.name,
      want,
      got,
      cookie: g.cookieValue,
      alwaysActive: alwaysOn,
      critical: isCritical,
      ok: matched,
      // A category absent from the consent cookie entirely is not settable on this site.
      notSettable: !matched && want && g.cookieValue === null,
    };
    rows.push(row);
    if (!matched) (isCritical ? mismatches : advisory).push(row);
  }

  const describe = (list) =>
    list.map((r) => r.id + ' ' + (r.name || '') + ' wanted ' + (r.want ? 'ON' : 'OFF')).join('; ');

  return {
    ok: mismatches.length === 0,
    rows,
    mismatches,
    advisory,
    activeRaw: state.activeRaw,
    hasCookie: state.hasCookie,
    reason: mismatches.length
      ? mismatches.length + ' decisive categor(y/ies) did not take the requested value: ' + describe(mismatches)
      : null,
    advisoryReason: advisory.length
      ? advisory.length +
        ' non-decisive categor(y/ies) could not be set: ' +
        describe(advisory) +
        '. ' +
        (advisory.every((r) => r.notSettable)
          ? 'These are absent from the site\'s consent record, so they are not switchable at all — the performance result is unaffected.'
          : 'The performance result is unaffected, but performance was not isolated as cleanly as intended.')
      : null,
  };
}

/**
 * Reopen the preference centre and bring the Analytics / Performance category into
 * view, so a screenshot can show the toggle itself in the state the audit set it to.
 * This is the proof a reader actually trusts: not just a value in a cookie, but the
 * switch the visitor would see.
 */
async function showPerformanceCategory(page, perfIds) {
  const opened = await openPreferenceCentre(page);
  if (!opened) return { ok: false, reason: 'the preference centre would not open' };

  await page.waitForTimeout(700);

  const picked = await page
    .evaluate(
      ({ ids }) => {
        const root = document.querySelector('#onetrust-pc-sdk');
        if (!root) return { nav: null };
        const re = /analytic|performance/i;

        // Two-pane layouts need the category selected on the left before its toggle
        // appears on the right.
        const navs = Array.from(
          root.querySelectorAll('.ot-cat-item, li.ot-cat-item, li, .ot-accordion-layout, [role="tab"], .ot-cat-header')
        );
        for (const n of navs) {
          const t = (n.innerText || '').trim();
          if (!t || t.length > 70) continue;
          if (!re.test(t)) continue;
          const btn =
            n.matches('button,[role="tab"]')
              ? n
              : n.querySelector('button,[role="tab"],.ot-cat-header,h3,h4') || n;
          try {
            btn.click();
          } catch (e) {}
          return { nav: t.split('\n')[0].slice(0, 60) };
        }
        return { nav: null };
      },
      { ids: perfIds || [] }
    )
    .catch(() => ({ nav: null }));

  await page.waitForTimeout(600);

  const toggle = await page
    .evaluate(
      ({ ids }) => {
        const root = document.querySelector('#onetrust-pc-sdk') || document;
        const tryIds = (ids || []).concat(['C0002']);
        for (const id of tryIds) {
          let inp = null;
          try {
            inp =
              root.querySelector('#ot-group-id-' + CSS.escape(id)) ||
              root.querySelector('input[data-optanongroupid="' + CSS.escape(id) + '"]');
          } catch (e) {}
          if (!inp) continue;
          const host = inp.closest('.ot-cat-item, .ot-accordion-layout, li, div') || inp;
          try {
            host.scrollIntoView({ block: 'center' });
          } catch (e) {}
          let label = '';
          const lab = document.querySelector('label[for="' + CSS.escape(inp.id) + '"]');
          if (lab) label = (lab.innerText || '').trim();
          if (!label && host) label = (host.innerText || '').trim().split('\n')[0];
          return { found: true, id: id, on: !!inp.checked, label: label.slice(0, 60) };
        }
        return { found: false };
      },
      { ids: perfIds || [] }
    )
    .catch(() => ({ found: false }));

  await page.waitForTimeout(400);
  return {
    ok: true,
    opened,
    nav: picked.nav,
    toggleFound: !!toggle.found,
    toggleOn: toggle.found ? !!toggle.on : null,
    groupId: toggle.id || null,
    label: toggle.label || '',
  };
}

/** Close the preference centre again without changing anything. */
async function closePreferenceCentre(page) {
  for (const sel of [
    '#onetrust-pc-sdk #close-pc-btn-handler',
    '#onetrust-pc-sdk .ot-close-icon',
    '#onetrust-pc-sdk [aria-label="Close" i]',
  ]) {
    const loc = page.locator(sel).first();
    if ((await loc.count().catch(() => 0)) === 0) continue;
    if (!(await loc.isVisible().catch(() => false))) continue;
    try {
      await loc.click({ timeout: 4000 });
      await page.waitForTimeout(500);
      if (!(await pcIsOpen(page, 600))) return true;
    } catch (e) {
      /* try the next one */
    }
  }
  await page
    .evaluate(() => {
      const OT = window.OneTrust;
      if (OT && typeof OT.Close === 'function') OT.Close();
      else if (OT && typeof OT.ToggleInfoDisplay === 'function') OT.ToggleInfoDisplay();
    })
    .catch(() => {});
  await page.waitForTimeout(600);
  return !(await pcIsOpen(page, 600));
}

/**
 * OneTrust writes the new consent asynchronously and only then broadcasts
 * OneTrustGroupsUpdated, so a single check a moment after the call reports a mismatch
 * that resolves itself a second later. Poll until the state settles.
 */
async function verifySettled(page, desired, critical, timeout = 9000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeout) {
    last = await verify(page, desired, critical);
    if (last && last.ok) return last;
    await page.waitForTimeout(400);
  }
  return last || { ok: false, reason: 'consent state could not be read at all' };
}

/* ------------------------------------------------------------------ *
 * Script-blocking audit
 * ------------------------------------------------------------------ */
/**
 * OneTrust gates tags by rewriting <script type="text/plain" class="optanon-category-C0002">.
 * An analytics script with no category class and a live type is NOT under consent control
 * at all — which is the single most useful thing an auditor can learn about a page.
 */
// Enterprise sites increasingly serve their tag loader from their own domain, so a
// vendor cannot be recognised by hostname alone — the inline bootstrap code and the
// globals it creates are often the only clue.
const SCRIPT_VENDORS = [
  [/AppMeasurement|\/b\/ss\/|omniture|s_code|s_account|\bsatelliteLib\b/i, 'Adobe Analytics'],
  [/\balloy\b|adobedc|launch-[0-9a-f]{8,}|adobedtm|_satellite|adobeDataLayer/i, 'Adobe Launch / Web SDK'],
  [/tiqcdn|utag\.js|utag\.sync|utag_data|\btealium\b/i, 'Tealium'],
  [/googletagmanager\.com|[/.]gtm\.js|gtag\/js|\bdataLayer\b|GTM-[A-Z0-9]{4,}/i, 'Google Tag Manager / gtag'],
  [/google-analytics\.com|analytics\.js|\bG-[A-Z0-9]{8,}\b|\bUA-\d{4,}-\d+\b/i, 'Google Analytics'],
];

async function scanScriptGating(page) {
  return page
    .evaluate((vendorSrcs) => {
      const vendors = vendorSrcs.map(([src, name]) => [new RegExp(src, 'i'), name]);
      const scripts = Array.from(document.querySelectorAll('script'));
      const out = [];
      let otBlocked = 0;

      for (const s of scripts) {
        const src = s.src || '';
        const inline = src ? '' : (s.textContent || '').slice(0, 1500);
        const cls = String(s.className || '');
        const type = (s.getAttribute('type') || '').toLowerCase();
        const m = cls.match(/optanon-category-([A-Za-z0-9,\-]+)/i);
        if (m || type === 'text/plain') otBlocked++;

        const probe = src + ' ' + (s.id || '') + ' ' + cls + ' ' + inline;
        let vendor = null;
        for (const [re, name] of vendors) {
          if (re.test(probe)) {
            vendor = name;
            break;
          }
        }
        if (!vendor) continue;

        out.push({
          vendor,
          src: src ? src.slice(0, 170) : '(inline script)',
          firstParty: src ? new URL(src, location.href).hostname === location.hostname : true,
          type: s.getAttribute('type') || '',
          categories: m ? m[1] : '',
          blockedNow: type === 'text/plain',
          gated: !!m || type === 'text/plain',
          otIgnored: s.hasAttribute('data-ot-ignore'),
        });
      }

      return {
        scripts: out,
        totalScripts: scripts.length,
        otBlockedCount: otBlocked,
        otPresent: !!window.OneTrust,
      };
    }, SCRIPT_VENDORS.map(([re, name]) => [re.source, name]))
    .catch(() => ({ scripts: [], totalScripts: 0, otBlockedCount: 0, otPresent: false }));
}

/** Turn the scan into findings worth printing. */
function summariseGating(scan) {
  const notes = [];
  if (!scan) return notes;
  const list = Array.isArray(scan) ? scan : scan.scripts || [];
  const meta = Array.isArray(scan) ? {} : scan;

  if (!list.length) {
    if (meta.otPresent) {
      notes.push(
        'Tag gating: no analytics script tag could be identified in the DOM' +
          (meta.totalScripts ? ' (of ' + meta.totalScripts + ' script tags)' : '') +
          '. The tags are most likely injected from a first-party loader or a worker, so whether consent gates them cannot be judged from the markup — rely on the beacon results below.'
      );
      if (meta.otBlockedCount) {
        notes.push(
          'OneTrust script blocking IS in use on this page: ' +
            meta.otBlockedCount +
            ' script tag(s) carry an optanon category or are held as text/plain.'
        );
      } else {
        notes.push(
          'No OneTrust-blocked script tags found at all, so OneTrust script blocking does not appear to be gating tags on this page. Anything that stops a tag must be inside the tag manager itself.'
        );
      }
    }
    return notes;
  }

  const ungated = list.filter((s) => !s.gated && !s.otIgnored);
  const gated = list.filter((s) => s.gated);
  if (gated.length) {
    const byCat = {};
    for (const s of gated) {
      const key = s.categories || '(blocked, category unknown)';
      byCat[key] = byCat[key] || new Set();
      byCat[key].add(s.vendor);
    }
    notes.push(
      'OneTrust script gating: ' +
        Object.entries(byCat)
          .map(([cat, vs]) => Array.from(vs).join(' + ') + ' -> ' + cat)
          .join('; ')
    );
  }
  if (ungated.length) {
    const vs = Array.from(new Set(ungated.map((s) => s.vendor)));
    notes.push(
      'NOT under OneTrust script control: ' +
        vs.join(', ') +
        '. These tags carry no optanon-category class and are not blocked, so consent cannot stop them loading — they can only be held back by logic inside the tag itself.'
    );
  }
  return notes;
}

module.exports = {
  waitReady,
  readGroups,
  expectedState,
  applyViaApi,
  applyViaPreferenceCentre,
  openPreferenceCentre,
  closePreferenceCentre,
  showPerformanceCategory,
  verify,
  verifySettled,
  pcIsOpen,
  scanScriptGating,
  summariseGating,
  isAlwaysActive,
  isNecessary,
  isPerformance,
};
