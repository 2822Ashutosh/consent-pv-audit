'use strict';
/**
 * Client-facing Excel workbook.
 *
 * Built with ExcelJS rather than SheetJS because this needs two things SheetJS cannot
 * do: cell formatting and embedded images. Every step's screenshot is carried inside
 * the workbook, so the evidence travels with the numbers.
 */

const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

/* ------------------------------------------------------------------ *
 * Palette (ARGB)
 * ------------------------------------------------------------------ */
const C = {
  ink: 'FF18181B',
  headerBg: 'FF1E1B4B',
  headerInk: 'FFFFFFFF',
  bandBg: 'FF312E81',
  accent: 'FF4F46E5',
  border: 'FFE4E4E7',
  zebra: 'FFFAFAFA',
  muted: 'FF71717A',

  passBg: 'FFDCFCE7', passInk: 'FF14532D',
  failBg: 'FFFEE2E2', failInk: 'FF991B1B',
  warnBg: 'FFFEF3C7', warnInk: 'FF92400E',
  infoBg: 'FFF1F5F9', infoInk: 'FF334155',
  skipBg: 'FFF4F4F5', skipInk: 'FF71717A',
  blockBg: 'FFE0F2FE', blockInk: 'FF075985',
};

const VERDICT_STYLE = {
  PASS: [C.passBg, C.passInk],
  FAIL: [C.failBg, C.failInk],
  WARN: [C.warnBg, C.warnInk],
  INFO: [C.infoBg, C.infoInk],
  SKIPPED: [C.skipBg, C.skipInk],
  BLOCKED: [C.blockBg, C.blockInk],
  INCONCLUSIVE: [C.warnBg, C.warnInk],
};

const THIN = { style: 'thin', color: { argb: C.border } };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };

/* ------------------------------------------------------------------ *
 * Small styling helpers
 * ------------------------------------------------------------------ */
function titleBand(ws, text, subtitle, lastCol) {
  ws.mergeCells(1, 1, 1, lastCol);
  const t = ws.getCell(1, 1);
  t.value = text;
  t.font = { bold: true, size: 15, color: { argb: C.headerInk }, name: 'Calibri' };
  t.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.headerBg } };
  t.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(1).height = 30;

  ws.mergeCells(2, 1, 2, lastCol);
  const s = ws.getCell(2, 1);
  s.value = subtitle;
  s.font = { size: 10, color: { argb: C.headerInk } };
  s.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.bandBg } };
  s.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  ws.getRow(2).height = 20;
}

function headerRow(ws, rowIdx, values, heights) {
  const row = ws.getRow(rowIdx);
  row.values = values;
  row.height = heights || 32;
  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true, size: 10, color: { argb: C.headerInk } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.headerBg } };
    cell.alignment = { vertical: 'middle', wrapText: true, horizontal: 'left', indent: 1 };
    cell.border = BORDER;
  });
  return row;
}

function bodyCell(cell, opts) {
  opts = opts || {};
  cell.border = BORDER;
  cell.alignment = Object.assign({ vertical: 'top', wrapText: true, indent: 1 }, opts.alignment);
  cell.font = Object.assign({ size: 10, color: { argb: C.ink } }, opts.font);
  if (opts.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: opts.fill } };
}

function verdictCell(cell, verdict, text) {
  const [bg, ink] = VERDICT_STYLE[verdict] || [C.skipBg, C.skipInk];
  cell.value = text === undefined ? verdict : text;
  cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
  cell.font = { bold: true, size: 10, color: { argb: ink } };
  cell.alignment = { vertical: 'middle', horizontal: 'center' };
  cell.border = BORDER;
}

function zebra(ws, firstDataRow, lastRow, lastCol) {
  for (let r = firstDataRow; r <= lastRow; r++) {
    if ((r - firstDataRow) % 2 === 0) continue;
    for (let c = 1; c <= lastCol; c++) {
      const cell = ws.getCell(r, c);
      if (!cell.fill || cell.fill.type !== 'pattern') {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C.zebra } };
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Step naming
 * ------------------------------------------------------------------ */
function shortStepName(key) {
  if (key === 'load-before-consent') return 'page load (before consent)';
  if (key.indexOf('after-') === 0) return 'after consent';
  if (key === 'internal-link-click') return 'internal link click';
  const m = /^internal-search-(\d+)$/.exec(key);
  if (m) return 'internal search ' + m[1];
  return key;
}

function expectLabel(expectPV) {
  if (expectPV === null || expectPV === undefined) return 'observe';
  return expectPV ? 'expect YES' : 'expect NO';
}

function pvText(st) {
  if (!st) return '';
  if (st.verdict === 'SKIPPED' || st.verdict === 'BLOCKED') return '-';
  const base = st.pvCount > 0 ? 'YES' : 'NO';
  if (st.verdict === 'FAIL') return base + ' (FAIL)';
  if (st.verdict === 'WARN') return base + ' (warn)';
  return base;
}

/* ------------------------------------------------------------------ *
 * Sheet 1 — PV overview
 * ------------------------------------------------------------------ */
function sheetOverview(wb, run) {
  const ws = wb.addWorksheet('PV overview', {
    views: [{ state: 'frozen', xSplit: 3, ySplit: 4 }],
    properties: { defaultRowHeight: 18 },
  });

  const cols = [];
  const seen = new Set();
  for (const site of run.sites) {
    for (const sc of site.scenarios || []) {
      for (const st of sc.steps || []) {
        const id = sc.id + '|' + st.key;
        if (seen.has(id)) continue;
        seen.add(id);
        cols.push({ id, scenario: sc.label, key: st.key, expectPV: st.expectPV });
      }
    }
  }

  const lastCol = 3 + cols.length;
  titleBand(
    ws,
    'Consent → Page View audit',
    'Did the analytics page view fire on each check?   ·   ' +
      run.sites.length + ' site(s)   ·   ' + new Date(run.startedAt).toLocaleString(),
    Math.max(lastCol, 4)
  );
  ws.getRow(3).height = 6;

  const header = ['Site', 'Result', 'Failed'];
  for (const c of cols) header.push(c.scenario + '\n' + shortStepName(c.key) + '  (' + expectLabel(c.expectPV) + ')');
  headerRow(ws, 4, header, 46);

  let r = 5;
  for (const site of run.sites) {
    const s = site.summary || {};
    const byId = new Map();
    for (const sc of site.scenarios || []) {
      for (const st of sc.steps || []) byId.set(sc.id + '|' + st.key, st);
    }

    const row = ws.getRow(r);
    row.height = 20;
    const siteCell = ws.getCell(r, 1);
    siteCell.value = { text: site.url, hyperlink: site.url };
    bodyCell(siteCell, { font: { size: 10, color: { argb: C.accent }, underline: true } });

    verdictCell(ws.getCell(r, 2), s.overall || 'INFO', s.overall || '');
    const failCell = ws.getCell(r, 3);
    failCell.value = s.fail || 0;
    bodyCell(failCell, {
      alignment: { horizontal: 'center', vertical: 'middle' },
      font: { size: 10, bold: !!s.fail, color: { argb: s.fail ? C.failInk : C.muted } },
    });

    cols.forEach((c, i) => {
      const st = byId.get(c.id);
      const cell = ws.getCell(r, 4 + i);
      if (!st) {
        cell.value = '';
        bodyCell(cell, { fill: C.skipBg });
        return;
      }
      verdictCell(cell, st.verdict, pvText(st));
    });
    r++;
  }

  ws.getColumn(1).width = 42;
  ws.getColumn(2).width = 15;
  ws.getColumn(3).width = 9;
  cols.forEach((c, i) => {
    ws.getColumn(4 + i).width = 17;
  });

  if (run.sites.length) {
    ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4 + run.sites.length, column: lastCol } };
  }

  r++;
  const legend = [
    'YES = a page view fired on that check.   NO = none fired.   -  = the check could not run.',
    '(FAIL) marks a cell that contradicts the expectation in its column heading. (warn) needs a human look.',
    'Adobe rule applied: a /b/ss/ hit without a "pe" parameter is a page view; pe=lnk_* is a link event and is not counted.',
  ];
  for (const line of legend) {
    ws.mergeCells(r, 1, r, Math.max(lastCol, 4));
    const cell = ws.getCell(r, 1);
    cell.value = line;
    cell.font = { size: 9, color: { argb: C.muted }, italic: true };
    cell.alignment = { vertical: 'middle', indent: 1 };
    r++;
  }
  return ws;
}

/* ------------------------------------------------------------------ *
 * Sheet 2 — Evidence, with the screenshots embedded
 * ------------------------------------------------------------------ */
async function sheetEvidence(wb, run, outRoot) {
  const ws = wb.addWorksheet('Evidence', {
    views: [{ state: 'frozen', ySplit: 4 }],
  });

  const ratio = (() => {
    const m = /^(\d+)x(\d+)$/.exec((run.options && run.options.viewport) || '');
    return m ? Number(m[2]) / Number(m[1]) : 900 / 1440;
  })();
  const IMG_W = 560;
  const IMG_H = Math.round(IMG_W * ratio);

  titleBand(
    ws,
    'Evidence — one screenshot per check',
    'Each image carries the scenario, step, exact URL, page views seen and verdict, stamped at capture time.',
    6
  );
  ws.getRow(3).height = 6;
  headerRow(ws, 4, ['Site', 'Scenario', 'Step', 'Expected', 'Page views', 'Screenshot'], 30);

  ws.getColumn(1).width = 30;
  ws.getColumn(2).width = 20;
  ws.getColumn(3).width = 30;
  ws.getColumn(4).width = 16;
  ws.getColumn(5).width = 12;
  ws.getColumn(6).width = Math.round(IMG_W / 7) + 2;

  let r = 5;
  let embedded = 0;
  for (const site of run.sites) {
    for (const sc of site.scenarios || []) {
      for (const st of sc.steps || []) {
        const rel = st.screenshotJpg || st.screenshot;
        const abs = rel ? path.join(outRoot, rel.split('/').join(path.sep)) : null;
        const hasImg = abs && fs.existsSync(abs);

        ws.getRow(r).height = hasImg ? Math.round(IMG_H * 0.75) + 6 : 34;

        const c1 = ws.getCell(r, 1);
        c1.value = site.url;
        bodyCell(c1, { font: { size: 9, color: { argb: C.muted } } });

        const c2 = ws.getCell(r, 2);
        c2.value = sc.label;
        bodyCell(c2, { font: { size: 10, bold: true } });

        const c3 = ws.getCell(r, 3);
        c3.value = st.title + (st.url ? '\n' + st.url : '');
        bodyCell(c3, { font: { size: 9 } });

        const c4 = ws.getCell(r, 4);
        c4.value = expectLabel(st.expectPV).replace('expect ', 'page view ');
        bodyCell(c4, { font: { size: 9, color: { argb: C.muted } }, alignment: { vertical: 'middle' } });

        verdictCell(ws.getCell(r, 5), st.verdict, (st.pvCount || 0) + ' · ' + st.verdict);

        const c6 = ws.getCell(r, 6);
        bodyCell(c6);
        if (hasImg) {
          try {
            const id = wb.addImage({
              filename: abs,
              extension: /\.jpe?g$/i.test(abs) ? 'jpeg' : 'png',
            });
            ws.addImage(id, {
              tl: { col: 5.1, row: r - 1 + 0.08 },
              ext: { width: IMG_W, height: IMG_H },
              editAs: 'oneCell',
            });
            embedded++;
          } catch (e) {
            c6.value = 'screenshot could not be embedded';
          }
        } else {
          c6.value = rel ? 'screenshot file not found' : 'no screenshot for this step';
          c6.font = { size: 9, color: { argb: C.muted }, italic: true };
        }
        r++;
      }
    }
  }

  if (embedded === 0) {
    ws.mergeCells(r, 1, r, 6);
    const cell = ws.getCell(r, 1);
    cell.value = 'No screenshots were embedded. Run with screenshot embedding enabled to carry the evidence inside this file.';
    cell.font = { size: 9, color: { argb: C.muted }, italic: true };
  }
  return ws;
}

/* ------------------------------------------------------------------ *
 * Generic table sheet
 * ------------------------------------------------------------------ */
function sheetTable(wb, name, title, subtitle, columns, rows, opts) {
  opts = opts || {};
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 4 }] });
  titleBand(ws, title, subtitle, columns.length);
  ws.getRow(3).height = 6;
  headerRow(ws, 4, columns.map((c) => c.header), 30);
  columns.forEach((c, i) => {
    ws.getColumn(i + 1).width = c.width || 20;
  });

  let r = 5;
  for (const row of rows) {
    ws.getRow(r).height = opts.rowHeight || 18;
    columns.forEach((c, i) => {
      const cell = ws.getCell(r, i + 1);
      const v = row[i];
      if (c.verdict && v) {
        verdictCell(cell, String(v).toUpperCase(), String(v));
      } else {
        cell.value = v === undefined || v === null ? '' : v;
        bodyCell(cell, {
          font: { size: 9, color: { argb: c.muted ? C.muted : C.ink } },
          fill: c.flagWhen && c.flagWhen(row) ? C.failBg : undefined,
        });
      }
    });
    r++;
  }
  zebra(ws, 5, r - 1, columns.length);
  if (rows.length) {
    ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: columns.length } };
  }
  return ws;
}

/* ------------------------------------------------------------------ *
 * Build the workbook
 * ------------------------------------------------------------------ */
async function writeWorkbook(run, file, outRoot) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'consent-pv-audit';
  wb.created = new Date();

  sheetOverview(wb, run);
  await sheetEvidence(wb, run, outRoot);

  /* --- Site summary --- */
  sheetTable(
    wb,
    'Site summary',
    'Site summary',
    'One row per site, with the headline result and what failed.',
    [
      { header: 'Site', width: 40 },
      { header: 'CMP detected', width: 18 },
      { header: 'Result', width: 15, verdict: true },
      { header: 'Pass', width: 8 },
      { header: 'Fail', width: 8 },
      { header: 'Warn', width: 8 },
      { header: 'Skipped', width: 9 },
      { header: 'Blocked', width: 9 },
      { header: 'Fires page view before any consent choice', width: 26 },
      { header: 'Page view fires under Accept All (control)', width: 28 },
      { header: 'Key failures', width: 60 },
      { header: 'Duration (s)', width: 12 },
    ],
    run.sites.map((site) => {
      const s = site.summary || {};
      return [
        site.url,
        s.cmp || '',
        s.overall || '',
        s.pass || 0,
        s.fail || 0,
        s.warn || 0,
        s.skipped || 0,
        s.blocked || 0,
        s.firesPageViewBeforeConsent ? 'YES - breach' : 'no',
        s.controlPageViewSeenOnAccept === null || s.controlPageViewSeenOnAccept === undefined
          ? 'not tested'
          : s.controlPageViewSeenOnAccept ? 'yes' : 'NO',
        (s.failures || []).join('  |  '),
        Math.round((site.durationMs || 0) / 1000),
      ];
    }),
    { rowHeight: 20 }
  );

  /* --- All steps --- */
  const stepRows = [];
  for (const site of run.sites) {
    for (const sc of site.scenarios || []) {
      for (const st of sc.steps || []) {
        stepRows.push([
          site.url,
          sc.label,
          st.title,
          st.url,
          expectLabel(st.expectPV),
          st.pvCount,
          st.undecodedCount || 0,
          st.verdict,
          (st.pageViews || []).map((p) => p.summary).join('  |  '),
          (st.beacons || []).map((b) => b.summary).join('  |  '),
          (st.notes || []).join('  |  '),
          st.screenshot || '',
        ]);
      }
    }
  }
  sheetTable(
    wb,
    'All steps',
    'Every check in order',
    'The full detail behind the overview, including the beacons seen at each step.',
    [
      { header: 'Site', width: 30, muted: true },
      { header: 'Scenario', width: 20 },
      { header: 'Step', width: 38 },
      { header: 'URL at this step', width: 46, muted: true },
      { header: 'Expectation', width: 14 },
      { header: 'Page views', width: 11 },
      { header: 'Undecoded', width: 11 },
      { header: 'Verdict', width: 12, verdict: true },
      { header: 'Page view beacons', width: 60, muted: true },
      { header: 'All tracker beacons', width: 70, muted: true },
      { header: 'Notes', width: 70, muted: true },
      { header: 'Screenshot file', width: 46, muted: true },
    ],
    stepRows,
    { rowHeight: 30 }
  );

  /* --- Consent verification --- */
  const verifyRows = [];
  for (const site of run.sites) {
    for (const sc of site.scenarios || []) {
      const c = sc.consent || {};
      const v = c.verification;
      if (v && Array.isArray(v.rows)) {
        for (const row of v.rows) {
          verifyRows.push([
            site.url,
            sc.label,
            c.adapter || '',
            c.method || '',
            row.id,
            row.name || '',
            row.want ? 'ON' : 'OFF',
            row.got ? 'ON' : 'OFF',
            row.cookie === null || row.cookie === undefined ? '' : row.cookie ? 'ON' : 'OFF',
            row.critical ? 'decisive' : 'advisory',
            row.alwaysActive ? 'always active' : row.ok ? 'ok' : row.notSettable ? 'not settable' : 'MISMATCH',
          ]);
        }
      } else {
        verifyRows.push([
          site.url, sc.label, c.adapter || '', c.method || '', '', '', '', '', '', '',
          c.consentRecordChanged === false ? 'NOT VERIFIED, record unchanged' : 'not available',
        ]);
      }
    }
  }
  sheetTable(
    wb,
    'Consent verification',
    'Consent verification',
    'Proof that each consent choice actually landed, category by category.',
    [
      { header: 'Site', width: 30, muted: true },
      { header: 'Scenario', width: 20 },
      { header: 'Applied by', width: 16 },
      { header: 'Method', width: 50, muted: true },
      { header: 'Group', width: 10 },
      { header: 'Group name', width: 30 },
      { header: 'Requested', width: 11 },
      { header: 'Active', width: 10 },
      { header: 'Cookie', width: 10 },
      { header: 'Weight', width: 11 },
      { header: 'Result', width: 20, flagWhen: (row) => row[10] === 'MISMATCH' },
    ],
    verifyRows,
    { rowHeight: 18 }
  );

  /* --- Tag gating --- */
  const gateRows = [];
  for (const site of run.sites) {
    for (const sc of site.scenarios || []) {
      const list = Array.isArray(sc.scriptGating) ? sc.scriptGating : (sc.scriptGating && sc.scriptGating.scripts) || [];
      for (const g of list) {
        gateRows.push([
          site.url,
          sc.label,
          g.vendor,
          g.gated ? 'gated' : g.otIgnored ? 'ot-ignored' : 'NOT GATED',
          g.categories || '',
          g.type || '',
          g.src || '',
        ]);
      }
    }
  }
  sheetTable(
    wb,
    'Tag gating',
    'Tag gating',
    'Which analytics tags the consent platform can actually hold back.',
    [
      { header: 'Site', width: 30, muted: true },
      { header: 'Scenario', width: 20 },
      { header: 'Vendor', width: 26 },
      { header: 'Consent control', width: 16, flagWhen: (row) => row[3] === 'NOT GATED' },
      { header: 'Category', width: 14 },
      { header: 'script type', width: 14 },
      { header: 'Source', width: 70, muted: true },
    ],
    gateRows.length ? gateRows : [['', '', 'no analytics script tag identified in the markup', '', '', '', '']],
    { rowHeight: 18 }
  );

  await wb.xlsx.writeFile(file);
  return file;
}

module.exports = { writeWorkbook };
