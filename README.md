# consent-pv-audit

Automated consent-vs-page-view audit for sites running **Tealium** and **Adobe Analytics**
(GA4 / Universal Analytics are detected too, since many sites run both).

Give it one URL or an Excel sheet of URLs. For every site it opens a clean browser, sets
each consent choice, and checks whether the analytics page view fires when it should and
stays silent when it must — with a screenshot of every single check.

---

## Install

```powershell
npm install
```

That pulls in Playwright and downloads Chromium (~120 MB, one time).

---

## Run it in the browser

```powershell
npm run ui
```

Then open **http://localhost:7788**. Drop an `.xlsx` / `.csv` / `.txt` on the page or paste
URLs, tick the scenarios, press Run (or <kbd>Ctrl</kbd>+<kbd>Enter</kbd>).

Results build up **while the audit runs**, so there is nothing to wait for and nowhere else
to look:

- a **step-level progress bar** ("step 7 of about 17"), not just a count of finished sites
- each scenario appears with its **consent verification** — `consent verified · ,C0001,C0002,`
  — and the category-by-category detail underneath each step
- every step lands with its verdict badge, the exact URL, the page-view count, and its
  **screenshot thumbnail**; click any screenshot to open it full size (<kbd>Esc</kbd> closes)
- filter chips: **All steps / Problems only / Page views seen**
- one-click **Open report / Download PDF / Download Excel / Raw JSON** when it finishes
- a **Stop** button that ends the run cleanly and still writes the report for what finished
- your scenario and option choices are remembered for next time

When it finishes you also get the full report, the Excel and the raw JSON.

The spreadsheet is parsed **in the browser** (SheetJS is served from `node_modules`, nothing
is uploaded anywhere and no internet is needed), so the server only ever receives a plain list
of URLs. It binds to `127.0.0.1` only. Use `--port` for a different port:

```powershell
node src/server.js --port 8080
```

## Run it from the command line

Single site:

```powershell
node src/cli.js --url https://www.example.com
```

A whole list from Excel or CSV:

```powershell
node src/cli.js --file input/sites.xlsx
```

Two sites at a time, with the browser visible so you can watch it work:

```powershell
node src/cli.js --file input/sites.xlsx --concurrency 2 --headed
```

Full option list:

```powershell
node src/cli.js --help
```

### Input file format

Any `.xlsx`, `.xls`, `.csv` or `.txt`. If a column is headed `url`, `site`, `domain` or
`link`, that column is used; otherwise every cell that looks like a URL is picked up, across
all sheets. `example.com` works as well as `https://example.com`. Duplicates are dropped.

| url |
| --- |
| https://www.example.com |
| www.anothersite.com |
| thirdsite.co.in |

---

## What it checks

Each scenario runs in a **brand-new browser context** — no cookies, no storage — so one
consent choice can never leak into the next.

| Scenario | Consent set | Expected |
| --- | --- | --- |
| **Accept All** | everything allowed | page view **must** fire |
| **Reject All** | everything refused | **no** page view, anywhere |
| **Performance Opt-In** | only performance/analytics allowed | page view **must** fire |
| **Performance Opt-Out** | everything allowed **except** performance/analytics | **no** page view, anywhere |

### Proof in the consent UI itself

After each choice is applied, the preference centre is reopened read-only — through the
site's own "Manage Cookie Preferences" launcher where there is one — the
Analytics/Performance category is selected, and a screenshot is taken with the switch in
view. So the evidence is not just a cookie value: it is the toggle a visitor would see,
captured next to the beacon list.

The visible switch is also compared with the stored consent record. If the preference
centre shows ON while the record says OFF (or the reverse), that step **fails** — a visitor
checking their settings would be told something untrue. Skip these shots with
`--no-toggle-proof`.

### The journey (Reject All and Performance Opt-Out)

After consent is refused the page is **never refreshed**. Instead:

1. **Internal link click** — a same-domain link is found and actually clicked. The report
   records the landing URL and confirms it is the same registrable domain. No page view may fire.
2. **Internal search ×2** — the site's own search box is used twice with random terms
   (configurable with `--searches`). No page view may fire on either.

The same journey also runs under **Accept All** as a *control*. This matters: if an internal
click never fires a page view even with full consent, then "no page view after Reject All"
proves nothing. When the control fails, the site is reported **INCONCLUSIVE** rather than PASS,
with a note telling you to check the tagging first. Turn the control off with
`--no-control-journey` if you want faster runs.

---

## How a page view is identified

This is the part that makes or breaks an Adobe audit.

**Adobe Analytics (AppMeasurement, `/b/ss/`)**

| Beacon | Verdict |
| --- | --- |
| `/b/ss/{rsid}/...` with **no** `pe` parameter | **page view** (`s.t()`) |
| `/b/ss/{rsid}/...` with `pe=lnk_o` / `lnk_d` / `lnk_e` | link event (`s.tl()`) — *not* a page view |

So a link-tracking hit on an internal click is correctly **not** counted as a violation.
Works on `*.sc.omtrdc.net` and on first-party CNAMEs (`metrics.yoursite.com`), on GET and on
POST beacons.

**Adobe Web SDK / Edge Network** — the JSON body of `/ee/v*/interact` is read:
`web.webpagedetails.pageViews` is a page view, `web.webinteraction.linkClicks` is not.

**Tealium** — `utag.js` loads are logged as library loads, and Tealium Collect hits are read
from `tealium_event` (`view` = page view, `link` = not). On top of the network layer, the tool
injects a probe **before any site script runs** that wraps `utag.view()`, `utag.link()`,
`s.t()`, `s.tl()` and `alloy("sendEvent")`, so the report shows what the tag manager *tried*
to do as well as what left the browser.

**GA4 / UA** — `/g/collect` with `en=page_view`, and `/collect` with `t=pageview`.

**Undecoded hits.** If a tracker POSTs its payload and the body cannot be read, the event type
is unknown. The tool refuses to call that a pass: the step is reported **WARN** with a note to
check it by hand, rather than silently claiming no page view fired.

---

## Output

Everything lands in `output/run-<timestamp>/` (override with `--out`):

```
report.html      full report, screenshots inline, verdict per step
report.pdf       the same report, print-ready for a client
report.xlsx      PV overview | Evidence | Site summary | All steps | Consent verification | Tag gating
results.json     raw data including every beacon and tag-manager call
screenshots/<site>/<scenario>/<nn>-<step>.png   (plus a .jpg copy for the workbook)
```

### The workbook

Formatted for handing straight to a client: a dark title band on every sheet, colour-coded
verdicts, frozen headers and filters already applied.

**PV overview** is the sheet it opens on: one row per site, one column per check, and in each
cell nothing but whether a page view fired.

| Site | Result | Failed | Reject All — after consent (expect NO) | Reject All — internal link click (expect NO) | … |
| --- | --- | --- | --- | --- | --- |
| https://example.com | PASS | 0 | NO | NO | … |

Each column heading carries the expected answer, so a wrong cell stands out without
cross-referencing anything. `YES` means a page view fired, `NO` means none did, `-` means the
check could not run; cells are tinted green, red or amber by verdict. A cell that contradicts
its heading is marked `(FAIL)`, one that needs a human look `(warn)`.

**Evidence** carries the screenshots *inside* the workbook — one row per check with the
scenario, step, URL, verdict and the image itself, so the proof travels with the numbers.
Turn it off with `--no-embed-screenshots` when auditing many sites at once.

### The PDF

`report.pdf` is the HTML report printed by the same Chromium the audit runs in, with every
collapsed section expanded and page breaks kept out of the middle of a step. Skip it with
`--no-pdf`.

**PV overview** is the sheet the workbook opens on, and the one to read first: one row per
site, one column per check, and in each cell nothing but whether a page view fired.

| Site | Result | Failed checks | Reject All — after consent (expect NO) | Reject All — internal link click (expect NO) | … |
| --- | --- | --- | --- | --- | --- |
| https://example.com | PASS | 0 | NO | NO | … |

Each column heading carries the expected answer, so a wrong cell stands out without
cross-referencing anything. `YES` means a page view fired, `NO` means none did, `-` means the
check could not run. A cell that contradicts its heading is marked `(FAIL)`, and one that
needs a human look is marked `(warn)`. The site column and headings stay frozen while you
scroll, and the header row is filterable.

### Every screenshot is self-contained evidence

A developer-tools style panel is docked to the page before each capture, so one image answers
the whole question without any cross-referencing:

- **verdict, scenario and step** in the title bar, with the exact URL and a timestamp
- two tiles side by side: **performance / analytics consent ON or OFF**, and whether the
  **analytics page view fired**, each tinted green or red against what was expected
- **category chips** showing every consent group's real state, with the performance category
  outlined — read from `OnetrustActiveGroups`, not from the banner's appearance
- a **beacon table** listing every analytics and tag-manager request in that step: type
  (Page View / Link / Library / ID Sync), vendor, account detail and time

So a single PNG shows "performance was OFF and no page view fired" — or the opposite — and
proves it with the requests themselves.

### Verdicts

| Verdict | Meaning |
| --- | --- |
| `PASS` | The step behaved as required. |
| `FAIL` | A compliance breach: a page view fired where consent forbade it, or did not fire where consent required it. |
| `WARN` | Needs a human look, but not a breach. See below. |
| `SKIPPED` | The step could not run (no suitable internal link, no search box). **Not a pass.** |
| `BLOCKED` | Consent could not be applied at all, so the downstream steps were not run. |

A step warns rather than fails when:

- the **consent decision changed during the step** — a second banner auto-accepting, a cookie
  rewritten on navigation. The journey is supposed to run on the choice the visitor made, so
  if that moves underneath it the step proves nothing either way;
- an analytics request could not be decoded, so the event type is unknown;
- a page view fired **before** any consent choice was made (a prior-consent finding, raised
  on the first step of every scenario);
- a page view was expected but the tag had **already fired pre-consent**, so there was
  nothing left to fire — the tag is early, not missing;
- the search returned results **in place without a URL change**, where a new page view is
  not necessarily expected;
- the **Accept All control journey** did not produce a page view. That is a diagnostic about
  the site's tagging, not a compliance breach, so it never fails the site on its own — but it
  does mean the Reject All results need a second look, and the site summary says so.

The process exits `1` if any site failed, so it drops straight into a CI job.

---

## Consent platforms handled

OneTrust, Tealium Consent Manager, Cookiebot, Didomi, Usercentrics, plus a generic
text-and-toggle fallback for custom banners.

Each platform's own JS API is used where there is one — `utag.gdpr.setConsentCategories()`,
`Cookiebot.submitCustomConsent()`, `Didomi.setUserStatus()`, `UC_UI.updateServices()` — which
is far more reliable than clicking around a preference centre. The report names the exact
call used for every scenario.

For per-category opt-in/opt-out the performance category is matched on
`performance|analytics|statistics|measurement` (and OneTrust `C0002`). If a site names it
something else, set it explicitly in the overrides file.

### OneTrust

OneTrust gets a dedicated adapter, because it is the platform where a silent failure does
the most damage: if the consent call quietly does nothing, Reject All "passes" simply
because consent was never refused in the first place.

**Nothing is taken on trust.** Every action escalates until it works, and is then checked
against reality:

1. **JS API** — `OneTrust.AllowAll()` / `RejectAll()` / `UpdateConsent("Category", …)`
2. **Preference centre** — the real `#ot-group-id-C0002` toggles, then Save. Opened with the
   visible "Cookie Settings" control, or `OneTrust.ToggleInfoDisplay()` as a fallback, which
   is what makes an audit possible in regions where **no banner is shown at all**.
3. **Banner buttons** — accept / reject handlers.

After each attempt the tool polls `OnetrustActiveGroups` and the `OptanonConsent` cookie
until the state settles (OneTrust writes consent asynchronously, so a single check a moment
later reports a mismatch that resolves itself a second afterwards). The report shows a
category-by-category table: requested, active, cookie value, result.

**If consent cannot be verified, the scenario is BLOCKED and the journey steps are skipped**
rather than reported as a pass.

**Decisive vs advisory.** Sites routinely carry a category that cannot be switched on at all
— deprecated, or absent from the preference centre. Failing an audit over that would be
noise, so expectations are weighted:

| Expectation | Weight |
| --- | --- |
| a category that had to be **OFF** | **decisive** — anything left on can still fire tracking |
| the **performance** category when it had to be ON | **decisive** — the page-view question hinges on it |
| any other category that had to be ON | advisory — it only affects how cleanly performance was isolated |

Advisory mismatches are reported in full, with a note saying whether the category is simply
not settable on that site.

**Tag gating.** The landing page is scanned for analytics `<script>` tags to see whether
OneTrust can actually hold them back — a tag with no `optanon-category-*` class and a live
`type` is not under consent control at all, and only logic inside the tag manager can stop
it. When the tags are injected from a first-party loader and cannot be identified in the
markup, the report says exactly that instead of implying everything is fine.

---

## Per-site overrides

Some sites have a hand-built banner or an odd search widget. Point the tool at the right
elements in `config/overrides.json`, keyed by hostname or domain:

```json
{
  "example.com": {
    "rejectAll": "#my-reject-button",
    "prefOpen": "#cookie-settings",
    "prefSave": "#cookie-save",
    "performanceCategories": ["analytics", "monitoring"],
    "performanceGroups": ["C0002"],
    "searchInput": "input#site-search",
    "internalLink": "nav a.primary",
    "settleMs": 12000
  }
}
```

Only add the keys you need; everything else keeps using the heuristics. The file itself
documents every available key, and any key starting with `_` is ignored so you can keep notes
in there.

---

## Things worth knowing before you read a report

- **Consent banners are often geo-gated.** Many sites only show a banner to EU/UK visitors.
  From elsewhere there may be no banner at all, and the report will say so. Run through an
  appropriate exit point, or add a site override, if you need the EU experience.
- **A page view firing before any consent choice** is flagged separately as a `WARN` on the
  first step of every scenario. That is a prior-consent finding in its own right, independent
  of whether the scenario passed.
- **Bot protection.** Some sites block headless browsers. Try `--headed`, a real
  `--user-agent`, or a longer `--timeout`.
- **`SKIPPED` is not a pass.** It means the step could not run (no suitable internal link, or
  no search box found on that page) — use an override to point the tool at the right element.

---

## Layout

```
src/server.js     local web UI server (npm run ui)
src/ui/           the UI page, stylesheet and front-end script
src/cli.js        argument parsing, run loop, console summary
src/input.js      URL loading from Excel/CSV/TXT
src/runner.js     scenario orchestration, journey steps, screenshots
src/detect.js     beacon classifier (the page-view rules)
src/onetrust.js   OneTrust adapter: categories, escalation, verification, tag gating
src/probe.js      in-page hooks for utag/AppMeasurement/alloy + screenshot overlay
src/cmp.js        consent-platform adapters
src/report.js     HTML and JSON writers, and the deliverables pipeline
src/workbook.js   the formatted Excel workbook, screenshots included
src/pdf.js        PDF export, printed from the HTML report
src/overrides.js  per-site override resolution
src/selftest.js   unit tests for the classifier — node src/selftest.js
src/digest.js     print a compact digest of a results.json
tools/            diagnostics, a bad-behaviour test fixture, and helpers (see below)
config/           overrides.json
input/            your site lists
output/           reports and screenshots (output/sample-run is an example audit)
```

## Diagnostics

Check the classifier rules still hold after any edit:

```powershell
node src/selftest.js
```

Read a finished run in the terminal instead of opening the HTML:

```powershell
node src/digest.js output/run-20260101-120000/results.json
```

See every analytics request a page makes, including ones the classifier does **not**
recognise. This is how you find a vendor endpoint that needs adding to `src/detect.js` —
first-party collection domains in particular, such as `s.yoursite.com/ee/.../interact` for
Adobe Web SDK or a rewritten GA4 path:

```powershell
node tools/probe-site.js https://www.yoursite.com
```

Run a local site that behaves badly on purpose — it fires its page view on load, before the
banner is answered, and keeps firing after Reject All. Useful for proving the tool catches
what it should, with no third-party site involved and nothing leaving the machine:

```powershell
node tools/fixture-site.js
```

```powershell
node src/cli.js --url http://localhost:7799 --out output/fixture
```

Pass `--behaviour clean` to the fixture for a site that does the right thing instead.
`localhost`, `127.0.0.1` and `*.localhost` are accepted as audit targets throughout, so your
own staging builds work the same way.

Inspect one page's search boxes and analytics script tags — useful when a search step is
reported as `SKIPPED` and you need to know which selector to put in the overrides file:

```powershell
node tools/debug-page.js https://www.yoursite.com/some/page
```

Rebuild the HTML and Excel from a run's `results.json` without auditing again:

```powershell
node tools/rebuild-report.js output/run-20260101-120000/results.json
```

Regenerate the blank Excel template:

```powershell
node tools/make-sample-input.js
```
