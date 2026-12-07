'use strict';
/**
 * Beacon classifier for Tealium + Adobe Analytics (plus GA4 as a secondary signal).
 *
 * The single most important rule for Adobe Analytics:
 *   /b/ss/{rsid}/...  WITHOUT a `pe` param  => PAGE VIEW   (s.t())
 *   /b/ss/{rsid}/...  WITH    a `pe` param  => LINK/EVENT  (s.tl())
 * So an internal link click that produces `pe=lnk_o` is NOT a page view.
 */

const TYPE = {
  PAGE_VIEW: 'page_view',
  LINK: 'link',
  LIBRARY: 'library',
  IDSYNC: 'id_sync',
  PERSONALIZATION: 'personalization',
  OTHER: 'other',
};

/** Parse an Adobe-style `a=1&b=2` payload (query string or POST body) into a flat object. */
function parseKV(str) {
  const out = {};
  if (!str) return out;
  const s = String(str).replace(/^\?/, '');
  for (const part of s.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = i === -1 ? part : part.slice(0, i);
    const v = i === -1 ? '' : part.slice(i + 1);
    if (!k) continue;
    try {
      out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function safeJson(str) {
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function pathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

function queryOf(url) {
  try {
    return new URL(url).search;
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ *
 * Adobe Analytics (AppMeasurement / legacy "/b/ss/")
 * ------------------------------------------------------------------ */
function matchAdobeAnalytics(url, postData) {
  const path = pathOf(url);
  if (!/\/b\/ss\//.test(path)) return null;

  // Params can live in the query string, in the POST body, or both.
  const params = Object.assign({}, parseKV(queryOf(url)), parseKV(postData));

  // rsid = path segment right after /b/ss/
  const m = path.match(/\/b\/ss\/([^/]*)/);
  const rsid = m && m[1] ? decodeURIComponent(m[1]) : '';

  const pe = params.pe || '';
  const isPV = !pe; // the core rule
  const linkKind = {
    lnk_o: 'custom link',
    lnk_d: 'download link',
    lnk_e: 'exit link',
    m_o: 'media custom',
    m_i: 'media',
  }[pe];

  return {
    vendor: 'adobe_analytics',
    vendorLabel: 'Adobe Analytics',
    type: isPV ? TYPE.PAGE_VIEW : TYPE.LINK,
    rsid,
    pageName: params.pageName || params.gn || '',
    pageUrl: params.g || '',
    referrer: params.r || '',
    events: params.events || '',
    pe,
    linkName: params.pev2 || '',
    linkKind: linkKind || (pe ? pe : ''),
    mid: params.mid || params.vid || params.aid || '',
    params,
  };
}

/* ------------------------------------------------------------------ *
 * Adobe Experience Platform Web SDK (alloy / Edge Network)
 * ------------------------------------------------------------------ */
const EDGE_PV_TYPES = new Set(['web.webpagedetails.pageViews']);
const EDGE_LINK_TYPES = new Set(['web.webinteraction.linkClicks']);

// Edge endpoints are commonly served from a first-party domain with extra path
// segments for the datastream region, e.g. https://s.example.com/ee/ind1/v1/interact.
const EDGE_EVENT_PATH_RE = /\/ee\/(?:[^/]+\/)*(interact|collect)$/;
const EDGE_IDENTITY_PATH_RE = /\/ee\/(?:[^/]+\/)*identity\/[a-z]+$/i;

function matchAdobeEdge(url, postData) {
  const host = hostOf(url);
  const path = pathOf(url);
  const isEdgeHost = /(^|\.)adobedc\.net$/.test(host) || /(^|\.)omtrdc\.net$/.test(host);
  const isEventPath = EDGE_EVENT_PATH_RE.test(path);
  const isIdentityPath = EDGE_IDENTITY_PATH_RE.test(path);

  if (!isEventPath && !isIdentityPath && !(isEdgeHost && /\/ee\//.test(path))) return null;

  if (isIdentityPath) {
    return {
      vendor: 'adobe_edge',
      vendorLabel: 'Adobe Web SDK (Edge)',
      type: TYPE.IDSYNC,
      eventTypes: [],
      params: {},
    };
  }

  if (!isEventPath) {
    return {
      vendor: 'adobe_edge',
      vendorLabel: 'Adobe Web SDK (Edge)',
      type: TYPE.OTHER,
      eventTypes: [],
      params: {},
    };
  }

  const body = safeJson(postData);
  const events = (body && Array.isArray(body.events) ? body.events : []) || [];
  const eventTypes = events
    .map((e) => (e && e.xdm && e.xdm.eventType) || '')
    .filter(Boolean);

  const pvCount = eventTypes.filter((t) => EDGE_PV_TYPES.has(t)).length;
  const linkCount = eventTypes.filter((t) => EDGE_LINK_TYPES.has(t)).length;

  let type = TYPE.OTHER;
  if (pvCount > 0) type = TYPE.PAGE_VIEW;
  else if (linkCount > 0) type = TYPE.LINK;

  let pageName = '';
  let pageUrl = '';
  for (const e of events) {
    const web = (e && e.xdm && e.xdm.web) || {};
    if (web.webPageDetails) {
      pageName = pageName || web.webPageDetails.name || '';
      pageUrl = pageUrl || web.webPageDetails.URL || '';
    }
  }

  return {
    vendor: 'adobe_edge',
    vendorLabel: 'Adobe Web SDK (Edge)',
    type,
    eventTypes,
    pvCount,
    pageName,
    pageUrl,
    params: {},
  };
}

/* ------------------------------------------------------------------ *
 * Tealium
 * ------------------------------------------------------------------ */
function matchTealium(url, postData) {
  const host = hostOf(url);
  const path = pathOf(url);

  // utag library files
  if (/(^|\.)tiqcdn\.com$/.test(host) && /\/utag\//.test(path)) {
    const m = path.match(/\/utag\/([^/]+)\/([^/]+)\/([^/]+)\/([^?]+)$/);
    return {
      vendor: 'tealium_lib',
      vendorLabel: 'Tealium library',
      type: TYPE.LIBRARY,
      account: m ? m[1] : '',
      profile: m ? m[2] : '',
      env: m ? m[3] : '',
      file: m ? m[4] : path,
      params: {},
    };
  }

  // Tealium Collect / EventStream / visitor service
  if (/(^|\.)tealiumiq\.com$/.test(host) || /(^|\.)tealium\.com$/.test(host)) {
    const params = Object.assign({}, parseKV(queryOf(url)));
    const body = safeJson(postData);
    if (body && typeof body === 'object' && !Array.isArray(body)) Object.assign(params, body);
    else Object.assign(params, parseKV(postData));
    const ev = String(params.tealium_event || params.event || '').toLowerCase();
    let type = TYPE.OTHER;
    if (ev === 'view' || ev === 'page_view' || ev === 'pageview') type = TYPE.PAGE_VIEW;
    else if (ev === 'link' || ev === 'click') type = TYPE.LINK;
    return {
      vendor: 'tealium_collect',
      vendorLabel: 'Tealium Collect',
      type,
      tealiumEvent: ev,
      account: params.tealium_account || '',
      profile: params.tealium_profile || '',
      params,
    };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Adobe Audience Manager / Target / Launch (context, not page views)
 * ------------------------------------------------------------------ */
function matchAdobeOther(url) {
  const host = hostOf(url);
  const path = pathOf(url);
  if (/(^|\.)demdex\.net$/.test(host)) {
    return {
      vendor: 'adobe_aam',
      vendorLabel: 'Adobe Audience Manager',
      type: TYPE.IDSYNC,
      params: {},
    };
  }
  if (/\.tt\.omtrdc\.net$/.test(host) || /\/rest\/v1\/delivery/.test(path)) {
    return {
      vendor: 'adobe_target',
      vendorLabel: 'Adobe Target',
      type: TYPE.PERSONALIZATION,
      params: {},
    };
  }
  if (/(^|\.)adobedtm\.com$/.test(host) || /launch-[0-9a-f]+(\.min)?\.js/.test(path)) {
    return {
      vendor: 'adobe_launch',
      vendorLabel: 'Adobe Launch library',
      type: TYPE.LIBRARY,
      params: {},
    };
  }
  if (/AppMeasurement(_Module)?[^/]*\.js$/i.test(path)) {
    return {
      vendor: 'adobe_appmeasurement',
      vendorLabel: 'AppMeasurement library',
      type: TYPE.LIBRARY,
      params: {},
    };
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Google (secondary — many sites run GA alongside Adobe)
 * ------------------------------------------------------------------ */
function matchGoogle(url, postData) {
  const host = hostOf(url);
  const path = pathOf(url);
  const isGaHost =
    /(^|\.)google-analytics\.com$/.test(host) || /(^|\.)analytics\.google\.com$/.test(host);

  // Server-side / first-party GA4 proxies rewrite the path (e.g. /gemets/ga/g/c), so
  // fall back to the GA4 parameter signature rather than trusting the path alone.
  const q = parseKV(queryOf(url));
  const hasGa4Signature = /^G-/i.test(q.tid || '') && (q.v === '2' || !!q.en || !!q.gtm);

  if (/\/g\/collect/.test(path) || hasGa4Signature) {
    const params = Object.assign({}, q, parseKV(postData));
    const en = params.en || '';
    // A single /g/collect POST body can batch several events (newline separated).
    const bodyEvents = String(postData || '')
      .split('\n')
      .map((l) => parseKV(l).en)
      .filter(Boolean);
    const allEvents = Array.from(new Set([en, ...bodyEvents].filter(Boolean)));
    const isPV = allEvents.includes('page_view');
    return {
      vendor: 'ga4',
      vendorLabel: 'GA4',
      type: isPV ? TYPE.PAGE_VIEW : TYPE.OTHER,
      measurementId: params.tid || '',
      eventNames: allEvents,
      consentMode: decodeGcs(params.gcs),
      params,
    };
  }

  const hasUaSignature = /^UA-/i.test(q.tid || '') && !!q.t;
  if ((isGaHost && /\/collect/.test(path)) || hasUaSignature) {
    const params = Object.assign({}, q, parseKV(postData));
    return {
      vendor: 'ua',
      vendorLabel: 'Universal Analytics',
      type: params.t === 'pageview' ? TYPE.PAGE_VIEW : TYPE.OTHER,
      hitType: params.t || '',
      params,
    };
  }

  if (/(^|\.)googletagmanager\.com$/.test(host)) {
    return {
      vendor: 'gtm',
      vendorLabel: 'Google Tag Manager',
      type: TYPE.LIBRARY,
      params: {},
    };
  }
  return null;
}

/**
 * Google Consent Mode travels on the beacon as `gcs=G1xy`, where x is ad_storage and
 * y is analytics_storage (1 granted, 0 denied). It shows what consent signal the tag
 * believed it had, which is useful when a hit fires but is expected to be throttled.
 */
function decodeGcs(gcs) {
  const m = /^G1([01])([01])$/.exec(String(gcs || '').trim());
  if (!m) return '';
  return (
    'ad_storage=' + (m[1] === '1' ? 'granted' : 'denied') +
    ', analytics_storage=' + (m[2] === '1' ? 'granted' : 'denied')
  );
}

/* ------------------------------------------------------------------ *
 * Consent platform libraries (so the report can name the CMP)
 * ------------------------------------------------------------------ */
const CMP_LIB_TABLE = [
  [/(^|\.)cookielaw\.org$|(^|\.)onetrust\.com$|otSDKStub|otBannerSdk/, 'OneTrust'],
  [/(^|\.)cookiebot\.com$|(^|\.)cookiebot\.eu$/, 'Cookiebot'],
  [/(^|\.)trustarc\.com$|(^|\.)truste\.com$/, 'TrustArc'],
  [/(^|\.)didomi\.io$/, 'Didomi'],
  [/(^|\.)usercentrics\.eu$|(^|\.)usercentrics\.com$/, 'Usercentrics'],
  [/(^|\.)quantcast\.mgr\.consensu\.org$|quantcast/, 'Quantcast'],
  [/(^|\.)osano\.com$/, 'Osano'],
  [/(^|\.)cookieyes\.com$/, 'CookieYes'],
  [/(^|\.)sp-prod\.net$/, 'Sourcepoint'],
  [/(^|\.)evidon\.com$/, 'Evidon'],
];

function matchCmpLib(url) {
  const probe = hostOf(url) + pathOf(url);
  for (const [re, name] of CMP_LIB_TABLE) {
    if (re.test(probe)) {
      return {
        vendor: 'cmp_lib',
        vendorLabel: name + ' (CMP)',
        type: TYPE.LIBRARY,
        cmp: name,
        params: {},
      };
    }
  }
  return null;
}

/**
 * Classify one network request. Returns null for requests we do not care about.
 */
function classify(url, postData, method) {
  const matchers = [
    matchAdobeAnalytics,
    matchAdobeEdge,
    matchTealium,
    matchGoogle,
    matchAdobeOther,
    matchCmpLib,
  ];
  for (const fn of matchers) {
    const res = fn(url, postData, method);
    if (res) {
      res.url = url;
      res.method = method || 'GET';

      // If a tracker POSTed its payload and the body could not be read, we cannot tell
      // a page view from a link event. Saying "no page view" there would be a false
      // pass, so such hits are marked undecoded and surfaced as a warning instead.
      // A GET carries its payload in the URL, so a GET with no event name is simply
      // not a page view — flagging those would bury the real warnings in noise.
      if (
        PV_VENDORS.has(res.vendor) &&
        (method || 'GET').toUpperCase() === 'POST' &&
        !postData &&
        !carriesPayloadInUrl(res)
      ) {
        res.undecoded = true;
        res.undecodedReason = 'POST body was not readable, so the event type is unknown';
        res.type = TYPE.OTHER;
      }

      res.isPageView = res.type === TYPE.PAGE_VIEW;
      res.summary = summarize(res);
      return res;
    }
  }
  return null;
}

/** True when the classification was decided from data present in the URL itself. */
function carriesPayloadInUrl(res) {
  if (res.vendor === 'adobe_analytics') {
    const p = res.params || {};
    return !!(p.AQB || p.pe || p.pageName || p.g || p.ndh || p.t || p.mid || p.c1 || p.v1);
  }
  if (res.vendor === 'adobe_edge') {
    return (res.eventTypes || []).length > 0;
  }
  if (res.vendor === 'tealium_collect') {
    return !!res.tealiumEvent;
  }
  if (res.vendor === 'ga4') {
    return (res.eventNames || []).length > 0;
  }
  if (res.vendor === 'ua') {
    return !!res.hitType;
  }
  return true;
}

function summarize(b) {
  const bits = [b.vendorLabel];
  if (b.undecoded) bits.push('UNDECODED hit (' + b.undecodedReason + ')');
  else if (b.type === TYPE.PAGE_VIEW) bits.push('PAGE VIEW');
  else if (b.type === TYPE.LINK) bits.push('link/event (not a PV)');
  else if (b.type === TYPE.LIBRARY) bits.push('library load');
  else if (b.type === TYPE.IDSYNC) bits.push('id sync');
  else if (b.type === TYPE.PERSONALIZATION) bits.push('personalization');
  else bits.push(b.type);

  if (b.rsid) bits.push('rsid=' + b.rsid);
  if (b.measurementId) bits.push('tid=' + b.measurementId);
  if (b.pageName) bits.push('pageName=' + b.pageName);
  if (b.pe) bits.push('pe=' + b.pe + (b.linkName ? ' (' + b.linkName + ')' : ''));
  if (b.tealiumEvent) bits.push('tealium_event=' + b.tealiumEvent);
  if (b.eventTypes && b.eventTypes.length) bits.push('xdm=' + b.eventTypes.join(','));
  if (b.eventNames && b.eventNames.length) bits.push('en=' + b.eventNames.join(','));
  if (b.consentMode) bits.push('consent mode: ' + b.consentMode);
  if (b.file) bits.push(b.file);
  return bits.join(' | ');
}

/** Which vendors count as "analytics page view" trackers for pass/fail purposes. */
const PV_VENDORS = new Set(['adobe_analytics', 'adobe_edge', 'tealium_collect', 'ga4', 'ua']);

/** Any analytics beacon at all (used to detect "tag fired but not a PV"). */
const TRACKER_VENDORS = new Set([
  'adobe_analytics',
  'adobe_edge',
  'tealium_collect',
  'ga4',
  'ua',
  'adobe_aam',
  'adobe_target',
]);

function isTrackingPageView(b) {
  return !!b && b.isPageView && PV_VENDORS.has(b.vendor);
}

function isTrackerHit(b) {
  return !!b && TRACKER_VENDORS.has(b.vendor);
}

/** An analytics hit whose event type could not be read — neither a confirmed page view nor a confirmed non-page-view. */
function isUndecoded(b) {
  return !!b && !!b.undecoded && PV_VENDORS.has(b.vendor);
}

module.exports = {
  classify,
  parseKV,
  TYPE,
  isTrackingPageView,
  isTrackerHit,
  isUndecoded,
  PV_VENDORS,
  TRACKER_VENDORS,
};
