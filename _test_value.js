'use strict';

// ---------------------------------------------------------------------------
// _test_value.js — dollar math, No Movement, aging, ABC classes and
// per-client thresholds. Every expected figure is worked by hand in the
// comment beside it.
// ---------------------------------------------------------------------------

const assert = require('node:assert/strict');
const { analyzeRows } = require('./analyzer');
const { resolveThresholds, validateThresholds } = require('./server/lib/thresholds');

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
const AS_OF = Date.parse('2026-12-01T00:00:00Z');
const run = (rows, extra = {}) => analyzeRows(rows, {
  mapping: Object.fromEntries(Object.keys(rows[0]).map(key => [key, key])), aliases: {}, asOf: AS_OF, ...extra,
});
const byPart = (result, part) => result.results.find(row => row.part_number === part);
const close = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-6, `${label}: ${actual} != ${expected}`);

console.log('\n[V1] Row values');

test('dead stock row: value, excess above 2x lead time and value at risk', () => {
  // 1000 on hand, 10/day, 10-day lead time, $2: coverage 100 d > 6 x 10 → dead stock.
  // Target = 2 x 10 d x 10/day = 200 units; excess 800 units = $1,600; value $2,000.
  const row = byPart(run([{ part_number: 'D', on_hand: '1000', daily_usage: '10', lead_time: '10', unit_cost: '2' }]), 'D');
  assert.equal(row.status, 'Potential Dead Stock');
  close(row.value, 2000, 'value');
  close(row.excess_qty, 800, 'excess qty');
  close(row.excess_value, 1600, 'excess value');
  close(row.value_at_risk, 1600, 'value at risk');
  close(row.annual_usage_value, 7300, 'annual usage value');
});

test('no movement row carries its full value and ages from the last issue date', () => {
  // 50 on hand, no usage, $4 → $200. Last issue 2024-06-01 is ~30 months before 2026-12-01.
  const row = byPart(run([{ part_number: 'N', on_hand: '50', daily_usage: '0', lead_time: '30', unit_cost: '4', last_issue_date: '2024-06-01' }]), 'N');
  assert.equal(row.status, 'No Movement');
  close(row.value, 200, 'value');
  close(row.value_at_risk, 200, 'value at risk');
  assert.equal(row.excess_value, null);
  assert.equal(row.aging_bucket, 'Over 24 months');
  assert.ok(row.months_since_issue > 29 && row.months_since_issue < 31);
});

test('shortage row: value at risk is the usage value of the days short of lead time', () => {
  // 50 on hand, 10/day → 5 d coverage vs 20 d lead time: 15 d short x 10/day x $1 = $150.
  const row = byPart(run([{ part_number: 'S', on_hand: '50', daily_usage: '10', lead_time: '20', unit_cost: '1' }]), 'S');
  assert.equal(row.status, 'Urgent Stockout Risk');
  close(row.shortage_value, 150, 'shortage value');
  close(row.value_at_risk, 150, 'value at risk');
  close(row.excess_value, 0, 'excess value');
});

test('missing cost is null, never zero, and is counted as missing', () => {
  const result = run([{ part_number: 'M', on_hand: '100', daily_usage: '1', lead_time: '10', unit_cost: '' }]);
  const row = byPart(result, 'M');
  assert.equal(row.unit_cost, null);
  assert.equal(row.value, null);
  assert.equal(row.value_at_risk, null);
  assert.equal(result.summary.cost_sources.missing, 1);
  assert.equal(result.summary.priced_rows, 0);
});

test('unit cost is derived from extended value when no unit cost exists', () => {
  // $500 extended / 100 on hand = $5 each.
  const row = byPart(run([{ part_number: 'X', on_hand: '100', daily_usage: '5', lead_time: '10', extended_value: '$500.00' }]), 'X');
  close(row.unit_cost, 5, 'unit cost');
  assert.equal(row.cost_source, 'derived');
});

test('the client PFEP supplies cost and class when the file has neither', () => {
  const pfep = new Map([['P', { unit_cost: 12.5, abc_class: 'A' }]]);
  const row = byPart(run([{ part_number: 'P', on_hand: '8', daily_usage: '0', lead_time: '10' }], { pfep }), 'P');
  close(row.unit_cost, 12.5, 'unit cost');
  assert.equal(row.cost_source, 'pfep');
  close(row.value, 100, 'value');
  // Priced with zero usage → computed class C, not the PFEP class.
  assert.equal(row.abc_class, 'C');
  const unpriced = byPart(run([{ part_number: 'P', on_hand: '8', daily_usage: '2', lead_time: '10' }],
    { pfep: new Map([['P', { unit_cost: null, abc_class: 'A' }]]) }), 'P');
  assert.equal(unpriced.abc_class, 'A');
  assert.equal(unpriced.abc_source, 'pfep');
});

console.log('\n[V2] Summary');

test('opportunity is excess dollars plus no-movement dollars with no double count', () => {
  const result = run([
    { part_number: 'D', on_hand: '1000', daily_usage: '10', lead_time: '10', unit_cost: '2' },  // excess $1,600
    { part_number: 'E', on_hand: '30', daily_usage: '1', lead_time: '10', unit_cost: '10' },   // 30 d > 20 d: excess 10 units = $100
    { part_number: 'N', on_hand: '50', daily_usage: '0', lead_time: '30', unit_cost: '4' },    // no movement $200
    { part_number: 'H', on_hand: '15', daily_usage: '1', lead_time: '10', unit_cost: '3' },    // healthy, excess $0
  ]);
  const s = result.summary;
  close(s.total_value, 2000 + 300 + 200 + 45, 'total value');
  close(s.excess_value, 1700, 'excess');
  close(s.no_movement_value, 200, 'no movement');
  close(s.opportunity_value, 1900, 'opportunity');
  close(s.dead_stock_excess_value, 1600, 'dead stock excess');
  assert.equal(s.priced_rows, 4);
  assert.equal(s.value_coverage, 1);
  assert.equal(s.no_movement, 1);
});

console.log('\n[V3] ABC classification');

test('ABC follows cumulative annual usage value at 80/95 percent', () => {
  // Annual values $800, $150, $50 (usage 1/day, cost = annual / 365).
  // Cumulative share before each: 0 → A, 0.80 → B, 0.95 → C.
  const result = run([
    { part_number: 'A1', on_hand: '20', daily_usage: '1', lead_time: '10', unit_cost: String(800 / 365) },
    { part_number: 'B1', on_hand: '20', daily_usage: '1', lead_time: '10', unit_cost: String(150 / 365) },
    { part_number: 'C1', on_hand: '20', daily_usage: '1', lead_time: '10', unit_cost: String(50 / 365) },
  ]);
  assert.deepEqual(['A1', 'B1', 'C1'].map(part => byPart(result, part).abc_class), ['A', 'B', 'C']);
  assert.equal(result.summary.abc.A.count, 1);
  close(result.summary.abc.A.annual_usage_value, 800, 'A annual value');
});

test('client ABC shares move the class boundaries', () => {
  const thresholds = resolveThresholds({ abc: { a_share: 0.5, b_share: 0.6 } });
  const result = run([
    { part_number: 'A1', on_hand: '20', daily_usage: '1', lead_time: '10', unit_cost: String(800 / 365) },
    { part_number: 'B1', on_hand: '20', daily_usage: '1', lead_time: '10', unit_cost: String(150 / 365) },
  ], { thresholds });
  // Before B1 the share is 800/950 = 0.84 ≥ 0.6 → C.
  assert.equal(byPart(result, 'B1').abc_class, 'C');
});

console.log('\n[V4] Per-client thresholds');

test('client ratios replace the defaults', () => {
  // Coverage 25 d vs 10 d lead time: 2.5x. Default excess at 2x → Excess; client excess at 3x → Healthy.
  const row = { part_number: 'T', on_hand: '25', daily_usage: '1', lead_time: '10', unit_cost: '1' };
  assert.equal(byPart(run([row]), 'T').status, 'Excess Inventory');
  const thresholds = resolveThresholds({ ratios: { excess_ratio: 3, dead_stock_ratio: 8 } });
  assert.equal(byPart(run([row], { thresholds }), 'T').status, 'Healthy');
});

test('class overrides apply only to that class', () => {
  // Both parts have 18 d coverage vs 10 d lead time (1.8x). Class A excess at 1.5x → Excess for A only.
  const thresholds = resolveThresholds({ byClass: { A: { excess_ratio: 1.5 } } });
  const result = run([
    { part_number: 'BIG', on_hand: '18', daily_usage: '1', lead_time: '10', unit_cost: '100' },
    { part_number: 'SMALL', on_hand: '18', daily_usage: '1', lead_time: '10', unit_cost: '1' },
  ], { thresholds });
  assert.equal(byPart(result, 'BIG').abc_class, 'A');
  assert.equal(byPart(result, 'BIG').status, 'Excess Inventory');
  assert.equal(byPart(result, 'SMALL').status, 'Healthy');
  assert.equal(result.thresholdSet.byClass.A.excess_ratio, 1.5);
});

test('threshold validation rejects inverted or unknown settings', () => {
  assert.ok(validateThresholds({ ratios: { critical_ratio: 0.6, urgent_ratio: 0.5 } }).error);
  assert.ok(validateThresholds({ ratios: { excess_ratio: 0.9 } }).error);
  assert.ok(validateThresholds({ byClass: { D: { excess_ratio: 3 } } }).error);
  assert.ok(validateThresholds({ abc: { a_share: 0.95, b_share: 0.8 } }).error);
  assert.deepEqual(validateThresholds({ ratios: { excess_ratio: '3' } }).value, { ratios: { excess_ratio: 3 } });
  assert.deepEqual(validateThresholds(null).value, {});
});

console.log(`\n${passed + failed} value tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
