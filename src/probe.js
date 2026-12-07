'use strict';
/**
 * In-page probe, injected before any site script runs (addInitScript).
 *
 * Network interception tells us what left the browser; this probe tells us what the
 * tag manager *tried* to do. Together they make the evidence much harder to argue with:
 *   - utag.view(...)  => Tealium page-view call
 *   - utag.link(...)  => Tealium link call (must NOT be counted as a page view)
 *   - s.t()           => Adobe page view
 *   - s.tl()          => Adobe link event
 */

function probeScript() {
  if (window.__CPA__) return;

  const store = {
    events: [],
    overlayOn: false,
  };
  Object.defineProperty(window, '__CPA__', {
    value: store,
    writable: false,
    enumerable: false,
    configurable: false,
  });

  function rec(kind, detail) {
    try {
      store.events.push({
        kind: kind,
        detail: detail == null ? null : JSON.parse(safeStringify(detail)),
        url: location.href,
        t: Date.now(),
      });
    } catch (e) {
      store.events.push({ kind: kind, detail: '(unserializable)', url: location.href, t: Date.now() });
    }
  }

  function safeStringify(obj) {
    const seen = new WeakSet();
    return JSON.stringify(
      obj,
      function (k, v) {
        if (typeof v === 'function') return '[function]';
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[circular]';
          seen.add(v);
        }
        return v;
      },
      0
    );
  }

  const WRAPPED = '__cpa_wrapped__';

  function wrapMethod(owner, name, kind) {
    try {
      if (!owner || typeof owner[name] !== 'function') return false;
      if (owner[name][WRAPPED]) return false;
      const orig = owner[name];
      const wrapper = function () {
        try {
          rec(kind, Array.prototype.slice.call(arguments, 0, 3));
        } catch (e) {}
        return orig.apply(this, arguments);
      };
      wrapper[WRAPPED] = true;
      try {
        Object.defineProperty(wrapper, 'name', { value: name });
      } catch (e) {}
      owner[name] = wrapper;
      return true;
    } catch (e) {
      return false;
    }
  }

  /* ---------------- Tealium ---------------- */
  function hookTealium() {
    const u = window.utag;
    if (!u || typeof u !== 'object') return;
    wrapMethod(u, 'view', 'utag.view');
    wrapMethod(u, 'link', 'utag.link');
    wrapMethod(u, 'track', 'utag.track');
    if (u.gdpr && typeof u.gdpr === 'object') {
      wrapMethod(u.gdpr, 'setConsentValue', 'utag.gdpr.setConsentValue');
      wrapMethod(u.gdpr, 'setConsentState', 'utag.gdpr.setConsentState');
    }
  }

  /* ---------------- Adobe AppMeasurement ---------------- */
  function hookAdobe() {
    // window.s is the conventional AppMeasurement instance, but the name varies.
    const candidates = [];
    if (window.s && typeof window.s === 'object') candidates.push(window.s);
    if (window.s_gi && window.s_c_il) {
      for (let i = 0; i < window.s_c_il.length; i++) {
        const inst = window.s_c_il[i];
        if (inst && typeof inst === 'object' && typeof inst.t === 'function') candidates.push(inst);
      }
    }
    for (const s of candidates) {
      if (typeof s.t === 'function') wrapMethod(s, 't', 's.t (Adobe page view)');
      if (typeof s.tl === 'function') wrapMethod(s, 'tl', 's.tl (Adobe link)');
    }
  }

  /* ---------------- Adobe Web SDK (alloy) ---------------- */
  function hookAlloy() {
    const names = ['alloy'];
    if (window.__alloyNS && Array.isArray(window.__alloyNS)) {
      for (const n of window.__alloyNS) if (names.indexOf(n) === -1) names.push(n);
    }
    for (const n of names) {
      if (typeof window[n] === 'function' && !window[n][WRAPPED]) {
        const orig = window[n];
        const wrapper = function (cmd, options) {
          try {
            if (cmd === 'sendEvent') {
              const xdm = options && options.xdm ? options.xdm : {};
              rec('alloy.sendEvent', { eventType: xdm.eventType || '(default pageView)', xdm: xdm });
            }
          } catch (e) {}
          return orig.apply(this, arguments);
        };
        wrapper[WRAPPED] = true;
        window[n] = wrapper;
      }
    }
  }

  /* ---------------- dataLayer / utag_data snapshots ---------------- */
  function hookDataLayers() {
    try {
      if (Array.isArray(window.dataLayer) && !window.dataLayer.push[WRAPPED]) {
        const origPush = window.dataLayer.push;
        const wrapper = function () {
          try {
            for (let i = 0; i < arguments.length; i++) {
              const a = arguments[i];
              if (a && (a.event || a[0])) rec('dataLayer.push', a);
            }
          } catch (e) {}
          return origPush.apply(this, arguments);
        };
        wrapper[WRAPPED] = true;
        window.dataLayer.push = wrapper;
      }
    } catch (e) {}
  }

  function tick() {
    hookTealium();
    hookAdobe();
    hookAlloy();
    hookDataLayers();
  }

  // Hook aggressively: tag managers load late and build their objects in pieces.
  tick();
  const iv = setInterval(tick, 80);
  setTimeout(function () {
    clearInterval(iv);
  }, 90000);
  document.addEventListener('DOMContentLoaded', tick, true);
  window.addEventListener('load', tick, true);

  /* ---------------- Consent platform events ---------------- */
  // OneTrust broadcasts this once a choice is saved; tags listen for it to fire. Seeing
  // it is proof the platform actually told the page that consent changed.
  try {
    window.addEventListener('OneTrustGroupsUpdated', function (e) {
      rec('OneTrustGroupsUpdated', {
        groups: e && e.detail ? e.detail : window.OnetrustActiveGroups || '',
      });
    });
    window.addEventListener('consent.onetrust', function () {
      rec('consent.onetrust', { groups: window.OnetrustActiveGroups || '' });
    });
    document.addEventListener('cm.loaded', function () {
      rec('cm.loaded (Tealium consent manager)', null);
    });
  } catch (e) {}

  /* ---------------- SPA navigation detection ---------------- */
  // A reject-all run must not fire a page view on internal navigation, including
  // History-API ("soft") navigation used by SPAs.
  try {
    const wrapHistory = function (name) {
      const orig = history[name];
      if (!orig || orig[WRAPPED]) return;
      const wrapper = function () {
        const from = location.href;
        const r = orig.apply(this, arguments);
        rec('history.' + name, { from: from, to: location.href });
        return r;
      };
      wrapper[WRAPPED] = true;
      history[name] = wrapper;
    };
    wrapHistory('pushState');
    wrapHistory('replaceState');
    window.addEventListener('popstate', function () {
      rec('popstate', { to: location.href });
    });
  } catch (e) {}

  /* ---------------- Screenshot evidence panel ---------------- */
  /**
   * Docks a developer-tools style panel to the bottom of the page before the shot is
   * taken, so a single image answers the whole question on its own: which consent was
   * set, whether the performance category was on, and exactly which beacons left the
   * browser. It is removed again immediately after the capture.
   */
  window.__cpaOverlay = function (info) {
    try {
      info = info || {};
      var esc = function (v) {
        return String(v == null ? '' : v)
          .split('&').join('&amp;')
          .split('<').join('&lt;')
          .split('>').join('&gt;')
          .split('"').join('&quot;');
      };

      var VERDICT = {
        PASS: '#16a34a', FAIL: '#dc2626', WARN: '#d97706',
        INFO: '#475569', SKIPPED: '#71717a', BLOCKED: '#0369a1', INCONCLUSIVE: '#d97706',
      };
      var TYPE_COLOR = {
        pv: ['#dbeafe', '#1e40af'],
        link: ['#dcfce7', '#166534'],
        lib: ['#ede9fe', '#5b21b6'],
        id: ['#fef3c7', '#92400e'],
        other: ['#f4f4f5', '#52525b'],
      };

      var el = document.getElementById('__cpa_overlay__');
      if (!el) {
        el = document.createElement('div');
        el.id = '__cpa_overlay__';
        document.documentElement.appendChild(el);
      }
      el.setAttribute(
        'style',
        'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;pointer-events:none;' +
          'background:#ffffff;border-top:3px solid #4f46e5;box-shadow:0 -8px 30px rgba(0,0,0,.3);' +
          'font-family:ui-sans-serif,Segoe UI,Roboto,Helvetica,Arial,sans-serif;' +
          'color:#18181b;text-align:left;margin:0;padding:0;'
      );

      /* --- title bar + URL --- */
      var vcolor = VERDICT[info.verdict] || '#475569';
      var head =
        '<div style="display:flex;align-items:center;gap:10px;background:#18181b;color:#fafafa;' +
        'padding:7px 14px;font-size:12px;line-height:1.4">' +
        '<span style="background:' + vcolor + ';color:#fff;font-weight:700;font-size:11px;' +
        'letter-spacing:.06em;padding:3px 10px;border-radius:5px">' + esc(info.verdict || 'INFO') + '</span>' +
        '<span style="font-weight:650;font-size:13px">' + esc(info.scenario || '') + '</span>' +
        '<span style="opacity:.45">&rsaquo;</span>' +
        '<span style="opacity:.92">' + esc(info.step || '') + '</span>' +
        '<span style="margin-left:auto;opacity:.6;font-size:11px">' + esc(info.time || '') + '</span>' +
        '</div>' +
        '<div style="background:#27272a;color:#d4d4d8;padding:5px 14px;font-size:11px;' +
        'font-family:ui-monospace,Consolas,monospace;white-space:nowrap;overflow:hidden;' +
        'text-overflow:ellipsis">' + esc(info.url || '') + '</div>';

      /* --- the two tiles that carry the finding --- */
      var tile = function (label, value, good, sub) {
        var bg = good === null ? '#f1f5f9' : good ? '#dcfce7' : '#fee2e2';
        var fg = good === null ? '#475569' : good ? '#15803d' : '#b91c1c';
        return (
          '<div style="flex:1 1 0;background:' + bg + ';padding:9px 14px;border-radius:8px">' +
          '<div style="font-size:10px;letter-spacing:.09em;text-transform:uppercase;color:' + fg +
          ';opacity:.85;font-weight:700">' + esc(label) + '</div>' +
          '<div style="font-size:21px;font-weight:700;color:' + fg + ';line-height:1.25">' + esc(value) + '</div>' +
          (sub ? '<div style="font-size:10.5px;color:' + fg + ';opacity:.85">' + esc(sub) + '</div>' : '') +
          '</div>'
        );
      };

      var pvCount = info.pvCount == null ? 0 : info.pvCount;
      var observe = info.expectPV === null || info.expectPV === undefined;
      var pvGood = observe ? null : info.expectPV ? pvCount > 0 : pvCount === 0;
      var perf = info.performance;
      var perfKnown = perf === 'ON' || perf === 'OFF';
      var tiles =
        '<div style="display:flex;gap:9px;padding:10px 14px 8px">' +
        tile(
          'Performance / analytics consent',
          perfKnown ? perf : 'not set',
          perfKnown ? perf === 'ON' : null,
          info.consentNote || ''
        ) +
        tile(
          'Analytics page view',
          pvCount > 0 ? 'FIRED ×' + pvCount : 'NOT FIRED',
          info.pvGoodOverride === undefined ? pvGood : info.pvGoodOverride,
          info.pvNote ||
            (observe ? 'observation only' : info.expectPV ? 'expected: must fire' : 'expected: must NOT fire')
        ) +
        '</div>';

      /* --- consent category chips --- */
      var chips = '';
      if (info.consent && info.consent.length) {
        chips =
          '<div style="padding:0 14px 9px;display:flex;flex-wrap:wrap;gap:5px;align-items:center">' +
          '<span style="font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:#71717a;' +
          'font-weight:700;margin-right:3px">Categories</span>' +
          info.consent
            .slice(0, 9)
            .map(function (c) {
              var on = !!c.on;
              var strong = !!c.perf;
              return (
                '<span style="font-size:10.5px;padding:2px 9px;border-radius:20px;font-weight:' +
                (strong ? '700' : '500') + ';background:' + (on ? '#dcfce7' : '#f4f4f5') +
                ';color:' + (on ? '#15803d' : '#71717a') + ';border:1px solid ' +
                (strong ? (on ? '#15803d' : '#a1a1aa') : 'transparent') + '">' +
                esc(c.label) + ' ' + (on ? 'ON' : 'OFF') + '</span>'
              );
            })
            .join('') +
          '</div>';
      }

      /* --- beacon table --- */
      var list = info.beacons || [];
      var rows = list.length
        ? list
            .map(function (b, i) {
              var tc = TYPE_COLOR[b.kind] || TYPE_COLOR.other;
              return (
                '<tr style="background:' + (i % 2 ? '#fafafa' : '#ffffff') + '">' +
                '<td style="padding:5px 8px 5px 14px;width:120px;border-bottom:1px solid #e4e4e7">' +
                '<span style="display:inline-block;background:' + tc[0] + ';color:' + tc[1] +
                ';font-size:10px;font-weight:700;padding:2px 8px;border-radius:4px">' + esc(b.type) + '</span></td>' +
                '<td style="padding:5px 8px;font-size:11.5px;font-weight:600;border-bottom:1px solid #e4e4e7;' +
                'white-space:nowrap">' + esc(b.vendor) + '</td>' +
                '<td style="padding:5px 8px;font-size:11px;color:#52525b;border-bottom:1px solid #e4e4e7;' +
                'font-family:ui-monospace,Consolas,monospace;max-width:640px;overflow:hidden;' +
                'text-overflow:ellipsis;white-space:nowrap">' + esc(b.account) + '</td>' +
                '<td style="padding:5px 14px 5px 8px;font-size:10.5px;color:#a1a1aa;text-align:right;' +
                'border-bottom:1px solid #e4e4e7;white-space:nowrap">' + esc(b.time) + '</td></tr>'
              );
            })
            .join('')
        : '<tr><td colspan="4" style="padding:12px 14px;font-size:11.5px;color:#a1a1aa">' +
          'No analytics or tag-manager request was made during this step.</td></tr>';

      var th =
        'text-align:left;padding:4px 8px;font-size:9.5px;letter-spacing:.08em;' +
        'text-transform:uppercase;color:#71717a;font-weight:700';
      var table =
        '<div style="border-top:1px solid #e4e4e7">' +
        '<table style="width:100%;border-collapse:collapse"><tr style="background:#f4f4f5">' +
        '<th style="' + th + ';padding-left:14px">Type</th>' +
        '<th style="' + th + '">Vendor</th>' +
        '<th style="' + th + '">Account / detail</th>' +
        '<th style="' + th + ';text-align:right;padding-right:14px">Time</th></tr>' +
        rows + '</table>' +
        (info.more
          ? '<div style="padding:5px 14px 8px;font-size:10.5px;color:#a1a1aa">+ ' +
            esc(info.more) + ' more request(s) &mdash; see the report</div>'
          : '') +
        '</div>';

      var foot =
        '<div style="background:#f4f4f5;border-top:1px solid #e4e4e7;padding:4px 14px;font-size:9.5px;' +
        'color:#a1a1aa;display:flex;gap:10px">' +
        '<span style="font-weight:700;color:#4f46e5">consent-pv-audit</span>' +
        '<span>' + esc(info.site || '') + '</span>' +
        '<span style="margin-left:auto">Adobe rule: /b/ss/ without a pe parameter = page view</span></div>';

      el.innerHTML = head + tiles + chips + table + foot;

      // A consent banner pinned to the bottom of the window would sit underneath this
      // panel, hiding the very thing the screenshot is meant to show. Lift it clear for
      // the capture and remember where it was so it can be put back.
      store.shifted = [];
      try {
        var panelH = el.getBoundingClientRect().height || 0;
        var candidates = document.querySelectorAll(
          '#onetrust-banner-sdk,#onetrust-consent-sdk,#CybotCookiebotDialog,#didomi-notice,' +
            '#usercentrics-root,#truste-consent-track,.osano-cm-dialog,.cky-consent-container,' +
            '#__tealiumGDPRecModal,[id*="cookie-banner" i],[class*="cookie-banner" i]'
        );
        for (var i = 0; i < candidates.length; i++) {
          var c = candidates[i];
          var cs = getComputedStyle(c);
          if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
          var r = c.getBoundingClientRect();
          if (r.height < 20 || r.width < 80) continue;
          // Only things actually sitting at the bottom of the window.
          if (r.bottom < window.innerHeight - 8) continue;
          store.shifted.push({ el: c, bottom: c.style.bottom, transition: c.style.transition });
          c.style.transition = 'none';
          c.style.bottom = panelH + 'px';
        }
      } catch (e) {}

      store.overlayOn = true;
      return true;
    } catch (e) {
      return false;
    }
  };

  window.__cpaOverlayOff = function () {
    try {
      const el = document.getElementById('__cpa_overlay__');
      if (el) el.parentNode.removeChild(el);
      // Put any banner we lifted back exactly where the site had it, so the next
      // interaction happens against the real layout.
      if (store.shifted) {
        for (var i = 0; i < store.shifted.length; i++) {
          var s = store.shifted[i];
          try {
            s.el.style.bottom = s.bottom;
            s.el.style.transition = s.transition;
          } catch (e) {}
        }
        store.shifted = [];
      }
      store.overlayOn = false;
      return true;
    } catch (e) {
      return false;
    }
  };
}

module.exports = { probeScript };
