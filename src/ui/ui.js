'use strict';
/* Front-end for the consent-pv-audit local UI.
   The spreadsheet is parsed here in the browser, so the server only receives URLs. */

const $ = (sel) => document.querySelector(sel);
const SETTINGS_KEY = 'cpa.settings.v1';

const state = {
  fromFile: [],
  runId: null,
  poll: null,
  filter: 'all',
  showShots: true,
  collapsed: new Set(),
  lastRender: '',
};

/* ------------------------------------------------------------------ *
 * URL handling
 * ------------------------------------------------------------------ */
const URL_COLUMN_HINTS = /^(url|urls|site|sites|website|websites|domain|domains|link|links|page|homepage)$/i;

/** Kept in step with src/input.js so the UI accepts exactly what the CLI does. */
const LOCAL_HOST_RE = /^(localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;
const isLocalHostname = (h) => LOCAL_HOST_RE.test(h) || /\.localhost$/i.test(h);

function normalizeUrl(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  s = s.replace(/^["']|["']$/g, '');
  if (s.startsWith('#')) return null;

  if (!/^https?:\/\//i.test(s)) {
    if (!/^[a-z0-9[]/i.test(s)) return null;
    const hostPart = s.split(/[/?#]/)[0].replace(/:\d+$/, '');
    const local = isLocalHostname(hostPart);
    if (!local && !s.includes('.')) return null;
    s = (local ? 'http://' : 'https://') + s;
  }

  try {
    const u = new URL(s);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (!u.hostname.includes('.') && !isLocalHostname(u.hostname)) return null;
    return u.href;
  } catch {
    return null;
  }
}

function urlsFromSheet(ws) {
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '' });
  if (!rows.length) return [];
  const header = rows[0].map((c) => String(c).trim());
  let col = header.findIndex((h) => URL_COLUMN_HINTS.test(h));
  if (col === -1) col = header.findIndex((h) => /url|site|domain|link/i.test(h));

  const out = [];
  if (col !== -1) {
    for (let r = 1; r < rows.length; r++) {
      const v = normalizeUrl(rows[r][col]);
      if (v) out.push(v);
    }
    const maybe = normalizeUrl(header[col]);
    if (maybe && !/url|site|domain|link/i.test(header[col])) out.unshift(maybe);
    if (out.length) return out;
  }
  for (const row of rows) {
    for (const cell of row) {
      const v = normalizeUrl(cell);
      if (v) out.push(v);
    }
  }
  return out;
}

function manualUrls() {
  return $('#manual').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function allUrls() {
  const seen = new Set();
  const out = [];
  const bad = [];
  for (const raw of state.fromFile.concat(manualUrls())) {
    const n = normalizeUrl(raw);
    if (!n) {
      if (String(raw).trim()) bad.push(String(raw).trim());
      continue;
    }
    const k = n.replace(/\/$/, '').toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(n);
  }
  return { urls: out, bad };
}

function renderUrls() {
  const { urls, bad } = allUrls();
  $('#url-count').textContent = urls.length;
  $('#clear-urls').hidden = urls.length === 0;

  const list = $('#url-list');
  list.replaceChildren();
  urls.forEach((u) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = u;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.title = 'remove';
    btn.addEventListener('click', () => removeUrl(u));
    li.append(span, btn);
    list.append(li);
  });

  const rej = $('#rejected');
  if (bad.length) {
    rej.hidden = false;
    rej.textContent = bad.length + ' line(s) skipped, they do not look like URLs: ' + bad.slice(0, 5).join(', ');
  } else {
    rej.hidden = true;
  }

  const ok = urls.length > 0 && scenarioIds().length > 0;
  $('#run').disabled = !ok;
  $('#run-note').textContent = !urls.length
    ? 'Add at least one site first.'
    : !scenarioIds().length
      ? 'Pick at least one scenario.'
      : urls.length + ' site(s) × ' + scenarioIds().length + ' scenario(s) — roughly ' + estimate(urls.length) + '.';
  saveSettings();
}

function journeyCount() {
  return scenarioIds().filter(
    (s) => s === 'reject_all' || s === 'performance_opt_out' || (s === 'accept_all' && $('#controlJourney').checked)
  ).length;
}

function expectedSteps(siteCount) {
  const searches = Number($('#searchCount').value || 0);
  const proof = $('#toggleProof').checked ? scenarioIds().length : 0;
  return (scenarioIds().length * 2 + proof + journeyCount() * (1 + searches)) * siteCount;
}

function estimate(siteCount) {
  const perStep = (Number($('#settle').value || 9000) + 4000) / 1000;
  const conc = Math.max(1, Number($('#concurrency').value || 1));
  const secs = (expectedSteps(siteCount) * perStep) / conc;
  return secs < 90 ? Math.round(secs) + ' seconds' : Math.round(secs / 60) + ' minutes';
}

function removeUrl(u) {
  const key = u.replace(/\/$/, '').toLowerCase();
  const gone = (x) => {
    const n = normalizeUrl(x);
    return !n || n.replace(/\/$/, '').toLowerCase() !== key;
  };
  state.fromFile = state.fromFile.filter(gone);
  $('#manual').value = manualUrls().filter(gone).join('\n');
  renderUrls();
}

/* ------------------------------------------------------------------ *
 * File input
 * ------------------------------------------------------------------ */
async function handleFile(file) {
  const note = $('#file-note');
  try {
    const buf = await file.arrayBuffer();
    let urls = [];
    if (/\.txt$/i.test(file.name)) {
      urls = new TextDecoder().decode(buf).split(/\r?\n/);
    } else {
      const wb = XLSX.read(buf, { type: 'array' });
      for (const name of wb.SheetNames) urls = urls.concat(urlsFromSheet(wb.Sheets[name]));
    }
    const usable = urls.map(normalizeUrl).filter(Boolean);
    state.fromFile = usable;
    note.hidden = false;
    note.className = usable.length ? 'note' : 'note warn';
    note.textContent = usable.length
      ? 'Read ' + usable.length + ' site(s) from ' + file.name
      : 'No URLs found in ' + file.name + '. Check the column header or paste them below instead.';
  } catch (e) {
    note.hidden = false;
    note.className = 'note warn';
    note.textContent = 'Could not read ' + file.name + ': ' + (e && e.message ? e.message : e);
  }
  renderUrls();
}

/* ------------------------------------------------------------------ *
 * Settings persistence
 * ------------------------------------------------------------------ */
function saveSettings() {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        scenarios: scenarioIds(),
        searchCount: $('#searchCount').value,
        concurrency: $('#concurrency').value,
        settle: $('#settle').value,
        bannerTimeout: $('#bannerTimeout').value,
        controlJourney: $('#controlJourney').checked,
        embedScreenshots: $('#embedScreenshots').checked,
        toggleProof: $('#toggleProof').checked,
        wantPdf: $('#wantPdf').checked,
        headed: $('#headed').checked,
        showShots: state.showShots,
      })
    );
  } catch {
    /* private window, blocked storage — the UI still works */
  }
}

function loadSettings() {
  let s;
  try {
    s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
  } catch {
    s = null;
  }
  if (!s) return;
  if (Array.isArray(s.scenarios)) {
    document.querySelectorAll('.scen input').forEach((i) => {
      i.checked = s.scenarios.includes(i.value);
    });
  }
  const set = (id, v) => {
    if (v !== undefined && v !== null && $(id)) $(id).value = v;
  };
  set('#searchCount', s.searchCount);
  set('#concurrency', s.concurrency);
  set('#settle', s.settle);
  set('#bannerTimeout', s.bannerTimeout);
  if (typeof s.controlJourney === 'boolean') $('#controlJourney').checked = s.controlJourney;
  if (typeof s.embedScreenshots === 'boolean') $('#embedScreenshots').checked = s.embedScreenshots;
  if (typeof s.toggleProof === 'boolean') $('#toggleProof').checked = s.toggleProof;
  if (typeof s.wantPdf === 'boolean') $('#wantPdf').checked = s.wantPdf;
  if (typeof s.headed === 'boolean') $('#headed').checked = s.headed;
  if (typeof s.showShots === 'boolean') {
    state.showShots = s.showShots;
    $('#shots').checked = s.showShots;
  }
}

/* ------------------------------------------------------------------ *
 * Running
 * ------------------------------------------------------------------ */
function scenarioIds() {
  return Array.from(document.querySelectorAll('.scen input:checked')).map((i) => i.value);
}

async function startRun() {
  const { urls } = allUrls();
  if (!urls.length || $('#run').disabled) return;

  $('#setup').hidden = true;
  $('#runpanel').hidden = false;
  $('#back').hidden = true;
  $('#stop').hidden = false;
  $('#stop').disabled = false;
  $('#stop').textContent = 'Stop';
  $('#results').hidden = true;
  $('#site-results').replaceChildren();
  $('#log').textContent = '';
  $('#run-title').textContent = 'Running';
  $('#bar-fill').className = 'bar-fill';
  setAppbar('running', 'Starting…');
  state.collapsed = new Set();
  state.lastRender = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });

  let data;
  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        urls,
        scenarios: scenarioIds(),
        searchCount: Number($('#searchCount').value),
        concurrency: Number($('#concurrency').value),
        settle: Number($('#settle').value),
        bannerTimeout: Number($('#bannerTimeout').value),
        controlJourney: $('#controlJourney').checked,
        embedScreenshots: $('#embedScreenshots').checked,
        toggleProof: $('#toggleProof').checked,
        pdf: $('#wantPdf').checked,
        headed: $('#headed').checked,
      }),
    });
    data = await res.json();
    if (!res.ok) throw new Error(data.error || 'run could not be started');
  } catch (e) {
    $('#progress-note').textContent = 'Could not start: ' + (e && e.message ? e.message : e);
    $('#run-title').textContent = 'Failed to start';
    $('#stop').hidden = true;
    $('#back').hidden = false;
    return;
  }

  state.runId = data.runId;
  $('#progress-note').textContent = 'Starting ' + urls.length + ' site(s)…';
  clearInterval(state.poll);
  state.poll = setInterval(pollRun, 1100);
  pollRun();
}

async function stopRun() {
  if (!state.runId) return;
  $('#stop').disabled = true;
  $('#stop').textContent = 'Stopping…';
  try {
    await fetch('/api/stop/' + state.runId, { method: 'POST' });
  } catch {
    /* the poll below will show what happened */
  }
}

async function pollRun() {
  if (!state.runId) return;
  let s;
  try {
    const res = await fetch('/api/run/' + state.runId);
    s = await res.json();
    if (!res.ok) throw new Error(s.error || 'lost the run');
  } catch {
    return; // transient; the next tick tries again
  }

  const finished = s.status === 'done' || s.status === 'error' || s.status === 'stopped';
  const pct = s.stepsExpected ? Math.min(100, Math.round((s.stepsDone / s.stepsExpected) * 100)) : 0;
  const fill = $('#bar-fill');
  fill.style.width = (finished ? 100 : pct) + '%';
  fill.className = 'bar-fill' + (finished ? (s.failCount ? ' bad' : ' done') : '');

  const secs = Math.round(s.elapsedMs / 1000);
  setAppbar(
    finished ? (s.failCount ? 'bad' : 'done') : 'running',
    finished
      ? (s.status === 'stopped' ? 'Stopped' : 'Done') + ' · ' + s.done + '/' + s.total + ' sites'
      : 'Running · ' + s.stepsDone + '/' + s.stepsExpected + ' steps'
  );
  $('#run-title').textContent =
    s.status === 'done' ? 'Finished' : s.status === 'stopped' ? 'Stopped' : s.status === 'error' ? 'Failed' : 'Running';
  $('#progress-note').textContent = finished
    ? s.done + ' of ' + s.total + ' site(s) audited in ' + secs + 's' + (s.error ? ' — ' + String(s.error).split('\n')[0] : '')
    : 'Step ' + s.stepsDone + ' of about ' + s.stepsExpected + ' · site ' +
      Math.min(s.done + 1, s.total) + ' of ' + s.total + ' · ' + secs + 's elapsed';

  renderCounters(s);
  renderSites(s);

  const log = $('#log');
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
  log.textContent = (s.log || []).join('\n');
  if (atBottom) log.scrollTop = log.scrollHeight;

  if (finished) {
    clearInterval(state.poll);
    state.poll = null;
    $('#stop').hidden = true;
    $('#back').hidden = false;
    if (s.reportUrl) {
      $('#open-report').href = s.reportUrl;
      $('#open-xlsx').href = s.xlsxUrl || '#';
      $('#open-xlsx').hidden = !s.xlsxUrl;
      $('#open-pdf').href = s.pdfUrl || '#';
      $('#open-pdf').hidden = !s.pdfUrl;
      $('#open-json').href = s.jsonUrl;
      $('#results').hidden = false;
    }
    loadRecent();
  }
}

function renderCounters(s) {
  let pass = 0, fail = 0, warn = 0, other = 0;
  for (const site of s.sites || []) {
    for (const sc of site.scenarios || []) {
      for (const st of sc.steps || []) {
        if (st.verdict === 'PASS') pass++;
        else if (st.verdict === 'FAIL') fail++;
        else if (st.verdict === 'WARN') warn++;
        else other++;
      }
    }
  }
  const tiles = [
    ['checks passed', pass, 'good'],
    ['checks failed', fail, fail ? 'bad' : ''],
    ['warnings', warn, ''],
    ['other steps', other, ''],
    ['sites done', s.done + ' / ' + s.total, ''],
  ];
  $('#counters').innerHTML = tiles
    .map((t) => '<div class="counter"><b class="' + t[2] + '">' + t[1] + '</b><span>' + t[0] + '</span></div>')
    .join('');
}

function stepMatchesFilter(st) {
  if (state.filter === 'problems') return ['FAIL', 'WARN', 'BLOCKED', 'SKIPPED'].includes(st.verdict);
  if (state.filter === 'pv') return (st.pvCount || 0) > 0;
  return true;
}

function renderSites(s) {
  // Re-rendering identical markup on every poll would fight the user's scrolling.
  const sig = JSON.stringify({
    f: state.filter,
    sh: state.showShots,
    c: Array.from(state.collapsed),
    d: (s.sites || []).map((x) => [
      x.status, x.overall, (x.scenarios || []).map((sc) => [sc.id, (sc.steps || []).length, !!sc.consent]),
    ]),
  });
  if (sig === state.lastRender) return;
  state.lastRender = sig;

  const root = $('#site-results');
  root.replaceChildren();
  let shownSteps = 0;

  for (const site of s.sites || []) {
    const art = document.createElement('article');
    art.className = 'rsite';

    const statusBadge = site.status === 'done' ? site.overall || 'done' : site.status;
    const meta = [];
    if (site.cmp) meta.push(site.cmp);
    if (site.pass != null) meta.push(site.pass + ' pass');
    if (site.fail) meta.push('<span class="bad">' + site.fail + ' fail</span>');
    if (site.warn) meta.push(site.warn + ' warn');

    const head = document.createElement('header');
    head.innerHTML =
      '<span class="badge b-' + esc(statusBadge) + '">' + esc(statusBadge) + '</span>' +
      '<h3>' + esc(site.url) + '</h3>' +
      '<span class="meta">' + meta.join(' · ') + '</span>';
    art.append(head);

    for (const sc of site.scenarios || []) {
      const steps = (sc.steps || []).filter(stepMatchesFilter);
      if (state.filter !== 'all' && !steps.length) continue;

      const sec = document.createElement('section');
      const key = site.url + '|' + sc.id;
      sec.className = 'rscen' + (state.collapsed.has(key) ? ' collapsed' : '');

      const fails = (sc.steps || []).filter((x) => x.verdict === 'FAIL').length;
      const warns = (sc.steps || []).filter((x) => x.verdict === 'WARN').length;
      const scBadge = fails ? 'FAIL' : (sc.steps || []).length ? (warns ? 'WARN' : 'PASS') : 'running';
      const c = sc.consent;
      const vmeta = c
        ? c.verified === true
          ? 'consent verified · ' + esc(c.activeGroups || '')
          : c.verified === false
            ? '<span class="bad">consent NOT verified</span>'
            : c.ok ? 'applied' : '<span class="bad">consent failed</span>'
        : '';

      const scHead = document.createElement('header');
      scHead.innerHTML =
        '<span class="badge b-' + esc(scBadge) + '">' + esc(scBadge) + '</span>' +
        '<span class="sname">' + esc(sc.label) + '</span>' +
        '<span class="meta">' + vmeta + '</span>';
      scHead.addEventListener('click', () => {
        if (state.collapsed.has(key)) state.collapsed.delete(key);
        else state.collapsed.add(key);
        state.lastRender = '';
        renderSites(s);
      });
      sec.append(scHead);

      const body = document.createElement('div');
      body.className = 'rbody';

      if (c) {
        const cl = document.createElement('div');
        cl.className = 'consent-line';
        cl.innerHTML =
          'Set by ' + esc(c.adapter || '-') + ' — <code>' + esc(c.method || c.reason || 'failed') + '</code>' +
          (c.advisory ? '<br>' + esc(c.advisory) : '') +
          (c.reason && !c.ok ? '<br><span class="bad">' + esc(c.reason) + '</span>' : '');
        body.append(cl);
      }
      for (const g of sc.gatingNotes || []) {
        const gl = document.createElement('div');
        gl.className = 'gating';
        gl.textContent = g;
        body.append(gl);
      }

      // The tag-gating findings are shown once above, so drop them from the step that
      // happened to carry them rather than printing the same paragraph twice.
      const shownAbove = new Set(sc.gatingNotes || []);
      for (const st of steps) {
        body.append(stepEl(st, shownAbove));
        shownSteps++;
      }
      if (!steps.length) {
        const e = document.createElement('p');
        e.className = 'empty';
        e.textContent = (sc.steps || []).length ? 'No steps match the current filter.' : 'Running…';
        body.append(e);
      }

      sec.append(body);
      art.append(sec);
    }

    root.append(art);
  }

  const anyScenario = (s.sites || []).some((x) => (x.scenarios || []).length);
  if (!anyScenario) {
    const e = document.createElement('p');
    e.className = 'empty';
    e.textContent = 'Waiting for the first step…';
    root.append(e);
  } else if (!shownSteps && state.filter !== 'all') {
    root.replaceChildren();
    const e = document.createElement('p');
    e.className = 'empty';
    e.textContent =
      state.filter === 'problems'
        ? 'Nothing to look at — no step failed, warned, was skipped or was blocked.'
        : 'No step recorded a page view.';
    root.append(e);
  }
}

function stepEl(st, skipNotes) {
  const div = document.createElement('div');
  div.className = 'rstep';
  const notes = (st.notes || []).filter((n) => !(skipNotes && skipNotes.has(n)));

  const expect =
    st.expectPV === null || st.expectPV === undefined
      ? 'observation only'
      : st.expectPV
        ? 'page view must fire'
        : 'no page view allowed';
  const pvClass =
    st.expectPV === null || st.expectPV === undefined
      ? ''
      : st.expectPV
        ? st.pvCount > 0 ? 'good' : 'bad'
        : st.pvCount === 0 ? 'good' : 'bad';

  const main = document.createElement('div');
  main.className = 'rstep-main';
  main.innerHTML =
    '<div class="rstep-title">' + esc(st.title) + '</div>' +
    (st.url ? '<div class="rstep-url">' + esc(st.url) + '</div>' : '') +
    '<div class="rstep-pv"><b class="' + pvClass + '">' + (st.pvCount || 0) + '</b> page view(s) · ' + esc(expect) +
    (st.undecodedCount ? ' · <span class="bad">' + st.undecodedCount + ' undecoded</span>' : '') + '</div>' +
    (notes.length
      ? '<ul class="rstep-notes">' + notes.slice(0, 5).map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul>'
      : '');

  const badge = document.createElement('span');
  badge.className = 'badge b-' + st.verdict;
  badge.textContent = st.verdict;

  div.append(badge, main);

  if (state.showShots && st.screenshot && state.runId) {
    const src = '/output/' + state.runId + '/' + st.screenshot;
    const a = document.createElement('a');
    a.className = 'thumb';
    a.href = '#';
    a.addEventListener('click', (e) => {
      e.preventDefault();
      openLightbox(src, st.title + ' — ' + (st.url || ''));
    });
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = src;
    img.alt = st.title;
    a.append(img);
    div.append(a);
  }
  return div;
}

function setAppbar(stateName, text) {
  const dot = $('#appbar-dot');
  if (dot) dot.dataset.state = stateName;
  const el = $('#appbar-status');
  if (el) el.textContent = text;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

/* ------------------------------------------------------------------ *
 * Lightbox
 * ------------------------------------------------------------------ */
function openLightbox(src, caption) {
  $('#lb-img').src = src;
  $('#lb-cap').textContent = caption || '';
  $('#lightbox').hidden = false;
}
function closeLightbox() {
  $('#lightbox').hidden = true;
  $('#lb-img').src = '';
}

/* ------------------------------------------------------------------ *
 * Previous runs
 * ------------------------------------------------------------------ */
async function loadRecent() {
  try {
    const res = await fetch('/api/runs');
    const data = await res.json();
    const ul = $('#recent');
    ul.replaceChildren();
    if (!data.runs.length) {
      const li = document.createElement('li');
      li.className = 'note';
      li.textContent = 'none yet';
      ul.append(li);
      return;
    }
    for (const r of data.runs) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = r.reportUrl;
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.textContent = r.name;
      const when = document.createElement('span');
      when.className = 'note';
      when.style.margin = '0';
      when.textContent = new Date(r.mtime).toLocaleString();
      li.append(a, when);
      ul.append(li);
    }
  } catch {
    /* listing is optional */
  }
}

/* ------------------------------------------------------------------ *
 * Wiring
 * ------------------------------------------------------------------ */
const drop = $('#drop');
const fileInput = $('#file');

drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files[0]) handleFile(fileInput.files[0]);
});
['dragenter', 'dragover'].forEach((ev) =>
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  })
);
['dragleave', 'drop'].forEach((ev) =>
  drop.addEventListener(ev, (e) => {
    e.preventDefault();
    drop.classList.remove('over');
  })
);
drop.addEventListener('drop', (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) handleFile(f);
});

$('#manual').addEventListener('input', renderUrls);
$('#clear-urls').addEventListener('click', () => {
  state.fromFile = [];
  $('#manual').value = '';
  $('#file-note').hidden = true;
  fileInput.value = '';
  renderUrls();
});
document
  .querySelectorAll('.scen input, #searchCount, #settle, #concurrency, #bannerTimeout, #controlJourney, #headed, #embedScreenshots, #wantPdf, #toggleProof')
  .forEach((el) => el.addEventListener('change', renderUrls));

$('#run').addEventListener('click', startRun);
$('#stop').addEventListener('click', stopRun);
$('#back').addEventListener('click', () => {
  $('#runpanel').hidden = true;
  $('#setup').hidden = false;
  state.runId = null;
  setAppbar('idle', 'Ready');
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

$('#filters').addEventListener('click', (e) => {
  const btn = e.target.closest('.chip');
  if (!btn) return;
  state.filter = btn.dataset.filter;
  document.querySelectorAll('#filters .chip').forEach((c) => c.classList.toggle('on', c === btn));
  state.lastRender = '';
  pollSnapshotRender();
});

$('#shots').addEventListener('change', (e) => {
  state.showShots = e.target.checked;
  state.lastRender = '';
  saveSettings();
  pollSnapshotRender();
});

// Re-render from the server without waiting for the next poll tick.
async function pollSnapshotRender() {
  if (!state.runId) return;
  try {
    const res = await fetch('/api/run/' + state.runId);
    const s = await res.json();
    if (res.ok) renderSites(s);
  } catch {
    /* next tick */
  }
}

$('#lb-close').addEventListener('click', closeLightbox);
$('#lightbox').addEventListener('click', (e) => {
  if (e.target.id === 'lightbox' || e.target.tagName === 'FIGURE') closeLightbox();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#lightbox').hidden) closeLightbox();
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !$('#setup').hidden) startRun();
});

loadSettings();
renderUrls();
loadRecent();
