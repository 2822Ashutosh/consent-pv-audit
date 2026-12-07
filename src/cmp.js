'use strict';
/**
 * Consent-platform adapters.
 *
 * Four actions are supported per platform:
 *   acceptAll()          - consent to everything
 *   rejectAll()          - refuse everything that can be refused
 *   performanceOptIn()   - ONLY the performance/analytics category on
 *   performanceOptOut()  - everything on EXCEPT the performance/analytics category
 *
 * Each adapter tries the platform's JS API first (reliable, no layout guessing) and
 * falls back to clicking the banner / preference centre. Every action reports which
 * method actually worked, so the audit trail shows how consent was set.
 */

const { asList } = require('./overrides.js');
const OT = require('./onetrust.js');

const PERF_LABEL_RE = /performance|analyt|statistic|measurement|audience measurement|misura/i;
const NECESSARY_LABEL_RE =
  /strictly necessary|necessary|essential|required|technical|functional cookies required/i;

/* ------------------------------------------------------------------ *
 * Detection
 * ------------------------------------------------------------------ */
async function detectCmp(page) {
  return page
    .evaluate(() => {
      const has = (fn) => {
        try {
          return !!fn();
        } catch (e) {
          return false;
        }
      };
      const out = [];
      if (has(() => window.OneTrust) || document.getElementById('onetrust-banner-sdk'))
        out.push('onetrust');
      if (has(() => window.utag && window.utag.gdpr)) out.push('tealium');
      if (has(() => window.CookieConsent && window.CookieConsent.dialog) || has(() => window.Cookiebot))
        out.push('cookiebot');
      if (has(() => window.Didomi)) out.push('didomi');
      if (has(() => window.UC_UI)) out.push('usercentrics');
      if (has(() => window.truste)) out.push('trustarc');
      if (has(() => window.Osano)) out.push('osano');
      if (has(() => window.__tcfapi)) out.push('tcf');
      if (document.querySelector('.cky-consent-container')) out.push('cookieyes');
      return out;
    })
    .catch(() => []);
}

async function readConsentState(page) {
  return page
    .evaluate(() => {
      const safe = (fn) => {
        try {
          return fn();
        } catch (e) {
          return undefined;
        }
      };
      const cookieVal = (name) => {
        const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
        return m ? decodeURIComponent(m[1]) : undefined;
      };
      return {
        OnetrustActiveGroups: safe(() => window.OnetrustActiveGroups),
        OptanonConsent: cookieVal('OptanonConsent'),
        OptanonAlertBoxClosed: cookieVal('OptanonAlertBoxClosed'),
        CONSENTMGR: cookieVal('CONSENTMGR'),
        tealiumConsent: safe(() =>
          window.utag && window.utag.gdpr ? window.utag.gdpr.getConsentState() : undefined
        ),
        tealiumCategories: safe(() =>
          window.utag && window.utag.gdpr && window.utag.gdpr.getConsentCategories
            ? window.utag.gdpr.getConsentCategories()
            : undefined
        ),
        CookieConsentStatus: safe(() =>
          window.CookieConsent ? JSON.stringify(window.CookieConsent.consent) : undefined
        ),
        didomi: safe(() =>
          window.Didomi ? JSON.stringify(window.Didomi.getUserConsentStatusForAll()) : undefined
        ),
        usercentrics: safe(() =>
          window.UC_UI ? JSON.stringify(window.UC_UI.getServicesBaseInfo().map((s) => [s.name, s.consent && s.consent.status])) : undefined
        ),
        notice_gdpr_prefs: cookieVal('notice_gdpr_prefs'),
        cookie_names: document.cookie
          .split(';')
          .map((c) => c.split('=')[0].trim())
          .filter(Boolean),
      };
    })
    .catch(() => ({}));
}

/* ------------------------------------------------------------------ *
 * Banner visibility
 * ------------------------------------------------------------------ */
const BANNER_SELECTORS = [
  '#onetrust-banner-sdk',
  '#onetrust-consent-sdk #onetrust-banner-sdk',
  '#CybotCookiebotDialog',
  '#didomi-notice',
  '#usercentrics-root',
  '#truste-consent-track',
  '.osano-cm-dialog',
  '.cky-consent-container',
  '#__tealiumGDPRecModal',
  '#__tealiumGDPRcpPrefs',
  '[id*="cookie-banner" i]',
  '[class*="cookie-banner" i]',
  '[id*="consent" i][role="dialog"]',
  '[aria-label*="cookie" i]',
  '[aria-label*="consent" i]',
];

async function waitForBanner(page, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const found = await page
      .evaluate((sels) => {
        for (const s of sels) {
          let els;
          try {
            els = document.querySelectorAll(s);
          } catch (e) {
            continue;
          }
          for (const el of els) {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            if (
              r.width > 80 &&
              r.height > 40 &&
              cs.visibility !== 'hidden' &&
              cs.display !== 'none' &&
              cs.opacity !== '0'
            ) {
              return s;
            }
          }
        }
        return null;
      }, BANNER_SELECTORS)
      .catch(() => null);
    if (found) return found;
    await page.waitForTimeout(350);
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Click helpers
 * ------------------------------------------------------------------ */
async function clickFirst(page, selectors, label) {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) === 0) continue;
      if (!(await loc.isVisible().catch(() => false))) continue;
      await loc.scrollIntoViewIfNeeded({ timeout: 2500 }).catch(() => {});
      await loc.click({ timeout: 5000 });
      return { ok: true, method: 'click:' + sel, label };
    } catch (e) {
      /* try next */
    }
  }
  return { ok: false };
}

/** Last-resort: find a clickable element whose visible text matches a pattern. */
async function clickByText(page, pattern, opts = {}) {
  const res = await page
    .evaluate(
      ({ src, flags, avoidSrc }) => {
        const re = new RegExp(src, flags);
        const avoid = avoidSrc ? new RegExp(avoidSrc, 'i') : null;
        const nodes = Array.from(
          document.querySelectorAll(
            'button,a,[role="button"],input[type="button"],input[type="submit"],div[tabindex],span[tabindex]'
          )
        );
        for (const el of nodes) {
          const txt = (el.innerText || el.textContent || el.value || '').trim();
          if (!txt || txt.length > 70) continue;
          if (!re.test(txt)) continue;
          if (avoid && avoid.test(txt)) continue;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (r.width < 4 || r.height < 4) continue;
          if (cs.visibility === 'hidden' || cs.display === 'none') continue;
          el.setAttribute('data-cpa-click', '1');
          return { found: true, text: txt };
        }
        return { found: false };
      },
      { src: pattern.source, flags: pattern.flags.replace('g', ''), avoidSrc: opts.avoid || '' }
    )
    .catch(() => ({ found: false }));

  if (!res.found) return { ok: false };
  try {
    await page.locator('[data-cpa-click="1"]').first().click({ timeout: 5000 });
    await page.evaluate(() => {
      document.querySelectorAll('[data-cpa-click]').forEach((e) => e.removeAttribute('data-cpa-click'));
    });
    return { ok: true, method: 'text:"' + res.text + '"', label: res.text };
  } catch (e) {
    await page
      .evaluate(() => {
        document.querySelectorAll('[data-cpa-click]').forEach((e) => e.removeAttribute('data-cpa-click'));
      })
      .catch(() => {});
    return { ok: false };
  }
}

/* ------------------------------------------------------------------ *
 * OneTrust
 * ------------------------------------------------------------------ */
const onetrust = {
  name: 'OneTrust',

  /**
   * One entry point for all four actions. Escalates API -> preference centre, and
   * verifies against OnetrustActiveGroups after each attempt, because an unverified
   * "consent applied" is exactly how a false pass gets into a report.
   */
  async apply(page, action, ov) {
    // OneTrust builds its domain data asynchronously and a banner click can re-init it,
    // so one empty read is not proof that the data is unavailable.
    let ready = false;
    let state = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await page.waitForTimeout(1200);
      ready = (await OT.waitReady(page, attempt === 0 ? 12000 : 4000)) || ready;
      state = await OT.readGroups(page);
      if (state && state.groups.length) break;
    }
    if (!state || !state.groups.length) {
      return {
        ok: false,
        reason: ready
          ? 'OneTrust is present but its category list could not be read after 3 attempts'
          : 'OneTrust did not finish loading in time',
      };
    }

    const forced = asList((ov || {}).performanceGroups);
    const { desired, critical } = OT.expectedState(action, state.groups, forced);
    const attempts = [];
    const base = {
      desired,
      groups: state.groups,
      geolocation: state.geolocation,
      bannerShown: state.bannerShown,
    };

    if (!Object.keys(desired).length) {
      return Object.assign({ ok: false, reason: 'no OneTrust categories to set' }, base);
    }

    const advisoryCount = (v) => ((v && v.advisory) || []).length;
    const perfect = (v) => v && v.ok && advisoryCount(v) === 0;

    // 1. the JS API
    let apiVerification = null;
    const apiMethod = await OT.applyViaApi(page, action, desired);
    if (apiMethod) {
      apiVerification = await OT.verifySettled(page, desired, critical);
      attempts.push({
        via: apiMethod,
        ok: apiVerification.ok,
        reason: apiVerification.reason,
        advisory: apiVerification.advisoryReason,
      });
      if (perfect(apiVerification)) {
        return Object.assign(
          { ok: true, method: apiMethod, verification: apiVerification, attempts },
          base
        );
      }
    } else {
      attempts.push({ via: 'JS API', ok: false, reason: 'API not available for this action' });
    }

    // 2. the real preference centre.
    // Reached not only when the API failed outright, but also when it set the decisive
    // categories while flattening the rest — for an opt-out scenario that difference
    // matters, because it decides whether performance was actually isolated or the run
    // quietly became another Reject All.
    const pc = await OT.applyViaPreferenceCentre(page, desired);
    let pcVerification = null;
    if (pc.ok) {
      pcVerification = await OT.verifySettled(page, desired, critical);
      attempts.push({
        via: 'preference centre',
        ok: pcVerification.ok,
        reason: pcVerification.reason,
        advisory: pcVerification.advisoryReason,
      });
      if (perfect(pcVerification)) {
        return Object.assign(
          {
            ok: true,
            method: 'preference centre (' + pc.opened + ', saved via ' + pc.saved + ')',
            verification: pcVerification,
            pc,
            attempts,
          },
          base
        );
      }
    } else {
      attempts.push({ via: 'preference centre', ok: false, reason: pc.reason });
    }

    // Neither route was perfect. The preference centre has just overwritten whatever the
    // API set, so if the API result was the better of the two, put it back — the live
    // state must match whatever this function ends up reporting.
    let method = pc.ok ? 'preference centre (' + pc.opened + ', saved via ' + pc.saved + ')' : apiMethod;
    if (
      apiMethod &&
      apiVerification &&
      (!pcVerification ||
        (apiVerification.ok && !pcVerification.ok) ||
        (apiVerification.ok === pcVerification.ok &&
          advisoryCount(apiVerification) < advisoryCount(pcVerification)))
    ) {
      await OT.applyViaApi(page, action, desired);
      await OT.verifySettled(page, desired, critical, 5000);
      method = apiMethod + ' (re-applied; it set more categories than the preference centre)';
      attempts.push({ via: 'API re-applied', ok: true, reason: 'better than the preference centre result' });
    }

    const v = await OT.verify(page, desired, critical);
    if (v.ok) {
      return Object.assign({ ok: true, method, verification: v, pc, attempts }, base);
    }
    return Object.assign(
      {
        ok: false,
        method: apiMethod || null,
        desiredPayload: Object.keys(desired).map((k) => k + ':' + (desired[k] ? 1 : 0)).join(','),
        verification: v,
        pc,
        attempts,
        reason: v.reason || 'OneTrust did not record the requested consent',
      },
      base
    );
  },

  // Kept so the generic escalation path in applyConsent still has banner clicks to try.
  async acceptAll(page) {
    return clickFirst(page, [
      '#onetrust-accept-btn-handler',
      '#accept-recommended-btn-handler',
      '.onetrust-close-btn-handler.accept',
    ]);
  },
  async rejectAll(page) {
    return clickFirst(page, [
      '#onetrust-reject-all-handler',
      '.ot-pc-refuse-all-handler',
      '#onetrust-banner-sdk .ot-pc-refuse-all-handler',
    ]);
  },
  async setPerformance(page, perfOn, ov) {
    return genericPreferenceCentre(page, perfOn, ov);
  },
};

/* ------------------------------------------------------------------ *
 * Tealium Consent Manager
 * ------------------------------------------------------------------ */
const PERF_CATEGORY_HINTS = ['analytics', 'monitoring', 'big_data', 'performance'];

const tealium = {
  name: 'Tealium Consent Manager',
  async acceptAll(page) {
    const api = await page
      .evaluate(() => {
        try {
          if (window.utag && window.utag.gdpr) {
            if (typeof window.utag.gdpr.setConsentValue === 'function') {
              window.utag.gdpr.setConsentValue(true);
              return 'utag.gdpr.setConsentValue(true)';
            }
          }
        } catch (e) {}
        return null;
      })
      .catch(() => null);
    if (api) return { ok: true, method: api };
    const c = await clickFirst(page, [
      '#__tealiumGDPRecModal button.accept-all',
      '#consent_prompt_submit',
      '#__tealiumGDPRecModal [id*="accept" i]',
    ]);
    if (c.ok) return c;
    return clickByText(page, /accept all|allow all|i accept|agree to all|accept cookies/i);
  },
  async rejectAll(page) {
    const api = await page
      .evaluate(() => {
        try {
          if (window.utag && window.utag.gdpr) {
            if (typeof window.utag.gdpr.setConsentValue === 'function') {
              window.utag.gdpr.setConsentValue(false);
              return 'utag.gdpr.setConsentValue(false)';
            }
          }
        } catch (e) {}
        return null;
      })
      .catch(() => null);
    if (api) return { ok: true, method: api };
    const c = await clickFirst(page, [
      '#__tealiumGDPRecModal button.reject-all',
      '#consent_prompt_reject',
      '#__tealiumGDPRecModal [id*="reject" i]',
    ]);
    if (c.ok) return c;
    return clickByText(page, /reject all|decline all|deny all|refuse all|reject cookies|do not consent/i);
  },
  async setPerformance(page, perfOn, ov) {
    const hints = asList((ov || {}).performanceCategories);
    const res = await page
      .evaluate(
        ({ on, hints }) => {
          try {
            const g = window.utag && window.utag.gdpr;
            if (!g || typeof g.setConsentCategories !== 'function') return null;
            let all = [];
            if (typeof g.getCategories === 'function') {
              const c = g.getCategories();
              if (Array.isArray(c)) all = c.slice();
              else if (c && typeof c === 'object') all = Object.keys(c);
            }
            if (!all.length && g.dom && g.dom.categories) all = Object.keys(g.dom.categories);
            if (!all.length) return null;
            const perfRe = new RegExp(hints.join('|'), 'i');
            const perf = all.filter((c) => perfRe.test(String(c)));
            const rest = all.filter((c) => !perfRe.test(String(c)));
            const target = on ? perf : rest;
            g.setConsentCategories(target);
            return { all: all, perf: perf, applied: target };
          } catch (e) {
            return null;
          }
        },
        { on: perfOn, hints: hints.length ? hints : PERF_CATEGORY_HINTS }
      )
      .catch(() => null);

    if (res) {
      return {
        ok: true,
        method: 'utag.gdpr.setConsentCategories([' + res.applied.join(',') + '])',
        categories: res,
      };
    }
    return genericPreferenceCentre(page, perfOn, ov);
  },
};

/* ------------------------------------------------------------------ *
 * Cookiebot
 * ------------------------------------------------------------------ */
const cookiebot = {
  name: 'Cookiebot',
  async acceptAll(page) {
    const api = await page
      .evaluate(() => {
        if (window.CookieConsent && typeof window.CookieConsent.submitCustomConsent === 'function') {
          window.CookieConsent.submitCustomConsent(true, true, true);
          return true;
        }
        if (window.Cookiebot && typeof window.Cookiebot.submitCustomConsent === 'function') {
          window.Cookiebot.submitCustomConsent(true, true, true);
          return true;
        }
        return false;
      })
      .catch(() => false);
    if (api) return { ok: true, method: 'Cookiebot.submitCustomConsent(1,1,1)' };
    return clickFirst(page, [
      '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
      '#CybotCookiebotDialogBodyButtonAccept',
    ]);
  },
  async rejectAll(page) {
    const api = await page
      .evaluate(() => {
        const cb = window.CookieConsent || window.Cookiebot;
        if (cb && typeof cb.submitCustomConsent === 'function') {
          cb.submitCustomConsent(false, false, false);
          return true;
        }
        return false;
      })
      .catch(() => false);
    if (api) return { ok: true, method: 'Cookiebot.submitCustomConsent(0,0,0)' };
    return clickFirst(page, [
      '#CybotCookiebotDialogBodyButtonDecline',
      '#CybotCookiebotDialogBodyLevelButtonLevelOptinDeclineAll',
    ]);
  },
  async setPerformance(page, perfOn, ov) {
    // Cookiebot: (preferences, statistics, marketing); statistics == performance/analytics
    const api = await page
      .evaluate((on) => {
        const cb = window.CookieConsent || window.Cookiebot;
        if (cb && typeof cb.submitCustomConsent === 'function') {
          cb.submitCustomConsent(!on, !!on, !on);
          return true;
        }
        return false;
      }, perfOn)
      .catch(() => false);
    if (api) {
      return {
        ok: true,
        method:
          'Cookiebot.submitCustomConsent(prefs=' +
          (!perfOn ? 1 : 0) +
          ', statistics=' +
          (perfOn ? 1 : 0) +
          ', marketing=' +
          (!perfOn ? 1 : 0) +
          ')',
      };
    }
    return genericPreferenceCentre(page, perfOn, ov);
  },
};

/* ------------------------------------------------------------------ *
 * Didomi / Usercentrics / TrustArc
 * ------------------------------------------------------------------ */
const didomi = {
  name: 'Didomi',
  async acceptAll(page) {
    const ok = await page
      .evaluate(() => {
        if (window.Didomi && window.Didomi.setUserAgreeToAll) {
          window.Didomi.setUserAgreeToAll();
          return true;
        }
        return false;
      })
      .catch(() => false);
    return ok ? { ok: true, method: 'Didomi.setUserAgreeToAll()' } : { ok: false };
  },
  async rejectAll(page) {
    const ok = await page
      .evaluate(() => {
        if (window.Didomi && window.Didomi.setUserDisagreeToAll) {
          window.Didomi.setUserDisagreeToAll();
          return true;
        }
        return false;
      })
      .catch(() => false);
    return ok ? { ok: true, method: 'Didomi.setUserDisagreeToAll()' } : { ok: false };
  },
  async setPerformance(page, perfOn, ov) {
    const res = await page
      .evaluate((on) => {
        try {
          const D = window.Didomi;
          if (!D || !D.getPurposes || !D.setUserStatus) return null;
          const purposes = D.getPurposes() || [];
          const perfRe = /performance|analyt|statistic|measurement/i;
          const perfIds = purposes
            .filter((p) => perfRe.test((p.name || '') + ' ' + (p.description || '') + ' ' + (p.id || '')))
            .map((p) => p.id);
          const allIds = purposes.map((p) => p.id);
          const enabled = on ? perfIds : allIds.filter((i) => perfIds.indexOf(i) === -1);
          const disabled = allIds.filter((i) => enabled.indexOf(i) === -1);
          D.setUserStatus({ purposes: { enabled: enabled, disabled: disabled }, vendors: { enabled: [], disabled: [] } });
          return { enabled: enabled, disabled: disabled };
        } catch (e) {
          return null;
        }
      }, perfOn)
      .catch(() => null);
    if (res) return { ok: true, method: 'Didomi.setUserStatus(purposes)', detail: res };
    return genericPreferenceCentre(page, perfOn, ov);
  },
};

const usercentrics = {
  name: 'Usercentrics',
  async acceptAll(page) {
    const ok = await page
      .evaluate(() => {
        if (window.UC_UI && window.UC_UI.acceptAllConsents) {
          window.UC_UI.acceptAllConsents().then(() => window.UC_UI.closeCMP && window.UC_UI.closeCMP());
          return true;
        }
        return false;
      })
      .catch(() => false);
    return ok ? { ok: true, method: 'UC_UI.acceptAllConsents()' } : { ok: false };
  },
  async rejectAll(page) {
    const ok = await page
      .evaluate(() => {
        if (window.UC_UI && window.UC_UI.denyAllConsents) {
          window.UC_UI.denyAllConsents().then(() => window.UC_UI.closeCMP && window.UC_UI.closeCMP());
          return true;
        }
        return false;
      })
      .catch(() => false);
    return ok ? { ok: true, method: 'UC_UI.denyAllConsents()' } : { ok: false };
  },
  async setPerformance(page, perfOn, ov) {
    const res = await page
      .evaluate((on) => {
        try {
          if (!window.UC_UI || !window.UC_UI.updateServices) return null;
          const svcs = window.UC_UI.getServicesBaseInfo() || [];
          const perfRe = /performance|analyt|statistic|measurement|adobe analytics|tealium/i;
          const decisions = svcs.map((s) => {
            const isPerf = perfRe.test((s.name || '') + ' ' + (s.categorySlug || ''));
            return { serviceId: s.id, consent: on ? isPerf : !isPerf };
          });
          window.UC_UI.updateServices(decisions);
          return decisions.length;
        } catch (e) {
          return null;
        }
      }, perfOn)
      .catch(() => null);
    if (res) return { ok: true, method: 'UC_UI.updateServices() on ' + res + ' services' };
    return genericPreferenceCentre(page, perfOn, ov);
  },
};

/* ------------------------------------------------------------------ *
 * Generic adapter (text heuristics) — used when no known CMP is detected
 * ------------------------------------------------------------------ */
const generic = {
  name: 'Generic (text heuristics)',
  async acceptAll(page) {
    const c = await clickFirst(page, [
      '[id*="accept-all" i]',
      '[class*="accept-all" i]',
      '[data-testid*="accept-all" i]',
      'button[id*="accept" i]',
    ]);
    if (c.ok) return c;
    return clickByText(page, /accept all|allow all|accept cookies|agree to all|i agree|got it|allow cookies/i, {
      avoid: 'manage|setting|preference|more info|learn more',
    });
  },
  async rejectAll(page) {
    const c = await clickFirst(page, [
      '[id*="reject-all" i]',
      '[class*="reject-all" i]',
      '[data-testid*="reject-all" i]',
      'button[id*="reject" i]',
      'button[id*="decline" i]',
    ]);
    if (c.ok) return c;
    return clickByText(
      page,
      /reject all|decline all|deny all|refuse all|reject cookies|decline cookies|do not consent|only necessary|necessary only|essential only|continue without accepting/i,
      { avoid: 'manage|setting|preference|more info|learn more' }
    );
  },
  async setPerformance(page, perfOn, ov) {
    return genericPreferenceCentre(page, perfOn, ov);
  },
};

/**
 * Portable preference-centre walk: open settings, classify each toggle by its label,
 * set performance on/off accordingly, save.
 */
async function genericPreferenceCentre(page, perfOn, ov) {
  ov = ov || {};
  const openers = asList(ov.prefOpen).concat([
    '#onetrust-pc-btn-handler',
    '.ot-sdk-show-settings',
    '#CybotCookiebotDialogBodyLevelButtonCustomize',
    '[id*="cookie-settings" i]',
    '[id*="manage" i][id*="cookie" i]',
    '[class*="cookie-settings" i]',
  ]);
  let opened = await clickFirst(page, openers);
  if (!opened.ok) {
    opened = await clickByText(page, /cookie settings|manage cookies|manage preferences|customi[sz]e|manage choices|preferences|more options|let me choose/i);
  }
  if (opened.ok) await page.waitForTimeout(900);

  const applied = await page
    .evaluate(
      ({ on, perfSrc, necSrc, perfSel }) => {
        const perfRe = new RegExp(perfSrc, 'i');
        const necRe = new RegExp(necSrc, 'i');
        // An explicit override selector marks which controls are the performance ones.
        const forced = new Set();
        for (const sel of perfSel) {
          let nodes = [];
          try {
            nodes = Array.from(document.querySelectorAll(sel));
          } catch (e) {}
          for (const n of nodes) forced.add(n);
        }
        const controls = Array.from(
          document.querySelectorAll(
            'input[type="checkbox"],[role="switch"],[role="checkbox"],button[aria-pressed]'
          )
        );
        const results = [];
        for (const el of controls) {
          const r = el.getBoundingClientRect();
          const hiddenInput = el.tagName === 'INPUT' && (r.width < 2 || r.height < 2);
          // Build a label from nearby text.
          // Strong label: what the control is actually named.
          let strong = '';
          if (el.id) {
            const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
            if (lab) strong += ' ' + (lab.innerText || '');
          }
          strong += ' ' + (el.getAttribute('aria-label') || '');
          const labelledBy = el.getAttribute('aria-labelledby');
          if (labelledBy) {
            for (const ref of labelledBy.split(/\s+/)) {
              const n = document.getElementById(ref);
              if (n) strong += ' ' + (n.innerText || '');
            }
          }
          strong += ' ' + (el.id || '') + ' ' + (el.name || '') + ' ' + (el.className || '');

          // Weak label: only the first line of the nearest text block, i.e. the category
          // heading. Using the whole block pulls in body copy, and targeting categories
          // describe themselves with words like "analytics" and "measure".
          let weak = '';
          let p = el.parentElement;
          for (let i = 0; i < 4 && p; i++, p = p.parentElement) {
            const t = (p.innerText || '').trim();
            if (t) {
              weak = t.split('\n')[0].slice(0, 80);
              break;
            }
          }
          const label = (strong + ' ' + weak).replace(/\s+/g, ' ').trim();
          const isNecessary = necRe.test(strong) || necRe.test(weak) || el.disabled;
          const isPerf = forced.size ? forced.has(el) : perfRe.test(strong) || perfRe.test(weak);
          const want = isNecessary ? true : isPerf ? !!on : !on;

          const current =
            el.tagName === 'INPUT'
              ? !!el.checked
              : el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-pressed') === 'true';

          if (isNecessary && el.disabled) {
            results.push({ label: label.trim().slice(0, 60), kind: 'necessary', changed: false, want: want });
            continue;
          }
          if (current !== want) {
            try {
              if (hiddenInput && el.id) {
                const lab = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
                if (lab) lab.click();
                else el.click();
              } else {
                el.click();
              }
            } catch (e) {}
          }
          results.push({
            label: label.replace(/\s+/g, ' ').trim().slice(0, 60),
            kind: isNecessary ? 'necessary' : isPerf ? 'performance' : 'other',
            want: want,
            was: current,
            changed: current !== want,
          });
        }
        return results;
      },
      {
        on: perfOn,
        perfSrc: PERF_LABEL_RE.source,
        necSrc: NECESSARY_LABEL_RE.source,
        perfSel: asList(ov.performanceToggle),
      }
    )
    .catch(() => []);

  await page.waitForTimeout(400);
  let saved = await clickFirst(page, asList(ov.prefSave).concat([
    '.save-preference-btn-handler',
    '#onetrust-pc-btn-handler ~ button',
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowallSelection',
    '[id*="save" i][id*="pref" i]',
  ]));
  if (!saved.ok) {
    saved = await clickByText(page, /save (and )?(close|exit|preferences|choices|settings)?|confirm (my )?choices|allow selection|save my choices|submit preferences|apply/i);
  }

  const perfRows = applied.filter((a) => a.kind === 'performance');
  return {
    ok: applied.length > 0 && (saved.ok || opened.ok),
    method:
      'preference centre walk (' +
      (opened.method || 'already open') +
      '; ' +
      perfRows.length +
      ' performance toggle(s); save: ' +
      (saved.method || 'not found') +
      ')',
    toggles: applied,
  };
}

/* ------------------------------------------------------------------ *
 * Dispatcher
 * ------------------------------------------------------------------ */
const ADAPTERS = { onetrust, tealium, cookiebot, didomi, usercentrics, generic };

function pickAdapter(detected) {
  for (const key of ['onetrust', 'tealium', 'cookiebot', 'didomi', 'usercentrics']) {
    if (detected.includes(key)) return ADAPTERS[key];
  }
  return ADAPTERS.generic;
}

/**
 * Apply a consent action. `action` is one of:
 *   accept_all | reject_all | performance_opt_in | performance_opt_out
 */
async function applyConsent(page, action, detected, ov) {
  ov = ov || {};
  const attempts = [];

  // A selector from config/overrides.json wins over every heuristic for this site.
  const ovKey = action === 'accept_all' ? 'acceptAll' : action === 'reject_all' ? 'rejectAll' : null;
  if (ovKey && asList(ov[ovKey]).length) {
    const r = await clickFirst(page, asList(ov[ovKey]));
    attempts.push({ adapter: 'override (' + (ov._matchedKey || 'config') + ')', ok: !!r.ok, method: r.method });
    if (r.ok) return Object.assign({}, r, { adapter: 'override (' + (ov._matchedKey || 'config') + ')', attempts });
  }

  const before = await consentFingerprint(page);
  const failures = [];
  const primary = pickAdapter(detected || []);
  const order = [primary];
  if (primary !== ADAPTERS.generic) order.push(ADAPTERS.generic);

  const finish = async (res, adapterName) => {
    const after = await consentFingerprint(page);
    const changed = before !== after;

    // Whatever set the consent, if OneTrust is on the page it is the authority on
    // whether the choice actually landed. An unverified success is not a success.
    let verification = res.verification || null;
    if (!verification && res.ok && (detected || []).includes('onetrust')) {
      try {
        await OT.waitReady(page, 8000);
        let state = null;
        for (let attempt = 0; attempt < 2 && (!state || !state.groups.length); attempt++) {
          if (attempt) await page.waitForTimeout(1000);
          state = await OT.readGroups(page);
        }
        if (state && state.groups.length) {
          const exp = OT.expectedState(action, state.groups, asList(ov.performanceGroups));
          if (Object.keys(exp.desired).length) {
            verification = await OT.verifySettled(page, exp.desired, exp.critical, 8000);
          }
        }
      } catch (e) {
        verification = null; // a verification hiccup must not fail the scenario
      }
    }

    let ok = !!res.ok;
    let downgradeReason = null;
    if (ok && verification && !verification.ok) {
      ok = false;
      downgradeReason =
        'The consent action reported success but OneTrust did not record it: ' + verification.reason;
    } else if (ok && !changed && !verification) {
      downgradeReason =
        'No change was detected in the stored consent record. The click may not have registered — treat this scenario with caution.';
    }

    return Object.assign({}, res, {
      ok,
      adapter: adapterName,
      attempts,
      verification,
      consentRecordChanged: changed,
      downgradeReason,
    });
  };

  for (const ad of order) {
    let res;
    try {
      if (typeof ad.apply === 'function') {
        res = await ad.apply(page, action, ov);
        if (res && typeof res !== 'object') res = { ok: false, reason: 'adapter returned an unexpected value' };
      } else if (action === 'accept_all') res = await ad.acceptAll(page, ov);
      else if (action === 'reject_all') res = await ad.rejectAll(page, ov);
      else if (action === 'performance_opt_in') res = await ad.setPerformance(page, true, ov);
      else if (action === 'performance_opt_out') res = await ad.setPerformance(page, false, ov);
      else throw new Error('unknown consent action: ' + action);
    } catch (e) {
      res = { ok: false, error: String((e && e.message) || e) };
    }
    attempts.push({
      adapter: ad.name,
      ok: !!(res && res.ok),
      method: res && res.method,
      reason: res && res.reason,
      error: res && res.error,
      steps: (res && res.attempts) || null,
    });

    if (res && !res.ok) failures.push(res);

    // A OneTrust adapter that failed on its own API still deserves the banner-click
    // escalation below, so only stop here on a real success.
    if (res && res.ok) return finish(res, ad.name);

    // The dedicated adapter may have failed only at the API level: try its banner
    // buttons before moving on to the generic adapter.
    if (typeof ad.apply === 'function') {
      let fb;
      try {
        if (action === 'accept_all') fb = await ad.acceptAll(page, ov);
        else if (action === 'reject_all') fb = await ad.rejectAll(page, ov);
        else fb = await ad.setPerformance(page, action === 'performance_opt_in', ov);
      } catch (e) {
        fb = { ok: false, error: String((e && e.message) || e) };
      }
      attempts.push({ adapter: ad.name + ' (banner)', ok: !!(fb && fb.ok), method: fb && fb.method });
      if (fb && fb.ok) {
        await page.waitForTimeout(1200);
        return finish(Object.assign({}, res, fb, { verification: null }), ad.name + ' (banner)');
      }
    }
  }

  const after = await consentFingerprint(page);
  // Hold on to the richest diagnosis any adapter produced, so the report can explain
  // exactly which categories refused to move rather than just "it failed".
  const best = failures.find((f) => f && f.verification) || failures[0] || {};
  return {
    ok: false,
    adapter: primary.name,
    attempts,
    method: best.method || null,
    reason: best.reason || null,
    verification: best.verification || null,
    desired: best.desired || null,
    groups: best.groups || null,
    pc: best.pc || null,
    consentRecordChanged: before !== after,
  };
}

/**
 * A STABLE view of the consent decision, with timestamps deliberately left out.
 * OneTrust rewrites OptanonConsent's datestamp on every page load, so the full
 * fingerprint would report drift on every navigation. This one only changes when the
 * decision itself changes, which is what "consent unchanged during the journey" means.
 */
async function consentSignature(page) {
  return page
    .evaluate(() => {
      const cookie = (name) => {
        const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
        return m ? decodeURIComponent(m[1]) : '';
      };
      const groupsOf = (raw) => {
        const m = /(?:^|&)groups=([^&]*)/.exec(raw || '');
        return m ? decodeURIComponent(m[1]) : '';
      };
      const consentmgr = cookie('CONSENTMGR');
      const cmConsent = /consent:([a-z]+)/.exec(consentmgr || '');
      const safe = (fn) => {
        try {
          const v = fn();
          return v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
        } catch (e) {
          return '';
        }
      };
      return [
        'ot:' + String(window.OnetrustActiveGroups || ''),
        'otc:' + groupsOf(cookie('OptanonConsent')),
        'cm:' + (cmConsent ? cmConsent[1] : ''),
        'tq:' + safe(() => window.utag && window.utag.gdpr && window.utag.gdpr.getConsentState()),
        'dd:' + safe(() => window.Didomi && window.Didomi.getUserConsentStatusForAll()),
      ].join('|');
    })
    .catch(() => '');
}

/**
 * A cheap signature of everything that records a consent choice. If it is identical
 * before and after an action, nothing actually happened — which is worth saying out
 * loud rather than reporting a clean pass.
 */
async function consentFingerprint(page) {
  return page
    .evaluate(() => {
      const pick = (name) => {
        const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
        return m ? m[1] : '';
      };
      const safe = (fn) => {
        try {
          const v = fn();
          return v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
        } catch (e) {
          return '';
        }
      };
      return [
        String(window.OnetrustActiveGroups || ''),
        pick('OptanonConsent'),
        pick('OptanonAlertBoxClosed'),
        pick('CONSENTMGR'),
        pick('CookieConsent'),
        pick('euconsent-v2'),
        pick('notice_gdpr_prefs'),
        safe(() => window.utag && window.utag.gdpr && window.utag.gdpr.getConsentState()),
        safe(() => window.Didomi && window.Didomi.getUserConsentStatusForAll()),
      ].join('|');
    })
    .catch(() => '');
}

/**
 * Some platforms leave the banner or preference centre on screen after consent is set
 * through their API (OneTrust.UpdateConsent is the usual culprit). An open overlay would
 * block the internal-link click that comes next.
 *
 * This is deliberately narrow: only a known consent container counts, it must actually
 * cover a meaningful part of the viewport, and the close control is looked for INSIDE
 * that container. A broad search would happily click a "Close" button belonging to the
 * site itself and change the page under the audit.
 */
const MODAL_CONTAINERS = [
  '#onetrust-pc-sdk',
  '#onetrust-banner-sdk',
  '#CybotCookiebotDialog',
  '#didomi-popup',
  '#didomi-notice',
  '#usercentrics-root',
  '#truste-consent-track',
  '.osano-cm-dialog',
  '.cky-consent-container',
  '#__tealiumGDPRecModal',
  '#__tealiumGDPRcpPrefs',
];

async function dismissOverlayIfPresent(page) {
  const found = await page
    .evaluate((sels) => {
      for (const s of sels) {
        let el;
        try {
          el = document.querySelector(s);
        } catch (e) {
          continue;
        }
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        const viewport = window.innerWidth * window.innerHeight;
        const area = viewport ? (r.width * r.height) / viewport : 0;
        // A small floating "Cookie Settings" pill is not blocking anything.
        if (area < 0.06) continue;
        el.setAttribute('data-cpa-modal', '1');
        return { selector: s, coverage: Math.round(area * 100) };
      }
      return null;
    }, MODAL_CONTAINERS)
    .catch(() => null);

  if (!found) return { wasOpen: false, closed: true };

  // Only controls inside the consent container itself.
  const scoped = [
    '[data-cpa-modal="1"] .ot-close-icon',
    '[data-cpa-modal="1"] .onetrust-close-btn-handler',
    '[data-cpa-modal="1"] #close-pc-btn-handler',
    '[data-cpa-modal="1"] [aria-label="Close" i]',
    '[data-cpa-modal="1"] [class*="close" i]',
    '[data-cpa-modal="1"] button[title="Close" i]',
  ];
  const closed = await clickFirst(page, scoped);

  const gone = await page
    .evaluate(() => {
      const el = document.querySelector('[data-cpa-modal="1"]');
      if (!el) return true;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const hidden =
        cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0' || r.height < 5;
      el.removeAttribute('data-cpa-modal');
      return hidden;
    })
    .catch(() => false);

  return {
    wasOpen: true,
    closed: gone,
    method: closed.method || null,
    selector: found.selector,
    coverage: found.coverage,
  };
}

module.exports = {
  detectCmp,
  readConsentState,
  consentFingerprint,
  consentSignature,
  OT,
  waitForBanner,
  applyConsent,
  dismissOverlayIfPresent,
  pickAdapter,
  ADAPTERS,
  PERF_LABEL_RE,
};
