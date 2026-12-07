'use strict';
/**
 * A local test site that behaves like the worst real-world case: it fires its analytics
 * page view the moment the page loads, before the visitor has answered the consent
 * banner, and keeps firing on internal navigation regardless of the choice.
 *
 * It exists so the prior-consent rule can be proven without depending on a third-party
 * site, and runs entirely on localhost — no request leaves the machine.
 *
 *   node tools/fixture-site.js [--port 7799] [--behaviour leaky|clean]
 *
 * Then:  node src/cli.js --url http://localhost:7799 --out output/fixture
 */

const http = require('http');

const argPort = (() => {
  const i = process.argv.indexOf('--port');
  return i !== -1 ? parseInt(process.argv[i + 1], 10) : NaN;
})();
const PORT = Number.isFinite(argPort) ? argPort : 7799;

const behaviour = (() => {
  const i = process.argv.indexOf('--behaviour');
  return i !== -1 ? process.argv[i + 1] : 'leaky';
})();

// A 1x1 transparent GIF, so the fake collect endpoint behaves like a real beacon.
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function page(title, body) {
  // The collect URL carries a GA4 parameter signature, which is what the classifier
  // keys on — the host is irrelevant, so nothing is sent to Google.
  const leaky = behaviour !== 'clean';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body{margin:0;font:15px/1.6 system-ui,Segoe UI,Arial,sans-serif;color:#18181b}
  header{background:#1e293b;color:#fff;padding:16px 28px;display:flex;gap:22px;align-items:center}
  header a{color:#fff;text-decoration:none;font-weight:600}
  main{padding:34px 28px;max-width:760px}
  h1{margin:0 0 10px}
  form{margin:22px 0}
  input{padding:9px 12px;border:1px solid #cbd5e1;border-radius:8px;width:260px;font-size:14px}
  button.s{padding:9px 16px;border:0;border-radius:8px;background:#1e293b;color:#fff;font-size:14px}
  #onetrust-banner-sdk{position:fixed;left:0;right:0;bottom:0;background:#f8fafc;border-top:2px solid #cbd5e1;
    padding:18px 28px;display:flex;gap:14px;align-items:center;min-height:96px;box-shadow:0 -4px 20px rgba(0,0,0,.12)}
  #onetrust-banner-sdk p{margin:0;flex:1;font-size:13.5px;color:#334155}
  #onetrust-banner-sdk button{padding:10px 20px;border:0;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer}
  #onetrust-accept-btn-handler{background:#15803d;color:#fff}
  #onetrust-reject-all-handler{background:#fff;color:#334155;border:1px solid #cbd5e1}
</style></head>
<body>
<header>
  <strong>Fixture Co</strong>
  <a href="/">Home</a>
  <a href="/medical-services">Our Services</a>
  <a href="/about">About</a>
</header>
<main>
  <h1>${title}</h1>
  <p>${body}</p>
  <form action="/search" method="get">
    <input type="search" name="query" placeholder="Search this site" aria-label="Search">
    <button class="s" type="submit">Search</button>
  </form>
</main>

<div id="onetrust-banner-sdk">
  <p>We use cookies to understand how this site is used.</p>
  <button id="onetrust-reject-all-handler">Reject All</button>
  <button id="onetrust-accept-btn-handler">Accept All</button>
</div>

<script>
(function () {
  var LEAKY = ${leaky ? 'true' : 'false'};
  var fired = 0;
  function pageView(reason) {
    fired++;
    new Image().src = '/collect?v=2&tid=G-FIXTURE1&en=page_view&cid=1&reason=' +
      encodeURIComponent(reason) + '&n=' + Date.now();
  }
  function linkEvent(name) {
    new Image().src = '/collect?v=2&tid=G-FIXTURE1&en=click&cid=1&label=' +
      encodeURIComponent(name) + '&n=' + Date.now();
  }

  // The whole point of the fixture: a page view before anyone has agreed to anything.
  if (LEAKY) pageView('on-load-before-consent');

  var banner = document.getElementById('onetrust-banner-sdk');
  document.getElementById('onetrust-accept-btn-handler').addEventListener('click', function () {
    banner.remove();
    document.cookie = 'fixture_consent=all; path=/';
    pageView('after-accept');
  });
  document.getElementById('onetrust-reject-all-handler').addEventListener('click', function () {
    banner.remove();
    document.cookie = 'fixture_consent=none; path=/';
    // A compliant site stops here. The leaky one keeps tracking anyway.
    if (LEAKY) pageView('after-reject-should-not-happen');
  });

  // A link click sends a non-page-view event, which the audit must not miscount.
  Array.prototype.forEach.call(document.querySelectorAll('header a'), function (a) {
    a.addEventListener('click', function () { linkEvent(a.textContent); });
  });
})();
</script>
</body></html>`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/collect') {
    res.writeHead(200, { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' });
    return res.end(PIXEL);
  }
  const titles = {
    '/': 'Fixture home',
    '/medical-services': 'Our services',
    '/about': 'About us',
    '/search': 'Search results for "' + (url.searchParams.get('query') || '') + '"',
  };
  const title = titles[url.pathname] || 'Fixture page';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(page(title, 'A local page used to test consent behaviour. Behaviour: ' + behaviour + '.'));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('fixture site (' + behaviour + ') on http://localhost:' + PORT);
});
