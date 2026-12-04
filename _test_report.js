'use strict';

// ---------------------------------------------------------------------------
// _test_report.js — the client report agrees with the saved run exactly and
// its narrative states the same figures.
// ---------------------------------------------------------------------------

const assert = require('node:assert/strict');
const { analyzeRows } = require('./analyzer');
const { compareRuns } = require('./comparator');
const { buildReport } = require('./server/lib/report');
const { buildPartView } = require('./server/lib/partView');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓  ' + name);
  } catch (error) {
    failed++;
    console.log('  ✗  ' + name + '\n       ' + error.message);
  }
}

const mapping = { part_number: 'part_number', on_hand: 'on_hand', daily_usage: 'daily_usage', lead_time: 'lead_time', unit_cost: 'unit_cost' };
function savedRun(rows, id, uploadedAt) {
  const result = analyzeRows(rows, { mapping, aliases: {}, asOf: Date.parse(uploadedAt) });
  return {
    id, client_id: 'c1', file_name: id + '.csv', uploaded_at: uploadedAt, part_count: result.summary.total, module_key: 'inventory',
    results_json: result.results,
    summary_json: {
      counts: result.summary, thresholds: result.thresholds, thresholdSet: result.thresholdSet, analyzedAt: result.analyzedAt,
      ruleVersion: result.ruleVersion, usagePeriodDays: 1, leadTimeUnit: 'calendar_days', columnMapping: mapping, duplicateCount: 0,
    },
  };
}
const client = { id: 'c1', name: 'Acme Toledo', code: 'ACME', branding: { accent: '#1D4ED8', preparedFor: 'Plant manager' } };
const rows = [
  { part_number: 'D', on_hand: '1000', daily_usage: '10', lead_time: '10', unit_cost: '2' },   // dead stock, excess $1,600
  { part_number: 'N', on_hand: '50', daily_usage: '0', lead_time: '30', unit_cost: '4' },      // no movement $200
  { part_number: 'S', on_hand: '50', daily_usage: '10', lead_time: '20', unit_cost: '1' },     // urgent, shortage $150
  { part_number: 'U', on_hand: '5', daily_usage: '1', lead_time: '30', unit_cost: '' },        // urgent, no cost
  { part_number: 'H', on_hand: '15', daily_usage: '1', lead_time: '10', unit_cost: '3' },      // healthy; total value 2000+200+50+45 = $2,295
];
const current = savedRun(rows, 'december', '2026-12-01T00:00:00Z');

console.log('\n[R1] Figures');

test('headline figures equal the saved run summary exactly', () => {
  const report = buildReport({ client, run: current });
  const s = current.summary_json.counts;
  assert.equal(report.headline.total_value, s.total_value);
  assert.equal(report.headline.opportunity_value, s.opportunity_value);
  assert.equal(report.headline.excess_value, s.excess_value);
  assert.equal(report.headline.no_movement_value, s.no_movement_value);
  assert.equal(report.headline.urgent, 2);
  assert.equal(report.headline.opportunity_value, 1800);
  assert.equal(report.meta.accent, '#1D4ED8');
  assert.equal(report.meta.prepared_for, 'Plant manager');
});

test('top exceptions are ranked by value at risk and exclude healthy rows', () => {
  const report = buildReport({ client, run: current });
  assert.deepEqual(report.topExceptions.map(row => row.part_number), ['D', 'N', 'S']);
  assert.deepEqual(report.unpricedShortages.map(row => row.part_number), ['U']);
});

test('value by status uses the measure that matches each status', () => {
  const report = buildReport({ client, run: current });
  const by = Object.fromEntries(report.valueByStatus.map(item => [item.status, item]));
  assert.equal(by['Potential Dead Stock'].value, 1600);
  assert.equal(by['Potential Dead Stock'].measure, 'excess_value');
  assert.equal(by['No Movement'].value, 200);
  assert.equal(by['Urgent Stockout Risk'].value, 150);
});

console.log('\n[R2] Narrative');

test('narrative states the same dollar figures as the headline', () => {
  const report = buildReport({ client, run: current });
  const text = report.narrative.join(' ');
  assert.match(text, /Acme Toledo carries \$2,295 of inventory/);
  assert.match(text, /working-capital opportunity is \$1,800: \$1,600 of stock above the 2× lead-time target and \$200 with no recorded usage/);
  assert.match(text, /2 parts are at urgent stockout risk/);
});

test('narrative without costs says dollars are unavailable', () => {
  const unpriced = savedRun(rows.map(row => ({ ...row, unit_cost: '' })), 'nocost', '2026-12-01T00:00:00Z');
  const report = buildReport({ client, run: unpriced });
  assert.equal(report.headline.priced, false);
  assert.match(report.narrative[0], /no unit costs/);
});

test('comparison and part view add their sentences', () => {
  const prior = savedRun(rows.map(row => row.part_number === 'D' ? { ...row, on_hand: '2000' } : row), 'november', '2026-11-01T00:00:00Z');
  const comparison = Object.assign(compareRuns(current.results_json, prior.results_json),
    { priorFileName: 'november.csv', priorUploadedAt: prior.uploaded_at });
  // Excess on D fell from (2000 − 200) x $2 = $3,600 to $1,600: opportunity down $2,000.
  assert.equal(comparison.valueChange.change.opportunity_value, -2000);
  const view = buildPartView({
    inventoryRows: current.results_json, inventoryAsOf: '2026-12-01',
    poLines: [{ po_number: 'PO-1', item_code: 'S', quantity_ordered: 200, quantity_received: 0, confirmed_date: '2026-12-05', delivery_status: 'pending' }],
    pfepParts: [{ part_number: 'D', min_qty: 10, max_qty: 500 }],
  });
  const report = buildReport({ client, run: current, comparison,
    partView: { ...view, procurementRun: { file_name: 'po.csv' }, pfep: { parts: 1 } } });
  const text = report.narrative.join(' ');
  assert.match(text, /The working-capital opportunity fell by \$2,000/);
  assert.match(text, /Counting open POs due inside the lead time, 1 shortage remains: 1 is covered by open orders/);
  assert.match(text, /0 parts are below min, 0 below the reorder point and 1 above max \(\$1,000 of stock above max\)/);
  assert.equal(report.comparison.value_change.current.opportunity_value, 1800);
});

console.log('\n[R3] Methodology');

test('methodology records thresholds, usage basis and cost sources', () => {
  const report = buildReport({ client, run: current });
  assert.equal(report.methodology.ratios.excess_ratio, 2);
  assert.equal(report.methodology.rule_version, 'inventory-3');
  assert.deepEqual(report.methodology.cost_sources, { file: 4, derived: 0, pfep: 0, missing: 1 });
  assert.ok(report.methodology.notes.some(note => /Excess dollars count only the stock above/.test(note)));
});

console.log(`\n${passed + failed} report tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
