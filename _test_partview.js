'use strict';

// ---------------------------------------------------------------------------
// _test_partview.js — the joined part view: net coverage with open POs,
// PFEP compliance, parameter drift, staleness and match rates.
// Inventory as of 2026-12-01; every expected figure is worked in comments.
// ---------------------------------------------------------------------------

const assert = require('node:assert/strict');
const { analyzeRows } = require('./analyzer');
const { buildPartView, normalizePart, openQuantity } = require('./server/lib/partView');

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

const AS_OF = '2026-12-01';
// Inventory rows come from the real analyzer so statuses match production.
function inventory(rows) {
  return analyzeRows(rows.map(row => ({ site: '', unit_cost: '', ...row })), {
    mapping: { part_number: 'part_number', on_hand: 'on_hand', daily_usage: 'daily_usage', lead_time: 'lead_time', site: 'site', unit_cost: 'unit_cost', uom: 'uom' },
    aliases: {}, asOf: Date.parse(AS_OF),
  }).results;
}
const po = overrides => ({
  po_number: 'PO-1', line_number: '1', supplier: 'Acme', item_code: 'P-1', plant: null,
  quantity_ordered: 100, quantity_received: 0, requested_date: '2026-12-10', confirmed_date: '2026-12-10',
  delivery_status: 'pending', ...overrides,
});
const view = (rows, extra = {}) => buildPartView({ inventoryRows: inventory(rows), inventoryAsOf: AS_OF, ...extra });
const part = (result, number, site = '') => result.parts.find(p => p.part_number === number && p.site === site);

console.log('\n[J1] Net coverage');

// Base case: 50 on hand, 10/day, 20-day lead time → 5 d coverage = Urgent.
const SHORT = { part_number: 'P-1', on_hand: '50', daily_usage: '10', lead_time: '20' };

test('no open PO leaves net status equal to gross', () => {
  const p = part(view([SHORT]), 'P-1');
  assert.equal(p.gross_status, 'Urgent Stockout Risk');
  assert.equal(p.net_status, 'Urgent Stockout Risk');
  assert.equal(p.covered_by_po, false);
});

test('an open PO due inside the lead time is counted and can clear the shortage', () => {
  // Due 2026-12-10, inside 2026-12-01 + 20 d. Net = (50 + 200) / 10 = 25 d ≥ 20 d → Healthy.
  const p = part(view([SHORT], { poLines: [po({ quantity_ordered: 200 })] }), 'P-1');
  assert.equal(p.open_qty_in_window, 200);
  assert.equal(p.net_coverage, 25);
  assert.equal(p.net_status, 'Healthy');
  assert.equal(p.covered_by_po, true);
  assert.equal(p.po_lines[0].po_number, 'PO-1');
});

test('a PO due after the lead time is listed but not counted', () => {
  const p = part(view([SHORT], { poLines: [po({ confirmed_date: '2027-02-01' })] }), 'P-1');
  assert.equal(p.open_qty_in_window, 0);
  assert.equal(p.open_qty_total, 100);
  assert.equal(p.po_lines_outside[0].reason, 'Due after the lead time');
  assert.equal(p.net_status, 'Urgent Stockout Risk');
});

test('a late open PO is counted and flagged as a late dependency', () => {
  // Confirmed 2026-11-20 is 11 days late; still open, so it counts toward net coverage.
  const result = view([SHORT], { poLines: [po({ confirmed_date: '2026-11-20', delivery_status: 'overdue', quantity_ordered: 200 })] });
  const p = part(result, 'P-1');
  assert.equal(p.late_dependencies, 1);
  assert.equal(p.po_lines[0].days_late, 11);
  assert.equal(result.summary.late_dependencies, 1);
});

test('cancelled lines and fully received lines add nothing; partial receipts add the balance', () => {
  assert.equal(openQuantity(po({ delivery_status: 'cancelled' })), 0);
  assert.equal(openQuantity(po({ quantity_received: 100 })), 0);
  assert.equal(openQuantity(po({ quantity_received: 40, delivery_status: 'partial' })), 60);
  assert.equal(openQuantity(po({ quantity_ordered: null })), null);
  // Partial: 60 open → net (50 + 60) / 10 = 11 d < 20 d, 11/20 = 55% > 50% urgent → Stockout Risk.
  const p = part(view([SHORT], { poLines: [po({ quantity_received: 40, delivery_status: 'partial' })] }), 'P-1');
  assert.equal(p.open_qty_in_window, 60);
  assert.equal(p.net_status, 'Stockout Risk');
});

test('site must match PO plant when both have one', () => {
  const rows = [{ ...SHORT, site: 'East' }, { ...SHORT, site: 'West' }];
  const result = view(rows, { poLines: [po({ plant: 'east', quantity_ordered: 200 })] });
  assert.equal(part(result, 'P-1', 'East').covered_by_po, true);
  assert.equal(part(result, 'P-1', 'West').covered_by_po, false);
});

test('a PO line without a quantity is skipped and reported', () => {
  const result = view([SHORT], { poLines: [po({ quantity_ordered: null })] });
  assert.equal(part(result, 'P-1').open_qty_total, 0);
  assert.ok(result.warnings.some(w => /no ordered quantity/.test(w.message)));
});

console.log('\n[J2] Part number matching');

test('exact matching keeps leading zeros; normalized matching joins formats', () => {
  const rows = [{ part_number: '00042', on_hand: '50', daily_usage: '10', lead_time: '20' }];
  const exact = view(rows, { poLines: [po({ item_code: '42', quantity_ordered: 500 })], pfepParts: [{ part_number: '42', min_qty: 10 }] });
  assert.equal(part(exact, '00042').covered_by_po, false);
  assert.equal(exact.matching.pfep_match_rate, 0);
  assert.equal(exact.matching.normalized_would_match, 1);
  assert.deepEqual(exact.matching.normalized_examples[0], { inventory: '00042', pfep: '42' });
  const normalized = view(rows, { poLines: [po({ item_code: '42', quantity_ordered: 500 })], pfepParts: [{ part_number: '42', min_qty: 10 }],
    settings: { partMatch: 'normalized' } });
  assert.equal(part(normalized, '00042').covered_by_po, true);
  assert.equal(normalized.matching.pfep_match_rate, 1);
  assert.equal(normalizePart('ab-0042 '), 'AB0042');
  assert.equal(normalizePart('000'), '0');
});

console.log('\n[J3] PFEP compliance and drift');

const steady = (number, onHand) => ({ part_number: number, on_hand: String(onHand), daily_usage: '10', lead_time: '10', unit_cost: '2' });

test('compliance: below min, below reorder point, above max with dollars, within range, none', () => {
  const pfep = [
    { part_number: 'MIN', min_qty: 200, max_qty: 500, reorder_point: 250 },
    { part_number: 'ROP', min_qty: 50, max_qty: 500, reorder_point: 250 },
    { part_number: 'MAX', min_qty: 50, max_qty: 500, reorder_point: 100 },
    { part_number: 'OK', min_qty: 50, max_qty: 500, reorder_point: 100 },
    { part_number: 'NONE' },
  ];
  const result = view([steady('MIN', 150), steady('ROP', 150), steady('MAX', 800), steady('OK', 150), steady('NONE', 150), steady('GONE', 150)],
    { pfepParts: pfep });
  assert.equal(part(result, 'MIN').compliance, 'Below min');
  assert.equal(part(result, 'ROP').compliance, 'Below reorder point');
  assert.equal(part(result, 'MAX').compliance, 'Above max');
  // (800 − 500) x $2 = $600 above max.
  assert.equal(part(result, 'MAX').value_above_max, 600);
  assert.equal(part(result, 'OK').compliance, 'Within range');
  assert.equal(part(result, 'NONE').compliance, 'No parameters');
  assert.equal(part(result, 'GONE').compliance, 'No PFEP record');
  assert.equal(result.summary.value_above_max, 600);
  assert.equal(result.matching.pfep_match_rate, round(5 / 6));
});

test('drift: reorder point vs lead time x usage, PFEP lead time, units', () => {
  // Need over lead time = 10 d x 10/day = 100. ROP 60 is −40% (beyond 25%); ROP 110 is +10% (within).
  const result = view([steady('LOW', 150), steady('FINE', 150), { ...steady('LT', 150), uom: 'EA' }], {
    pfepParts: [
      { part_number: 'LOW', reorder_point: 60 },
      { part_number: 'FINE', reorder_point: 110, lead_time_days: 11 },
      { part_number: 'LT', reorder_point: 100, lead_time_days: 30, unit_of_measure: 'KG' },
    ],
  });
  assert.deepEqual(part(result, 'LOW').drift.map(d => d.type), ['reorder_point_low']);
  assert.deepEqual(part(result, 'FINE').drift, []);
  assert.deepEqual(part(result, 'LT').drift.map(d => d.type), ['lead_time_mismatch', 'unit_mismatch']);
  assert.equal(result.summary.drift, 2);
});

console.log('\n[J4] Staleness and summary');

test('PO and PFEP data older than the stale limit raise warnings', () => {
  const result = view([SHORT], { poLines: [po()], pfepParts: [{ part_number: 'P-1' }], poAsOf: '2026-11-01', pfepAsOf: '2026-11-28' });
  assert.ok(result.warnings.some(w => w.source === 'Open PO' && w.days === 30));
  assert.ok(!result.warnings.some(w => w.source === 'PFEP' && w.days));
});

test('summary counts gross and net shortages and parts covered by POs', () => {
  const rows = [SHORT, { ...SHORT, part_number: 'P-2' }, steady('H', 150)];
  const result = view(rows, { poLines: [po({ quantity_ordered: 200 })] });
  assert.equal(result.summary.shortage_gross, 2);
  assert.equal(result.summary.shortage_net, 1);
  assert.equal(result.summary.covered_by_po, 1);
  assert.equal(result.summary.urgent_net, 1);
});

function round(value) { return Math.round(value * 10000) / 10000; }

console.log(`\n${passed + failed} part view tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
