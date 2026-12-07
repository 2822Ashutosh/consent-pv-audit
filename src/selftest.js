'use strict';
/** Quick self-test of the beacon classifier. Run: node src/selftest.js */
const d = require('./detect.js');

const cases = [
  [
    'AA page view',
    'https://example.sc.omtrdc.net/b/ss/exrsid/1/JS-2.22.0/s123?AQB=1&pageName=Home&g=https%3A%2F%2Fexample.com%2F&AQE=1',
    null,
    'GET',
    true,
  ],
  [
    'AA link click (s.tl)',
    'https://example.sc.omtrdc.net/b/ss/exrsid/1/JS-2.22.0/s123?AQB=1&pe=lnk_o&pev2=Nav+Click&AQE=1',
    null,
    'GET',
    false,
  ],
  [
    'AA first-party CNAME POST page view',
    'https://metrics.example.com/b/ss/exrsid/10/JS-2.22.0/s99',
    'AQB=1&pageName=Search+Results&g=https%3A%2F%2Fexample.com%2Fsearch&AQE=1',
    'POST',
    true,
  ],
  [
    'Adobe Web SDK page view',
    'https://edge.adobedc.net/ee/v2/interact?configId=abc',
    JSON.stringify({
      events: [
        { xdm: { eventType: 'web.webpagedetails.pageViews', web: { webPageDetails: { name: 'Home' } } } },
      ],
    }),
    'POST',
    true,
  ],
  [
    'Adobe Web SDK link click',
    'https://edge.adobedc.net/ee/v2/interact?configId=abc',
    JSON.stringify({ events: [{ xdm: { eventType: 'web.webinteraction.linkClicks' } }] }),
    'POST',
    false,
  ],
  ['Tealium utag.js library', 'https://tags.tiqcdn.com/utag/myacct/main/prod/utag.js', null, 'GET', false],
  [
    'Tealium Collect view',
    'https://collect.tealiumiq.com/event?tealium_event=view&tealium_account=myacct',
    null,
    'GET',
    true,
  ],
  [
    'Tealium Collect link',
    'https://collect.tealiumiq.com/event?tealium_event=link&tealium_account=myacct',
    null,
    'GET',
    false,
  ],
  ['GA4 page_view', 'https://www.google-analytics.com/g/collect?v=2&tid=G-X&en=page_view', null, 'POST', true],
  ['GA4 scroll', 'https://www.google-analytics.com/g/collect?v=2&tid=G-X&en=scroll', null, 'POST', false],
  [
    'Adobe Edge first-party + region',
    'https://s.lenovo.com/ee/ind1/v1/interact?configId=abc&requestId=def',
    JSON.stringify({ events: [{ xdm: { eventType: 'web.webpagedetails.pageViews' } }] }),
    'POST',
    true,
  ],
  [
    'Adobe Edge first-party link click',
    'https://s.example.com/ee/va6/v1/interact?configId=abc',
    JSON.stringify({ events: [{ xdm: { eventType: 'web.webinteraction.linkClicks' } }] }),
    'POST',
    false,
  ],
  [
    'Adobe Edge identity call',
    'https://s.lenovo.com/ee/ind1/v1/identity/acquire?configId=abc',
    '{}',
    'POST',
    false,
  ],
  [
    'GA4 via first-party proxy path',
    'https://www.lenovo.com/gemets/ga/g/c?v=2&tid=G-LXNLK45HZF&en=page_view&cid=1',
    null,
    'POST',
    true,
  ],
  [
    'GA4 via first-party proxy, non-PV event',
    'https://www.lenovo.com/gemets/ga/g/c?v=2&tid=G-LXNLK45HZF&en=scroll',
    null,
    'POST',
    false,
  ],
  [
    'UA via first-party proxy',
    'https://metrics.example.com/x/collect?v=1&tid=UA-123-1&t=pageview',
    null,
    'GET',
    true,
  ],
  ['OneTrust stub', 'https://cdn.cookielaw.org/scripttemplates/otSDKStub.js', null, 'GET', false],
  ['Adobe demdex id sync', 'https://example.demdex.net/id?d_visid_ver=5.0', null, 'GET', false],
  ['Unrelated image', 'https://unrelated.example.com/image.png', null, 'GET', false],
];

let pass = 0;
let fail = 0;
for (const [name, url, post, method, expectPV] of cases) {
  const r = d.classify(url, post, method);
  const gotPV = d.isTrackingPageView(r);
  const ok = gotPV === expectPV;
  if (ok) pass++;
  else fail++;
  console.log(
    (ok ? 'PASS  ' : 'FAIL  ') +
      name.padEnd(34) +
      ' => ' +
      (r ? r.summary : '(no match)')
  );
}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
