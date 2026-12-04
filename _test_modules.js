'use strict';

// ---------------------------------------------------------------------------
// _test_modules.js — deterministic tests for the Procurement and PFEP modules.
//
// Covers ingest of the bundled samples, every procurement scoring rule,
// severity bands, supplier rollups and concentration, and every PFEP check.
// ---------------------------------------------------------------------------

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ingestPOCsv, parseDate, safeNumber } = require('./server/lib/procurement/procurementIngest');
const { analyzeRows: analyzePOs, deriveSupplierRollups } = require('./server/lib/procurement/procurementAnalyzer');
const { THRESHOLDS, scoreRow, isoDateDiff } = require('./server/lib/procurement/procurementRules');
const { ingestPFEPCsv } = require('./server/lib/pfep/pfepIngest');
const { analyzeRegister } = require('./server/lib/pfep/pfepAnalyzer');

let passed = 0;
let failed = 0;
const queue = [];

// Tests and section headers run in declaration order, one at a time.
function test(name, fn) { queue.push({ name, fn }); }
function section(title) { queue.push({ title }); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opscopilot-modules-'));
function writeCsv(name, text) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, text);
  return file;
}
const ingestPO = file => new Promise(resolve => ingestPOCsv(file, resolve));

const TODAY = '2026-06-15';
const ctx = { today: TODAY };
const line = overrides => ({
  po_number: 'PO-1', line_number: '1', supplier: 'Acme', item_code: 'P-1',
  quantity_ordered: 10, quantity_received: 0, unit_price: 10, line_amount: 100,
  order_date: '2026-05-01', requested_date: '2026-07-30', confirmed_date: '2026-07-30',
  actual_date: null, delivery_status: 'pending', ...overrides,
});

async function run() {
  section('[M1] Procurement ingest');

  test('bundled sample PO file ingests with no blocking errors', async () => {
    const result = await ingestPO(path.join(__dirname, 'public', 'sample-po.csv'));
    assert.equal(result.rows.length, 16);
    assert.equal(result.errors.length, 0);
    assert.ok(result.rows.every(row => row.po_number && row.supplier));
  });

  test('missing required PO columns fail with a schema error', async () => {
    const result = await ingestPO(writeCsv('bad-po.csv', 'Foo,Bar\n1,2\n'));
    assert.equal(result.ok, false);
    assert.equal(result.rows.length, 0);
    assert.ok(result.errors.length > 0);
  });

  test('parseDate accepts ISO and US dates and rejects impossible dates', () => {
    assert.equal(parseDate('2026-04-15').value, '2026-04-15');
    assert.equal(parseDate('04/15/2026').value, '2026-04-15');
    assert.equal(parseDate('2026-02-30')?.value ?? null, null);
    assert.equal(parseDate('')?.value ?? null, null);
  });

  test('safeNumber strips currency and thousands separators', () => {
    assert.equal(safeNumber('$12,500.00'), 12500);
    assert.ok(Number.isNaN(safeNumber('N/A')) || safeNumber('N/A') === null);
  });

  section('[M2] Procurement scoring rules');

  test('past_due fires on overdue lines', () => {
    assert.ok(scoreRow(line({ delivery_status: 'overdue', confirmed_date: '2026-06-01' }), ctx).applied_rules.includes('past_due'));
  });

  test('past_due fires on partial lines whose confirmed date has passed', () => {
    const scored = scoreRow(line({ delivery_status: 'partial', confirmed_date: '2026-06-10' }), ctx);
    assert.ok(scored.applied_rules.includes('past_due'));
  });

  test('promise_after_need fires when the confirmed date is later than the need date', () => {
    const scored = scoreRow(line({ requested_date: '2026-07-01', confirmed_date: '2026-07-20' }), ctx);
    assert.ok(scored.applied_rules.includes('promise_after_need'));
  });

  test('due_soon fires inside the window and not outside it', () => {
    const inside = isoDateDiff(TODAY, '2026-06-20') <= THRESHOLDS.DUE_SOON_DAYS;
    assert.ok(inside);
    assert.ok(scoreRow(line({ requested_date: '2026-06-20', confirmed_date: '2026-06-20' }), ctx).applied_rules.includes('due_soon'));
    assert.ok(!scoreRow(line(), ctx).applied_rules.includes('due_soon'));
  });

  test('no_promise_date fires when both dates are missing', () => {
    const scored = scoreRow(line({ requested_date: null, confirmed_date: null }), ctx);
    assert.ok(scored.applied_rules.includes('no_promise_date'));
  });

  test('large_dollar_exposure fires at the threshold', () => {
    const scored = scoreRow(line({ line_amount: THRESHOLDS.LARGE_DOLLAR_THRESHOLD }), ctx);
    assert.ok(scored.applied_rules.includes('large_dollar_exposure'));
  });

  test('severity bands follow the score thresholds', () => {
    const high = scoreRow(line({ delivery_status: 'overdue', confirmed_date: '2026-06-01', line_amount: 50_000 }), ctx);
    assert.equal(high.severity, 'High');
    assert.ok(high.score >= THRESHOLDS.SCORE_HIGH);
    const medium = scoreRow(line({ requested_date: '2026-06-20', confirmed_date: '2026-06-20' }), ctx);
    assert.equal(medium.severity, 'Medium');
    assert.equal(scoreRow(line(), ctx).severity, 'Low');
  });

  section('[M3] Procurement analysis');

  test('analyzeRows returns lines, rollups, insights, actions and a summary', async () => {
    const result = await ingestPO(path.join(__dirname, 'public', 'sample-po.csv'));
    const analysis = analyzePOs(result.rows);
    assert.equal(analysis.lines.length, result.rows.length);
    assert.ok(analysis.supplierRollups.length > 0);
    assert.ok(Array.isArray(analysis.insights));
    assert.ok(Array.isArray(analysis.actionCandidates));
    assert.equal(analysis.summary.total_lines ?? analysis.lines.length, analysis.lines.length);
  });

  test('due-soon lines are counted in the summary with the window used', () => {
    const today = new Date().toISOString().slice(0, 10);
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const analysis = analyzePOs([line({ requested_date: soon, confirmed_date: soon, order_date: today })]);
    assert.equal(analysis.summary.due_soon_lines, 1);
    assert.equal(analysis.summary.due_soon_days, THRESHOLDS.DUE_SOON_DAYS);
  });

  test('analyzeRows on an empty set returns an empty result', () => {
    const analysis = analyzePOs([]);
    assert.deepEqual(analysis.lines, []);
    assert.deepEqual(analysis.supplierRollups, []);
  });

  test('supplier rollups total spend by supplier and flag concentration', () => {
    const lines = [
      { ...line({ supplier: 'Big', line_amount: 900 }), severity: 'Low', applied_rules: [], risk_flags: [] },
      { ...line({ supplier: 'Small', line_amount: 100 }), severity: 'Low', applied_rules: [], risk_flags: [] },
    ];
    const rollups = deriveSupplierRollups(lines, TODAY);
    const big = rollups.find(r => r.supplier === 'Big');
    const small = rollups.find(r => r.supplier === 'Small');
    assert.equal(big.total_spend, 900);
    assert.equal(Math.round(big.spend_share_pct), 90);
    assert.ok(big.risk_flags.includes('concentration_risk'));
    assert.ok(!small.risk_flags.includes('concentration_risk'));
  });

  section('[P1] PFEP ingest and register checks');

  test('bundled sample PFEP file ingests with no blocking errors', async () => {
    const result = await ingestPFEPCsv(path.join(__dirname, 'public', 'sample-pfep.csv'));
    assert.equal(result.rows.length, 12);
    assert.equal(result.errors.length, 0);
    const first = result.rows.find(row => row.part_number === 'MFG-1001-BRKT');
    assert.equal(first.min_qty, 100);
    assert.equal(first.max_qty, 500);
    assert.equal(first.unit_cost, 12.5);
    assert.equal(first.abc_class, 'A');
  });

  const part = overrides => ({
    part_number: 'P-1', supplier: 'Acme', secondary_supplier: 'Backup', abc_class: 'B',
    lead_time_days: 14, min_qty: 100, max_qty: 400, reorder_point: 150, pack_multiple: 50, ...overrides,
  });
  const alertTypes = rows => analyzeRegister(rows).alerts.map(alert => alert.alert_type);

  test('a clean part produces no alerts', () => {
    assert.deepEqual(alertTypes([part()]), []);
  });

  test('missing supplier and lead time are data gaps', () => {
    const types = alertTypes([part({ supplier: null, lead_time_days: null })]);
    assert.ok(types.includes('data_gap_supplier'));
    assert.ok(types.includes('data_gap_lead_time'));
  });

  test('inverted min/max, reorder at max, and pack misalignment are flagged', () => {
    assert.ok(alertTypes([part({ min_qty: 500, max_qty: 400 })]).length > 0);
    assert.ok(alertTypes([part({ reorder_point: 400 })]).includes('reorder_above_max'));
    assert.ok(alertTypes([part({ min_qty: 120 })]).includes('pack_multiple_mismatch'));
  });

  test('single-source A-class parts are flagged', () => {
    assert.ok(alertTypes([part({ abc_class: 'A', secondary_supplier: null })]).includes('no_secondary_supplier'));
  });

  test('alerts sort High before Medium and the summary counts classes', () => {
    const { alerts, summary } = analyzeRegister([
      part({ part_number: 'A1', abc_class: 'A', secondary_supplier: null }),
      part({ part_number: 'C1', abc_class: 'C', supplier: null }),
    ]);
    assert.equal(alerts[0].severity, 'High');
    assert.equal(summary.a_class_count, 1);
    assert.equal(summary.c_class_count, 1);
    assert.equal(summary.missing_supplier, 1);
  });

  for (const item of queue) {
    if (item.title) { console.log('\n' + item.title); continue; }
    try {
      await item.fn();
      passed++;
      console.log('  \u2713  ' + item.name);
    } catch (error) {
      failed++;
      console.log('  \u2717  ' + item.name + '\n       ' + error.message);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed + failed} module tests: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

run();
