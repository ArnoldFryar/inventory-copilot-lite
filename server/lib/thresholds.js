'use strict';

// ---------------------------------------------------------------------------
// thresholds.js — per-client classification thresholds.
//
// Precedence, most specific first:
//   1. the client's ABC-class override (thresholds.byClass.A / B / C)
//   2. the client's defaults        (thresholds.ratios)
//   3. config.js defaults
//
// Stored shape on clients.thresholds (every key optional):
//   {
//     ratios:  { critical_ratio, urgent_ratio, excess_ratio, dead_stock_ratio },
//     byClass: { A: { ...same keys }, B: {...}, C: {...} },
//     abc:     { a_share: 0.8, b_share: 0.95 }   cumulative share of annual value
//   }
// ---------------------------------------------------------------------------

const cfg = require('../../config');

const RATIO_KEYS = ['critical_ratio', 'urgent_ratio', 'excess_ratio', 'dead_stock_ratio'];
const DEFAULT_RATIOS = {
  critical_ratio: cfg.CRITICAL_RATIO,
  urgent_ratio: cfg.URGENT_RATIO,
  excess_ratio: cfg.EXCESS_RATIO,
  dead_stock_ratio: cfg.DEAD_STOCK_RATIO,
};
const DEFAULT_ABC = { a_share: 0.8, b_share: 0.95 };

function ordered(r) {
  return r.critical_ratio > 0 && r.critical_ratio <= r.urgent_ratio && r.urgent_ratio < 1 &&
    r.excess_ratio > 1 && r.excess_ratio < r.dead_stock_ratio && r.dead_stock_ratio <= 100;
}

function pickRatios(source) {
  const out = {};
  for (const key of RATIO_KEYS) {
    if (source?.[key] === undefined || source[key] === null || source[key] === '') continue;
    const value = Number(source[key]);
    if (!Number.isFinite(value)) return { error: `${key.replace(/_/g, ' ')} must be a number.` };
    out[key] = value;
  }
  return { value: out };
}

// Validates a thresholds object from the client settings form. Returns
// { value } with only recognised keys, or { error }.
function validateThresholds(input) {
  if (input === null) return { value: {} };
  if (typeof input !== 'object' || Array.isArray(input)) return { error: 'Thresholds are invalid.' };
  const value = {};
  const base = pickRatios(input.ratios);
  if (base.error) return base;
  if (Object.keys(base.value).length) value.ratios = base.value;
  if (!ordered({ ...DEFAULT_RATIOS, ...base.value })) {
    return { error: 'Use critical ≤ urgent < 1 < excess < dead stock for the ratios.' };
  }
  if (input.byClass !== undefined) {
    if (!input.byClass || typeof input.byClass !== 'object') return { error: 'Class thresholds are invalid.' };
    for (const [cls, ratios] of Object.entries(input.byClass)) {
      if (!['A', 'B', 'C'].includes(cls)) return { error: 'Class thresholds apply to A, B and C only.' };
      const picked = pickRatios(ratios);
      if (picked.error) return picked;
      if (!Object.keys(picked.value).length) continue;
      if (!ordered({ ...DEFAULT_RATIOS, ...base.value, ...picked.value })) {
        return { error: `Class ${cls}: use critical ≤ urgent < 1 < excess < dead stock.` };
      }
      value.byClass = { ...(value.byClass || {}), [cls]: picked.value };
    }
  }
  if (input.abc !== undefined) {
    const a = Number(input.abc?.a_share ?? DEFAULT_ABC.a_share);
    const b = Number(input.abc?.b_share ?? DEFAULT_ABC.b_share);
    if (!(a > 0 && a < b && b < 1)) return { error: 'ABC shares must satisfy 0 < A < B < 1 (for example 0.8 and 0.95).' };
    value.abc = { a_share: a, b_share: b };
  }
  return { value };
}

// Builds the resolved threshold set used by the analyzer for one run.
function resolveThresholds(clientThresholds) {
  const stored = clientThresholds && typeof clientThresholds === 'object' ? clientThresholds : {};
  const base = { ...DEFAULT_RATIOS, ...(stored.ratios || {}) };
  const byClass = {};
  for (const cls of ['A', 'B', 'C']) byClass[cls] = { ...base, ...(stored.byClass?.[cls] || {}) };
  return { ratios: base, byClass, abc: { ...DEFAULT_ABC, ...(stored.abc || {}) } };
}

module.exports = { RATIO_KEYS, DEFAULT_RATIOS, DEFAULT_ABC, validateThresholds, resolveThresholds };
