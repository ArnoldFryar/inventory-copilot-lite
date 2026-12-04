'use strict';

const cfg         = require('./config');
const { resolveHeaders } = require('./columnMap');
const { resolveThresholds, DEFAULT_RATIOS } = require('./server/lib/thresholds');
const { parseDate } = require('./server/lib/procurement/procurementIngest');

// Default thresholds are defined and documented in config.js; clients can
// override them (server/lib/thresholds.js).
const { TOP_PRIORITY_MAX } = cfg;

const RULE_VERSION = 'inventory-3';

function formatDays(value) {
  if (value > 0 && value < 0.1) return '<0.1';
  return Number(value.toPrecision(12)).toString();
}

// ---------------------------------------------------------------------------
// NULL_LIKE
// Strings that unambiguously signal a missing or unknown value in ERP
// exports.  These must be rejected before Number() parsing because some of
// them (e.g. "-") would silently parse as NaN anyway, but others like "0" do
// not appear here — 0 is a legitimate quantity value.
// ---------------------------------------------------------------------------
const NULL_LIKE = new Set([
  'n/a', 'na', 'n.a.', 'n.a',
  'null', 'nil', 'none',
  '#n/a', '#na', '#null', '#value!', '#ref!',
  '-', '\u2014', '\u2013',   // ASCII hyphen, em-dash, en-dash
  'tbd', 'missing', 'unknown', '?',
  'blank', 'empty',
]);

// ---------------------------------------------------------------------------
// safePositiveNumber
// Parses a raw CSV string value into a finite, non-negative number.
// Returns NaN if the value is absent, non-numeric, negative, or a known
// null-like sentinel.  Handles common ERP export formatting:
//   - thousands commas    : "1,234"   → 1234
//   - currency prefixes   : "$100"    → 100
//   - unit suffixes       : "50 units" | "30 days" | "200 PCS" → numeric part
//   - null-like strings   : "N/A"     → NaN
//   - excess whitespace   : " 50 "    → 50
//
// Thousands-comma rule: a comma is treated as a thousands separator ONLY
// when exactly 3 digits follow it (e.g. "1,234" or "1,234,567").
// "1,5" or "1,50" (European decimal comma) are NOT stripped — they parse
// as NaN and produce an Invalid row rather than a silently wrong number.
// ---------------------------------------------------------------------------
function safePositiveNumber(raw) {
  if (raw === null || raw === undefined) return NaN;

  const trimmed = String(raw).trim();
  if (trimmed === '') return NaN;

  // Reject known null/empty sentinels before attempting numeric parse.
  if (NULL_LIKE.has(trimmed.toLowerCase())) return NaN;

  // Strip a trailing unit-label word if separated from the number by whitespace.
  // Handles ERP fields like "50 units", "30 days", "200 PCS", "1,500 kg".
  // The pattern requires the suffix to start with a letter (so scientific
  // notation like "1e3" is unaffected — there is no leading space before 'e').
  const withoutUnit = trimmed.replace(/\s[a-zA-Z][a-zA-Z\s]*$/, '');

  // Strip thousands-separator commas: ONLY when exactly 3 digits follow.
  // - "1,234"   → "1234"   (thousands ✓)
  // - "1,234,567" → "1234567" (compound thousands ✓)
  // - "1,5"     → "1,5"    (European decimal — not stripped → NaN → Invalid ✓)
  // - "1,50"    → "1,50"   (ambiguous — not stripped → NaN → Invalid ✓)
  // The lookahead \d{3}(\D|$) matches exactly 3 digits followed by a
  // non-digit or end of string.
  const unformatted = withoutUnit.replace(/,(?=\d{3}(\D|$))/g, '');

  // Strip leading currency symbols and trailing whitespace/percent.
  // Does not strip digits or decimal points.
  const cleaned = unformatted.replace(/^[$€£¥\s]+|[\s%]+$/g, '');

  const n = Number(cleaned);          // handles integers, decimals, "1e2"
  if (!cleaned || !Number.isFinite(n)) return NaN;       // rejects Infinity, -Infinity, NaN
  if (n < 0)        return NaN;       // negative inventory/usage/lead-time is invalid

  return n;
}

// ---------------------------------------------------------------------------
// classifyRow
// Pure classification function — takes validated numbers and the threshold
// ratios for the row's ABC class, returns status, severity, reason and
// recommended_action. No I/O, no side effects.
//
// Status taxonomy (in priority order):
//   Urgent Stockout Risk  — coverage ≤ lead_time × urgent_ratio (< lead_time)
//                           Critical sub-band: coverage ≤ lead_time × critical_ratio
//   Stockout Risk         — coverage < lead_time (non-urgent)
//   No Movement           — daily_usage === 0 with stock on hand  [Medium]
//   No Usage Data         — daily_usage === 0 and nothing on hand [Low]
//   Potential Dead Stock  — coverage > lead_time × dead_stock_ratio [Medium]
//   Excess Inventory      — coverage > lead_time × excess_ratio     [Low]
//   Healthy               — coverage ≥ lead_time and ≤ lead_time × excess_ratio
// ---------------------------------------------------------------------------
function classifyRow(onHand, dailyUsage, leadTime, ratios = DEFAULT_RATIOS) {
  const { critical_ratio: criticalRatio, urgent_ratio: urgentRatio,
    excess_ratio: excessRatio, dead_stock_ratio: deadStockRatio } = ratios;

  // ── No usage signal ────────────────────────────────────────────────────
  // Stock with zero consumption is the core obsolescence pool in most
  // engagements: it carries its full value and needs a disposition decision.
  if (dailyUsage === 0) {
    if (onHand > 0) {
      return {
        coverage:           null,
        status:             'No Movement',
        severity:           'Medium',
        reason:             `No consumption recorded with ${onHand} on hand`,
        recommended_action: 'Confirm the part is still active; if not, plan disposition (return, rework, sell or scrap)'
      };
    }
    return {
      coverage:           null,
      status:             'No Usage Data',
      // Low — nothing on hand and nothing consumed: a data-quality item only.
      severity:           'Low',
      reason:             'Daily usage is 0 and nothing is on hand; cannot compute coverage',
      recommended_action: 'Verify part activity in ERP — no consumption recorded in this export'
    };
  }

  const rawCoverage  = onHand / dailyUsage;
  const coverage     = +rawCoverage.toFixed(1);
  const shownCoverage = formatDays(rawCoverage);
  const gap = leadTime - rawCoverage;
  const pctRemaining = Number(((rawCoverage / leadTime) * 100).toPrecision(4));

  // ── Critical stockout (≤ critical_ratio of lead time remaining) ────────
  if (rawCoverage < leadTime && rawCoverage <= leadTime * criticalRatio) {
    return {
      coverage, coverage_raw: rawCoverage, lead_time_gap: gap,
      status:             'Urgent Stockout Risk',
      severity:           'High',
      reason:             `Coverage ${shownCoverage} days — only ${pctRemaining}% of lead time ${leadTime} days remains (critical threshold: ${criticalRatio * 100}%)`,
      recommended_action: 'Escalate immediately — coverage may not last until a standard replenishment order arrives'
    };
  }

  // ── Urgent stockout (≤ urgent_ratio of lead time remaining) ───────────
  if (rawCoverage < leadTime && rawCoverage <= leadTime * urgentRatio) {
    return {
      coverage, coverage_raw: rawCoverage, lead_time_gap: gap,
      status:             'Urgent Stockout Risk',
      severity:           'High',
      reason:             `Coverage ${shownCoverage} days is critically below lead time ${leadTime} days — only ${pctRemaining}% of lead time remains`,
      recommended_action: 'Expedite immediately — coverage is within emergency window'
    };
  }

  // ── Standard stockout ─────────────────────────────────────────────────
  if (rawCoverage < leadTime) {
    return {
      coverage, coverage_raw: rawCoverage, lead_time_gap: gap,
      status:             'Stockout Risk',
      severity:           'Medium',
      reason:             `Coverage ${shownCoverage} days — ${formatDays(gap)} days short of lead time (${leadTime} days)`,
      recommended_action: 'Review open POs and expedite if needed'
    };
  }

  // ── Potential dead stock ───────────────────────────────────────────────
  if (rawCoverage > leadTime * deadStockRatio) {
    return {
      coverage, coverage_raw: rawCoverage, lead_time_gap: gap,
      status:             'Potential Dead Stock',
      severity:           'Medium',
      reason:             `Coverage ${shownCoverage} days — more than ${deadStockRatio}× lead time of ${leadTime} days`,
      recommended_action: 'Evaluate for disposition — possible obsolete or severely over-procured part'
    };
  }

  // ── Excess inventory ──────────────────────────────────────────────────
  if (rawCoverage > leadTime * excessRatio) {
    return {
      coverage, coverage_raw: rawCoverage, lead_time_gap: gap,
      status:             'Excess Inventory',
      severity:           'Low',
      reason:             `Coverage ${shownCoverage} days — more than ${excessRatio}× lead time of ${leadTime} days`,
      recommended_action: 'Review excess for demand pull-in, return to supplier, or reallocation'
    };
  }

  // ── Healthy ───────────────────────────────────────────────────────────
  return {
    coverage, coverage_raw: rawCoverage, lead_time_gap: gap,
    status:             'Healthy',
    severity:           'Low',
    reason:             `Coverage ${shownCoverage} days — adequately stocked against lead time of ${leadTime} days`,
    recommended_action: 'No action required'
  };
}

// ---------------------------------------------------------------------------
// Dates and aging
// ---------------------------------------------------------------------------
const DAY_MS = 86_400_000;

function toIsoDate(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const parsed = parseDate(raw);
  return parsed && parsed.value ? parsed.value : null;
}

function monthsBetween(isoDate, asOf) {
  const then = Date.parse(isoDate + 'T00:00:00Z');
  if (!Number.isFinite(then)) return null;
  const months = (asOf - then) / DAY_MS / 30.4375;
  return months < 0 ? 0 : Math.floor(months * 10) / 10;
}

function agingBucket(months) {
  if (months === null || months === undefined) return null;
  if (months < 12) return '0-12 months';
  if (months < 24) return '12-24 months';
  return 'Over 24 months';
}

// ---------------------------------------------------------------------------
// parseRow
// Parses and validates a single raw row using the resolved field map. The
// row is classified later, once its ABC class (which can change thresholds)
// is known.
// ---------------------------------------------------------------------------
function parseRow(row, fieldMap, options, sourceRow) {
  const get = field => fieldMap[field] === undefined ? undefined : row[fieldMap[field]];
  const text = field => String(get(field) ?? '').trim();
  const part = text('part_number');
  const onHand = safePositiveNumber(get('on_hand'));
  const usage = safePositiveNumber(get('daily_usage')) / (options.usagePeriodDays || 1);
  const lead = safePositiveNumber(get('lead_time')) * (options.leadTimeUnit === 'calendar_weeks' ? 7 : 1);
  const unit = text('uom');
  const usageUnit = text('usage_uom');

  // Unit cost: the file's unit cost, else extended value / on hand, else the
  // client's PFEP register. Missing cost stays null, never zero.
  const pfep = options.pfep instanceof Map ? options.pfep.get(part) : undefined;
  const fileCost = safePositiveNumber(get('unit_cost'));
  const extended = safePositiveNumber(get('extended_value'));
  let unitCost = null;
  let costSource = null;
  if (Number.isFinite(fileCost)) {
    unitCost = fileCost; costSource = 'file';
  } else if (Number.isFinite(extended) && Number.isFinite(onHand) && onHand > 0) {
    unitCost = extended / onHand; costSource = 'derived';
  } else if (pfep && Number.isFinite(pfep.unit_cost) && pfep.unit_cost > 0) {
    unitCost = pfep.unit_cost; costSource = 'pfep';
  }

  const lastIssue = toIsoDate(get('last_issue_date'));
  const lastReceipt = toIsoDate(get('last_receipt_date'));

  const rowData = {
    row_id: String(sourceRow),
    source_row: sourceRow,
    part_number: part || '(no part number)',
    supplier: text('supplier'),
    site: text('site'),
    uom: unit || usageUnit,
    usage_uom: usageUnit,
    description: text('description'),
    on_hand: Number.isFinite(onHand) ? onHand : null,
    daily_usage: Number.isFinite(usage) ? usage : null,
    lead_time: Number.isFinite(lead) ? lead : null,
    unit_cost: unitCost,
    cost_source: costSource,
    last_issue_date: lastIssue,
    last_receipt_date: lastReceipt,
  };

  const issues = [];
  if (!part) issues.push('Part number is missing');
  if (!Number.isFinite(onHand)) issues.push(/^[-−]\s*\d/.test(text('on_hand')) ?
    'On-hand quantity is negative' : 'On-hand quantity is missing or invalid');
  if (!Number.isFinite(usage)) issues.push('Daily usage is missing or invalid');
  if (!Number.isFinite(lead) || lead === 0 || /work(?:ing)?[ -]?days?|business[ -]?days?/i.test(text('lead_time')) ||
      (options.leadTimeUnit === 'calendar_weeks' ? /days?/i : /weeks?/i).test(text('lead_time'))) {
    issues.push('Lead time must be greater than zero and use the confirmed calendar basis');
  }
  const mixedUnits = unit && usageUnit && normalizeUnit(unit) !== normalizeUnit(usageUnit);
  if (mixedUnits) issues.push('On-hand and usage units differ');

  const rawCoverage = part && !mixedUnits && Number.isFinite(onHand) && usage > 0 ? onHand / usage : null;
  if (rawCoverage !== null && !Number.isFinite(rawCoverage)) issues.push('Coverage is outside the supported range');

  return { rowData, issues, onHand, usage, lead, rawCoverage, pfep };
}

// ---------------------------------------------------------------------------
// valueRow
// Adds the dollar view of a classified row. Every figure is null when the
// unit cost is unknown, so a missing cost is never read as zero value.
//   value               on hand × unit cost
//   excess_qty / value  stock above excess_ratio × lead time of usage
//   shortage_value      usage value of the days coverage falls short of lead time
//   value_at_risk       the figure that ranks the row: shortage value for
//                       stockout risk, excess value for excess and dead stock,
//                       full value for no movement
// ---------------------------------------------------------------------------
function valueRow(row, ratios, asOf) {
  const cost = row.unit_cost;
  const priced = Number.isFinite(cost) && row.on_hand !== null;
  const usage = row.daily_usage;
  const lead = row.lead_time;
  const months = row.last_issue_date ? monthsBetween(row.last_issue_date, asOf) : null;

  let excessQty = null;
  if (row.status !== 'Invalid' && usage > 0 && lead > 0 && row.on_hand !== null) {
    excessQty = Math.max(0, row.on_hand - ratios.excess_ratio * lead * usage);
  }
  const shortageDays = (row.status === 'Urgent Stockout Risk' || row.status === 'Stockout Risk') &&
    row.lead_time_gap > 0 ? row.lead_time_gap : 0;

  const value = priced ? row.on_hand * cost : null;
  const excessValue = priced && excessQty !== null ? excessQty * cost : null;
  const shortageValue = priced && usage > 0 ? shortageDays * usage * cost : null;
  let valueAtRisk = null;
  if (priced) {
    if (row.status === 'No Movement') valueAtRisk = value;
    else if (row.status === 'Potential Dead Stock' || row.status === 'Excess Inventory') valueAtRisk = excessValue;
    else if (row.status === 'Urgent Stockout Risk' || row.status === 'Stockout Risk') valueAtRisk = shortageValue;
    else valueAtRisk = 0;
  }

  return {
    ...row,
    value,
    excess_qty: excessQty,
    excess_value: excessValue,
    shortage_value: shortageValue,
    annual_usage_value: priced && usage !== null ? usage * 365 * cost : null,
    value_at_risk: valueAtRisk,
    months_since_issue: months,
    aging_bucket: row.status === 'No Movement' || row.status === 'Potential Dead Stock' ? agingBucket(months) : null,
  };
}

// ---------------------------------------------------------------------------
// assignAbc
// ABC by annual usage value (usage × 365 × unit cost), ranked high to low.
// A covers the parts that make up the first a_share of total annual value,
// B up to b_share, C the rest. Priced parts with no usage are C. Rows with no
// cost fall back to the class in the client's PFEP register, else none.
// ---------------------------------------------------------------------------
function assignAbc(parsed, abc) {
  const annual = parsed.map(item => {
    const cost = item.rowData.unit_cost;
    return item.issues.length || !Number.isFinite(cost) || !(item.usage >= 0) ? null : item.usage * 365 * cost;
  });
  const ranked = annual.map((value, index) => ({ value, index })).filter(entry => entry.value !== null && entry.value > 0)
    .sort((a, b) => b.value - a.value || a.index - b.index);
  const total = ranked.reduce((sum, entry) => sum + entry.value, 0);
  const classes = new Array(parsed.length).fill(null);
  const sources = new Array(parsed.length).fill(null);
  let cumulative = 0;
  for (const entry of ranked) {
    const before = cumulative / total;
    cumulative += entry.value;
    classes[entry.index] = before < abc.a_share ? 'A' : before < abc.b_share ? 'B' : 'C';
    sources[entry.index] = 'computed';
  }
  parsed.forEach((item, index) => {
    if (classes[index]) return;
    if (annual[index] === 0) { classes[index] = 'C'; sources[index] = 'computed'; return; }
    const pfepClass = item.pfep?.abc_class;
    if (['A', 'B', 'C'].includes(pfepClass)) { classes[index] = pfepClass; sources[index] = 'pfep'; }
  });
  return { classes, sources };
}

function normalizeUnit(value) {
  const unit = String(value || '').trim().toUpperCase();
  return ['EA', 'EACH', 'PC', 'PCS', 'PIECE', 'PIECES'].includes(unit) ? 'EA' : unit;
}

function inventoryKey(row) {
  return JSON.stringify([row.part_number, String(row.site || '').trim().toUpperCase(), normalizeUnit(row.uom)]);
}

// ---------------------------------------------------------------------------
// priorityTierOf
// Returns the sort tier for a row so active stockouts always surface above
// imminent risks, and imminent risks always surface above everything else.
//
//   Tier 1 — ACTIVE STOCKOUT : coverage ≤ 0 (on hand depleted)
//   Tier 2 — IMMINENT RISK   : coverage positive but below lead time
//   Tier 3 — all other rows  (excess, dead stock, no movement, healthy, invalid)
// ---------------------------------------------------------------------------
function priorityTierOf(row) {
  if (row.status === 'Urgent Stockout Risk' && row.on_hand === 0) return 1;
  if (row.status === 'Urgent Stockout Risk' || row.status === 'Stockout Risk') return 2;
  return 3;
}

const sum = (rows, field) => rows.reduce((total, row) => total + (Number.isFinite(row[field]) ? row[field] : 0), 0);
const money = value => Math.round(value * 100) / 100;

function buildValueSummary(results) {
  const scored = results.filter(row => row.status !== 'Invalid' && row.part_number !== '(no part number)');
  const priced = scored.filter(row => Number.isFinite(row.value));
  const of = status => priced.filter(row => row.status === status);
  const excess = money(sum(priced, 'excess_value'));
  const noMovement = money(sum(of('No Movement'), 'value'));
  const abc = {};
  for (const cls of ['A', 'B', 'C']) {
    const rows = results.filter(row => row.abc_class === cls);
    abc[cls] = { count: rows.length, value: money(sum(rows, 'value')), annual_usage_value: money(sum(rows, 'annual_usage_value')) };
  }
  abc.unclassified = { count: results.filter(row => !row.abc_class).length };
  const costSources = { file: 0, derived: 0, pfep: 0, missing: 0 };
  for (const row of scored) costSources[row.cost_source || 'missing']++;
  return {
    priced_rows: priced.length,
    value_coverage: scored.length ? priced.length / scored.length : 0,
    total_value: money(sum(priced, 'value')),
    excess_value: excess,
    dead_stock_excess_value: money(sum(of('Potential Dead Stock'), 'excess_value')),
    no_movement_value: noMovement,
    shortage_value: money(sum(of('Urgent Stockout Risk').concat(of('Stockout Risk')), 'shortage_value')),
    // Excess dollars and no-movement dollars never overlap (no-movement rows
    // have no usage, so no excess calculation), so the opportunity is their sum.
    opportunity_value: money(excess + noMovement),
    aging: ['0-12 months', '12-24 months', 'Over 24 months'].map(bucket => ({
      bucket, value: money(sum(priced.filter(row => row.aging_bucket === bucket), 'value')),
      count: results.filter(row => row.aging_bucket === bucket).length,
    })),
    abc,
    cost_sources: costSources,
  };
}

// ---------------------------------------------------------------------------
// analyzeRows
// Maps raw rows → RowResult[], assigns ABC classes, classifies each row with
// its class thresholds, adds the dollar view, sorts by priority tier and
// coverage gap, builds summary counts and selects the top-priority items.
//
// preResolved (optional): { mapping, aliases, usagePeriodDays, leadTimeUnit,
//   sourceRows, thresholds (resolveThresholds output), pfep (Map of part →
//   { unit_cost, abc_class }), asOf (ms, for aging; defaults to now) }
// ---------------------------------------------------------------------------
function analyzeRows(rows, preResolved) {
  const firstKeys = rows.length > 0 ? Object.keys(rows[0]) : [];
  const options = preResolved || resolveHeaders(firstKeys);
  const { mapping, aliases } = options;
  const thresholdSet = options.thresholds || resolveThresholds();
  const asOf = Number.isFinite(options.asOf) ? options.asOf : Date.now();

  const parsed = rows.map((row, index) => parseRow(row, mapping, options, options.sourceRows?.[index] || index + 1));
  const { classes, sources } = assignAbc(parsed, thresholdSet.abc);

  const results = parsed.map((item, index) => {
    const abcClass = classes[index];
    const ratios = (abcClass && thresholdSet.byClass[abcClass]) || thresholdSet.ratios;
    const base = { ...item.rowData, abc_class: abcClass, abc_source: sources[index] };
    let classified;
    if (item.issues.length) {
      const raw = item.rawCoverage;
      classified = {
        ...base,
        coverage: Number.isFinite(raw) ? +raw.toFixed(1) : null,
        coverage_raw: Number.isFinite(raw) ? raw : null,
        lead_time_gap: null,
        status: 'Invalid',
        severity: 'Low',
        reason: item.issues.join('. '),
        recommended_action: 'Review the source data or column mapping before assigning a shortage rating',
      };
    } else {
      classified = { ...base, ...classifyRow(item.onHand, item.usage, item.lead, ratios) };
    }
    return valueRow(classified, ratios, asOf);
  });

  const seen = new Set();
  const duplicate = new Set();
  for (const row of results) {
    if (row.part_number === '(no part number)') continue;
    const key = inventoryKey(row);
    if (seen.has(key)) duplicate.add(row.part_number);
    seen.add(key);
  }
  const duplicateWarnings = [...duplicate];

  // Sort: Tier 1 (active stockouts) before Tier 2 (imminent risks) before
  // Tier 3 (everything else). Within a tier, larger lead-time gap first, then
  // lower coverage; null coverage sorts last.
  results.sort((a, b) => {
    const tA = priorityTierOf(a);
    const tB = priorityTierOf(b);
    if (tA !== tB) return tA - tB;
    const gapA = a.lead_time_gap ?? 0;
    const gapB = b.lead_time_gap ?? 0;
    if (gapB !== gapA) return gapB - gapA;
    const cA = a.coverage_raw ?? Infinity;
    const cB = b.coverage_raw ?? Infinity;
    return cA - cB;
  });

  const count = (pred) => results.filter(pred).length;

  const summary = {
    total:           results.length,
    zero_on_hand:    count(r => r.on_hand === 0 && r.part_number !== '(no part number)'),
    scored:          count(r => r.status !== 'Invalid' && r.status !== 'No Usage Data' && r.status !== 'No Movement'),
    urgent_stockout: count(r => r.status === 'Urgent Stockout Risk'),
    stockout_risk:   count(r => r.status === 'Stockout Risk'),
    no_movement:     count(r => r.status === 'No Movement'),
    no_usage:        count(r => r.status === 'No Usage Data'),
    excess:          count(r => r.status === 'Excess Inventory'),
    dead_stock:      count(r => r.status === 'Potential Dead Stock'),
    healthy:         count(r => r.status === 'Healthy'),
    invalid:         count(r => r.status === 'Invalid'),
    high_priority:   count(r => r.severity === 'High'),
    medium_priority: count(r => r.severity === 'Medium'),
    low_priority:    count(r => r.severity === 'Low'),
    ...buildValueSummary(results),
  };

  const topPriority = results
    .filter(r => r.severity !== 'Low' && r.status !== 'Invalid')
    .slice(0, TOP_PRIORITY_MAX);

  // ── Summary integrity assertion ─────────────────────────────────────────
  const statusSum = summary.urgent_stockout + summary.stockout_risk + summary.no_movement +
    summary.no_usage + summary.excess + summary.dead_stock +
    summary.healthy + summary.invalid;
  if (statusSum !== summary.total) {
    console.warn(
      `[analyzeRows] summary count mismatch: status counts sum to ${statusSum}` +
      ` but total is ${summary.total}. Check classification logic.`
    );
  }

  return {
    summary,
    topPriority,
    results,
    analyzedAt:    new Date(asOf).toISOString(),
    ruleVersion: RULE_VERSION,
    // The client-level ratios used (uppercase keys, as before). Class
    // overrides and ABC shares are in thresholdSet.
    thresholds: {
      CRITICAL_RATIO:   thresholdSet.ratios.critical_ratio,
      URGENT_RATIO:     thresholdSet.ratios.urgent_ratio,
      EXCESS_RATIO:     thresholdSet.ratios.excess_ratio,
      DEAD_STOCK_RATIO: thresholdSet.ratios.dead_stock_ratio,
      TOP_PRIORITY_MAX: cfg.TOP_PRIORITY_MAX,
    },
    thresholdSet,
    columnAliases: aliases,
    duplicateWarnings,
  };
}

module.exports = { analyzeRows, classifyRow, inventoryKey, normalizeUnit, safePositiveNumber, RULE_VERSION };
