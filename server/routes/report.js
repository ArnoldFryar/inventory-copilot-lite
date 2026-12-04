'use strict';

// ---------------------------------------------------------------------------
// report routes — the client deliverable.
//
// GET /report            — print-ready report page (Save as PDF from the browser)
// GET /api/report        — report data for the active client          (Pro)
// GET /api/report.xlsx   — summary, exceptions, all rows, part view and
//                          methodology as one workbook                  (Pro)
//   ?run=<id>  saved inventory run (default: the client's latest)
// ---------------------------------------------------------------------------

const path = require('path');
const express = require('express');
const ExcelJS = require('exceljs');
const rateLimit = require('express-rate-limit');
const requireAuth = require('../middleware/requireAuth');
const { supabaseAdmin } = require('../../supabaseClient');
const { getPlanForUser } = require('../../plans');
const { withClient, isUuid } = require('../lib/clients');
const { comparisonFor } = require('../controllers/runController');
const { partViewFor } = require('./parts');
const { buildReport, STATUS_LABELS } = require('../lib/report');

const router = express.Router();
const RUN_COLUMNS = 'id, client_id, file_name, uploaded_at, part_count, summary_json, results_json, plan_at_upload, source_type, module_key';

async function loadInventoryRun(userId, clientId, id) {
  let query = supabaseAdmin.from('analysis_runs').select(RUN_COLUMNS)
    .eq('user_id', userId).eq('client_id', clientId).eq('module_key', 'inventory');
  if (id) query = query.eq('id', id);
  const { data, error } = await query.order('uploaded_at', { ascending: false }).limit(1);
  if (error) throw new Error('Failed reading saved runs.');
  return data?.[0] || null;
}

// Shared by the JSON and workbook endpoints. Returns { report, run } or { status, error }.
async function reportFor(req) {
  const plan = await getPlanForUser(req.user.id, supabaseAdmin);
  if (!plan.savedHistory) return { status: 403, error: 'Client reports are a Pro plan feature.' };
  if (req.query.run && !isUuid(req.query.run)) return { status: 400, error: 'Choose a valid saved run.' };
  const run = await loadInventoryRun(req.user.id, req.client.id, req.query.run);
  if (!run) return { status: 404, error: 'Save an inventory run for this client to build a report.' };
  const view = await partViewFor(req.user.id, req.client, { inventoryRun: run.id });
  const comparison = await comparisonFor(req.user.id, run);
  const report = buildReport({
    client: req.client, run, partView: view.error ? null : view, comparison,
    preparedBy: req.user.email || '', generatedAt: new Date().toISOString(),
  });
  return { report, run, view: view.error ? null : view };
}

const handle = fn => async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try { await fn(req, res); } catch (err) { next(err); }
};

router.get('/report', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', '..', 'public', 'report.html'));
});

router.get('/api/report', requireAuth, withClient(), handle(async (req, res) => {
  const result = await reportFor(req);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result.report);
}));

const xlsxLimiter = rateLimit({ windowMs: 60_000, limit: 10, keyGenerator: req => req.user.id, standardHeaders: true, legacyHeaders: false });

router.get('/api/report.xlsx', requireAuth, xlsxLimiter, withClient(), handle(async (req, res) => {
  const result = await reportFor(req);
  if (result.error) return res.status(result.status).json({ error: result.error });
  const { report, run, view } = result;
  const filename = `${report.meta.client.code}-inventory-review-${String(report.meta.run.analyzed_at).slice(0, 10)}.xlsx`
    .replace(/[^A-Za-z0-9._-]/g, '-');
  res.attachment(filename);
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res });
  const bold = { font: { bold: true } };
  const usd = '"$"#,##0';

  const summary = workbook.addWorksheet('Summary');
  summary.columns = [{ width: 34 }, { width: 22 }];
  [
    ['Client', report.meta.client.name], ['Prepared for', report.meta.prepared_for], ['Prepared by', report.meta.prepared_by],
    ['Source file', report.meta.run.file_name], ['Analyzed', report.meta.run.analyzed_at], ['Rows', report.meta.run.rows], [],
    ['Inventory value', report.headline.total_value], ['Working-capital opportunity', report.headline.opportunity_value],
    ['Excess above target', report.headline.excess_value], ['No movement', report.headline.no_movement_value],
    ['Rows with a unit cost', report.headline.value_coverage],
    ['Urgent stockout risk (parts)', report.headline.urgent], ['Below lead time (parts)', report.headline.below_lead_time],
    ['Shortages after open POs', report.headline.shortage_net], [],
  ].forEach(row => {
    const added = summary.addRow(row);
    if (/value|opportunity|target|movement$/i.test(row[0] || '') && typeof row[1] === 'number') added.getCell(2).numFmt = usd;
    if (row[0] === 'Rows with a unit cost') added.getCell(2).numFmt = '0%';
    added.commit();
  });
  summary.addRow(['Findings']).commit();
  report.narrative.forEach(line => summary.addRow([line]).commit());
  summary.commit();

  const top = workbook.addWorksheet('Top exceptions');
  top.columns = ['Part', 'Site', 'Description', 'ABC', 'Status', 'On hand', 'Coverage (days)', 'Lead time (days)', 'Value at risk', 'Recommended action']
    .map(header => ({ header, width: header === 'Recommended action' || header === 'Description' ? 44 : 16 }));
  top.getRow(1).font = bold.font;
  report.topExceptions.forEach(row => {
    const added = top.addRow([String(row.part_number), row.site, row.description, row.abc_class, row.status_label, row.on_hand,
      row.coverage, row.lead_time, row.value_at_risk, row.recommended_action]);
    added.getCell(9).numFmt = usd;
    added.commit();
  });
  top.commit();

  const all = workbook.addWorksheet('All rows');
  const fields = ['part_number', 'site', 'description', 'supplier', 'abc_class', 'status', 'severity', 'on_hand', 'daily_usage',
    'lead_time', 'coverage_raw', 'lead_time_gap', 'unit_cost', 'cost_source', 'value', 'excess_qty', 'excess_value',
    'shortage_value', 'value_at_risk', 'last_issue_date', 'aging_bucket', 'reason', 'recommended_action', 'source_row'];
  all.addRow(fields).commit();
  for (const row of run.results_json || []) {
    all.addRow(fields.map(field => field === 'part_number' ? String(row.part_number)
      : field === 'status' ? (STATUS_LABELS[row.status] || row.status) : (row[field] ?? ''))).commit();
  }
  all.commit();

  if (view) {
    const parts = workbook.addWorksheet('Part view');
    const headers = ['Part', 'Site', 'On hand', 'On-hand status', 'Coverage (days)', 'After open POs', 'Coverage after POs (days)',
      'Open PO qty in lead time', 'Late PO lines', 'Min', 'Max', 'Reorder point', 'PFEP status', 'Value above max', 'Drift'];
    parts.addRow(headers).commit();
    for (const part of view.parts) {
      parts.addRow([String(part.part_number), part.site, part.on_hand, STATUS_LABELS[part.gross_status] || part.gross_status,
        part.gross_coverage, STATUS_LABELS[part.net_status] || part.net_status, part.net_coverage, part.open_qty_in_window,
        part.late_dependencies, part.min_qty, part.max_qty, part.reorder_point, part.compliance, part.value_above_max,
        part.drift.map(item => item.message).join('; ')]).commit();
    }
    parts.commit();
  }

  const method = workbook.addWorksheet('Methodology');
  method.columns = [{ width: 36 }, { width: 70 }];
  const m = report.methodology;
  [
    ['Rule version', m.rule_version],
    ['Critical ratio (share of lead time)', m.ratios.critical_ratio], ['Urgent ratio (share of lead time)', m.ratios.urgent_ratio],
    ['Excess ratio (multiple of lead time)', m.ratios.excess_ratio], ['Dead stock ratio (multiple of lead time)', m.ratios.dead_stock_ratio],
    ['Class overrides', JSON.stringify(m.class_overrides)], ['ABC shares', m.abc_shares ? `A ${m.abc_shares.a_share}, B ${m.abc_shares.b_share}` : ''],
    ['Usage period (calendar days)', m.usage_period_days], ['Lead time input unit', m.lead_time_unit],
    ['Cost sources', m.cost_sources ? Object.entries(m.cost_sources).map(([key, value]) => `${key}: ${value}`).join(', ') : ''],
    ['Part matching', m.part_match || ''],
    ...Object.entries(m.column_mapping).map(([field, column]) => ['Column: ' + field, column]),
    [],
    ...m.notes.map(note => ['Note', note]),
  ].forEach(row => method.addRow(row).commit());
  method.commit();
  await workbook.commit();
}));

module.exports = router;
