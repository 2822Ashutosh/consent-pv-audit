'use strict';
/**
 * PDF export.
 *
 * The HTML report is already the full picture, so the PDF is simply that document
 * printed by the same Chromium the audit runs in — screenshots, verdicts and all.
 * No second renderer to keep in sync.
 */

const fs = require('fs');
const path = require('path');
const playwright = require('playwright');

async function writePdf(htmlFile, pdfFile, meta) {
  if (!fs.existsSync(htmlFile)) throw new Error('report HTML not found: ' + htmlFile);

  const browser = await playwright.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 1600 } });
    const url = 'file://' + path.resolve(htmlFile).split(path.sep).join('/');

    // networkidle so every embedded screenshot has actually decoded before printing.
    await page.goto(url, { waitUntil: 'networkidle', timeout: 120000 });

    // A collapsed <details> prints collapsed, which would hide the evidence.
    await page
      .evaluate(() => {
        document.querySelectorAll('details').forEach((d) => {
          d.open = true;
        });
      })
      .catch(() => {});

    await page.waitForTimeout(600);
    await page.emulateMedia({ media: 'print' });

    const title = (meta && meta.title) || 'Consent → Page View audit';
    const when = (meta && meta.when) || new Date().toLocaleString();

    await page.pdf({
      path: pdfFile,
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: false,
      margin: { top: '16mm', bottom: '14mm', left: '10mm', right: '10mm' },
      displayHeaderFooter: true,
      headerTemplate:
        '<div style="width:100%;font-size:8px;color:#71717a;padding:0 10mm;' +
        'font-family:Segoe UI,Arial,sans-serif;display:flex;justify-content:space-between">' +
        '<span>' + escapeHtml(title) + '</span><span>' + escapeHtml(when) + '</span></div>',
      footerTemplate:
        '<div style="width:100%;font-size:8px;color:#71717a;padding:0 10mm;' +
        'font-family:Segoe UI,Arial,sans-serif;display:flex;justify-content:space-between">' +
        '<span>consent-pv-audit</span>' +
        '<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>',
    });
    return pdfFile;
  } finally {
    try {
      await browser.close();
    } catch {
      /* already gone */
    }
  }
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

module.exports = { writePdf };
