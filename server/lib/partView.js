'use strict';

// ---------------------------------------------------------------------------
// partView.js — joins one client's inventory run, open PO lines and PFEP
// register on part number. Pure and deterministic: no I/O.
//
// For every inventory row it adds:
//   net coverage   (on hand + open PO quantity due inside the lead time) / usage,
//                  reclassified with the same thresholds as the inventory run
//   PO dependency  the open lines counted, and which of them are already late
//   PFEP compliance below reorder point, below min, above max (with dollars),
//                  within range, or no parameters
//   parameter drift reorder point vs lead time x usage, PFEP vs file lead time,
//                  and unit mismatches, beyond a tolerance
//
// Part numbers match exactly by default (case-sensitive, leading zeros kept),
// the same rule as run comparisons. A client can choose "normalized" matching
// (upper case, letters and digits only, leading zeros dropped) when its
// systems format part numbers differently. Site matches PO plant and PFEP
// plant when both sides have one.
// ---------------------------------------------------------------------------

const { classifyRow, normalizeUnit } = require('../../analyzer');
const { resolveThresholds } = require('./thresholds');

const DAY_MS = 86_400_000;
const SHORTAGE = new Set(['Urgent Stockout Risk', 'Stockout Risk']);
const DEFAULTS = { staleDays: 7, driftTolerance: 0.25, partMatch: 'exact' };

function normalizePart(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+(?=.)/, '');
}

function keyFor(part, mode) {
  const text = String(part ?? '').trim();
  return mode === 'normalized' ? normalizePart(text) : text;
}

const siteKey = value => String(value || '').trim().toUpperCase();
const sitesMatch = (a, b) => !siteKey(a) || !siteKey(b) || siteKey(a) === siteKey(b);
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const round = (value, places = 2) => value === null || value === undefined || !Number.isFinite(value) ? null
  : Math.round(value * 10 ** places) / 10 ** places;

function daysBetween(fromIso, toIso) {
  const a = Date.parse(String(fromIso).slice(0, 10) + 'T00:00:00Z');
  const b = Date.parse(String(toIso).slice(0, 10) + 'T00:00:00Z');
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / DAY_MS) : null;
}

// Open quantity on a PO line, or null when it cannot be known.
function openQuantity(line) {
  if (line.delivery_status === 'cancelled') return 0;
  const ordered = Number(line.quantity_ordered);
  if (line.quantity_ordered === null || line.quantity_ordered === undefined || !Number.isFinite(ordered)) return null;
  const received = Number(line.quantity_received);
  const open = ordered - (Number.isFinite(received) ? received : 0);
  return open > 0 ? open : 0;
}

function indexBy(items, keyOf) {
  const index = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!key) continue;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(item);
  }
  return index;
}

function complianceFor(row, pfep) {
  if (!pfep) return { compliance: 'No PFEP record', value_above_max: null };
  const onHand = row.on_hand;
  const min = pfep.min_qty === null || pfep.min_qty === undefined ? null : Number(pfep.min_qty);
  const max = pfep.max_qty === null || pfep.max_qty === undefined ? null : Number(pfep.max_qty);
  const rop = pfep.reorder_point === null || pfep.reorder_point === undefined ? null : Number(pfep.reorder_point);
  if (onHand === null) return { compliance: 'On hand unknown', value_above_max: null };
  if (min === null && max === null && rop === null) return { compliance: 'No parameters', value_above_max: null };
  if (min !== null && onHand < min) return { compliance: 'Below min', value_above_max: null };
  if (rop !== null && onHand < rop) return { compliance: 'Below reorder point', value_above_max: null };
  if (max !== null && onHand > max) {
    const cost = Number.isFinite(row.unit_cost) ? row.unit_cost : Number(pfep.unit_cost);
    return { compliance: 'Above max', value_above_max: Number.isFinite(cost) ? round((onHand - max) * cost) : null };
  }
  return { compliance: 'Within range', value_above_max: null };
}

function driftFor(row, pfep, tolerance) {
  const flags = [];
  if (!pfep) return flags;
  const rop = pfep.reorder_point === null || pfep.reorder_point === undefined ? null : Number(pfep.reorder_point);
  const lead = row.lead_time;
  const usage = row.daily_usage;
  if (rop !== null && lead > 0 && usage > 0) {
    const expected = lead * usage;
    const gap = (rop - expected) / expected;
    if (Math.abs(gap) > tolerance) {
      flags.push({
        type: gap < 0 ? 'reorder_point_low' : 'reorder_point_high',
        message: `Reorder point ${rop} vs ${round(expected, 1)} needed over the ${round(lead, 1)}-day lead time (${gap > 0 ? '+' : ''}${Math.round(gap * 100)}%)`,
        gap: round(gap, 3),
      });
    }
  }
  const pfepLead = pfep.lead_time_days === null || pfep.lead_time_days === undefined ? null : Number(pfep.lead_time_days);
  if (pfepLead > 0 && lead > 0) {
    const gap = (pfepLead - lead) / lead;
    if (Math.abs(gap) > tolerance) {
      flags.push({
        type: 'lead_time_mismatch',
        message: `PFEP lead time ${pfepLead} days vs ${round(lead, 1)} days in the inventory file`,
        gap: round(gap, 3),
      });
    }
  }
  if (pfep.unit_of_measure && row.uom && normalizeUnit(pfep.unit_of_measure) !== normalizeUnit(row.uom)) {
    flags.push({ type: 'unit_mismatch', message: `PFEP unit ${pfep.unit_of_measure} vs ${row.uom} in the inventory file` });
  }
  return flags;
}

function staleness(label, sourceDate, inventoryDate, staleDays) {
  if (!sourceDate || !inventoryDate) return null;
  const age = daysBetween(sourceDate, inventoryDate);
  if (age === null || age <= staleDays) return null;
  return { source: label, days: age, message: `${label} data is ${age} days older than the inventory run.` };
}

/**
 * @param {object} input
 * @param {object[]} input.inventoryRows  saved inventory results_json rows
 * @param {object[]} [input.poLines]      scored PO lines from a procurement run
 * @param {object[]} [input.pfepParts]    pfep_parts rows for the client
 * @param {object}   [input.thresholds]   resolveThresholds() output
 * @param {string}   input.inventoryAsOf  ISO date of the inventory run
 * @param {string}   [input.poAsOf]       ISO date of the procurement run
 * @param {string}   [input.pfepAsOf]     latest PFEP import date
 * @param {object}   [input.settings]     { staleDays, driftTolerance, partMatch }
 */
function buildPartView(input) {
  const supplied = Object.entries(input.settings || {}).filter(([, value]) => value !== undefined && value !== null);
  const settings = { ...DEFAULTS, ...Object.fromEntries(supplied) };
  const mode = settings.partMatch === 'normalized' ? 'normalized' : 'exact';
  const thresholds = input.thresholds || resolveThresholds();
  const inventoryRows = (input.inventoryRows || []).filter(row => row.part_number && row.part_number !== '(no part number)');
  const poLines = input.poLines || [];
  const pfepParts = input.pfepParts || [];
  const asOfIso = String(input.inventoryAsOf || new Date().toISOString()).slice(0, 10);
  const asOfMs = Date.parse(asOfIso + 'T00:00:00Z');

  const poIndex = indexBy(poLines, line => keyFor(line.item_code, mode));
  const pfepIndex = indexBy(pfepParts, part => keyFor(part.part_number, mode));

  let linesWithoutQuantity = 0;
  let linesWithoutDate = 0;
  const parts = inventoryRows.map(row => {
    const key = keyFor(row.part_number, mode);
    const pfep = (pfepIndex.get(key) || []).find(part => sitesMatch(part.plant, row.site)) || null;
    const lines = (poIndex.get(key) || []).filter(line => sitesMatch(line.plant, row.site));

    const windowEnd = row.lead_time > 0 ? isoDay(asOfMs + row.lead_time * DAY_MS) : null;
    const counted = [];
    const outside = [];
    let openInWindow = 0;
    let openTotal = 0;
    for (const line of lines) {
      const open = openQuantity(line);
      const due = line.confirmed_date || line.requested_date || null;
      if (open === null) { linesWithoutQuantity++; continue; }
      if (open <= 0) continue;
      openTotal += open;
      const ref = {
        po_number: line.po_number, line_number: line.line_number || null, supplier: line.supplier || null,
        open_qty: round(open, 3), due_date: due, delivery_status: line.delivery_status,
        days_late: due && due < asOfIso ? daysBetween(due, asOfIso) : 0,
      };
      if (!due) { linesWithoutDate++; outside.push({ ...ref, reason: 'No due date' }); continue; }
      if (windowEnd && due <= windowEnd) { openInWindow += open; counted.push(ref); } else outside.push({ ...ref, reason: 'Due after the lead time' });
    }

    const usage = row.daily_usage;
    const scorable = row.status !== 'Invalid' && row.on_hand !== null && usage !== null && row.lead_time > 0;
    let net = { net_status: row.status, net_coverage: row.coverage_raw ?? null };
    if (scorable && usage > 0) {
      const ratios = (row.abc_class && thresholds.byClass[row.abc_class]) || thresholds.ratios;
      const classified = classifyRow(row.on_hand + openInWindow, usage, row.lead_time, ratios);
      net = { net_status: classified.status, net_coverage: classified.coverage_raw ?? null };
    }
    const lateDependencies = counted.filter(ref => ref.days_late > 0);
    const coveredByPo = SHORTAGE.has(row.status) && !SHORTAGE.has(net.net_status);
    const { compliance, value_above_max: valueAboveMax } = complianceFor(row, pfep);

    return {
      row_id: row.row_id, part_number: row.part_number, site: row.site || '', uom: row.uom || '',
      description: row.description || pfep?.part_description || '', supplier: row.supplier || pfep?.supplier || '',
      abc_class: row.abc_class || pfep?.abc_class || null,
      on_hand: row.on_hand, daily_usage: usage, lead_time: row.lead_time, unit_cost: row.unit_cost ?? null,
      value: row.value ?? null, value_at_risk: row.value_at_risk ?? null,
      gross_status: row.status, gross_coverage: row.coverage_raw ?? null,
      net_status: net.net_status, net_coverage: round(net.net_coverage, 3),
      open_qty_in_window: round(openInWindow, 3), open_qty_total: round(openTotal, 3),
      covered_by_po: coveredByPo, po_lines: counted, po_lines_outside: outside, late_dependencies: lateDependencies.length,
      pfep_found: Boolean(pfep), min_qty: pfep?.min_qty ?? null, max_qty: pfep?.max_qty ?? null,
      reorder_point: pfep?.reorder_point ?? null, pfep_lead_time: pfep?.lead_time_days ?? null,
      replenishment_method: pfep?.replenishment_method || null,
      compliance, value_above_max: valueAboveMax,
      drift: driftFor(row, pfep, settings.driftTolerance),
    };
  });

  // ── Match rates and format-mismatch hints ────────────────────────────────
  const inventoryKeys = new Set(inventoryRows.map(row => keyFor(row.part_number, mode)));
  const pfepKeys = new Set(pfepParts.map(part => keyFor(part.part_number, mode)));
  const poKeys = new Set(poLines.map(line => keyFor(line.item_code, mode)).filter(Boolean));
  const unmatchedInventory = [...inventoryKeys].filter(key => !pfepKeys.has(key));
  const unmatchedPfep = [...pfepKeys].filter(key => !inventoryKeys.has(key));
  let normalizedWouldMatch = 0;
  const hintExamples = [];
  if (mode === 'exact' && pfepParts.length) {
    const pfepByNormal = new Map(pfepParts.map(part => [normalizePart(part.part_number), part.part_number]));
    for (const key of unmatchedInventory) {
      const other = pfepByNormal.get(normalizePart(key));
      if (other !== undefined) {
        normalizedWouldMatch++;
        if (hintExamples.length < 5) hintExamples.push({ inventory: key, pfep: other });
      }
    }
  }

  const shortageGross = parts.filter(part => SHORTAGE.has(part.gross_status)).length;
  const shortageNet = parts.filter(part => SHORTAGE.has(part.net_status)).length;
  const sumField = (list, field) => round(list.reduce((total, part) => total + (Number.isFinite(part[field]) ? part[field] : 0), 0));
  const aboveMax = parts.filter(part => part.compliance === 'Above max');

  const warnings = [
    staleness('Open PO', input.poAsOf, input.inventoryAsOf, settings.staleDays),
    staleness('PFEP', input.pfepAsOf, input.inventoryAsOf, settings.staleDays),
  ].filter(Boolean);
  if (!poLines.length) warnings.push({ source: 'Open PO', message: 'No procurement run is loaded for this client, so net coverage equals on-hand coverage.' });
  if (!pfepParts.length) warnings.push({ source: 'PFEP', message: 'No PFEP register is loaded for this client, so compliance and drift are unavailable.' });
  if (linesWithoutQuantity) warnings.push({ source: 'Open PO', message: `${linesWithoutQuantity} matching PO lines have no ordered quantity and were not counted.` });

  return {
    asOf: asOfIso,
    settings: { ...settings, partMatch: mode },
    parts,
    summary: {
      parts: parts.length,
      shortage_gross: shortageGross,
      shortage_net: shortageNet,
      urgent_gross: parts.filter(part => part.gross_status === 'Urgent Stockout Risk').length,
      urgent_net: parts.filter(part => part.net_status === 'Urgent Stockout Risk').length,
      covered_by_po: parts.filter(part => part.covered_by_po).length,
      late_dependencies: parts.filter(part => part.late_dependencies > 0 && SHORTAGE.has(part.gross_status)).length,
      below_min: parts.filter(part => part.compliance === 'Below min').length,
      below_reorder_point: parts.filter(part => part.compliance === 'Below reorder point').length,
      above_max: aboveMax.length,
      value_above_max: sumField(aboveMax, 'value_above_max'),
      within_range: parts.filter(part => part.compliance === 'Within range').length,
      drift: parts.filter(part => part.drift.length).length,
      lines_without_date: linesWithoutDate,
    },
    matching: {
      mode,
      inventory_parts: inventoryKeys.size,
      pfep_parts: pfepKeys.size,
      pfep_match_rate: inventoryKeys.size ? round((inventoryKeys.size - unmatchedInventory.length) / inventoryKeys.size, 4) : 0,
      po_match_rate: inventoryKeys.size ? round([...inventoryKeys].filter(key => poKeys.has(key)).length / inventoryKeys.size, 4) : 0,
      unmatched_inventory_examples: unmatchedInventory.slice(0, 5),
      unmatched_pfep_examples: unmatchedPfep.slice(0, 5),
      normalized_would_match: normalizedWouldMatch,
      normalized_examples: hintExamples,
    },
    warnings,
  };
}

module.exports = { buildPartView, normalizePart, openQuantity };
