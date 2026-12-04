'use strict';

// ---------------------------------------------------------------------------
// report.js — assembles the client report from a saved inventory run, the
// part view and the comparison with the previous run. Pure: no I/O.
//
// Every figure comes from the saved run's summary or rows, so the report
// always agrees with the app. The narrative is built from fixed templates;
// no AI is involved.
// ---------------------------------------------------------------------------

const STATUS_ORDER = ['Urgent Stockout Risk', 'Stockout Risk', 'No Movement', 'Potential Dead Stock', 'Excess Inventory', 'Healthy'];
const STATUS_LABELS = {
  'Urgent Stockout Risk': 'Urgent stockout risk', 'Stockout Risk': 'Below lead time', 'No Movement': 'No movement',
  'Potential Dead Stock': 'Possible dead stock', 'Excess Inventory': 'Excess', Healthy: 'Healthy',
  'No Usage Data': 'Zero usage', Invalid: 'Needs data',
};
const TOP_EXCEPTIONS = 25;

const usd = value => '$' + Math.round(value || 0).toLocaleString('en-US');
const count = value => Number(value || 0).toLocaleString('en-US');
const plural = (n, one, many) => `${count(n)} ${n === 1 ? one : many}`;
const round2 = value => Math.round(value * 100) / 100;

function sumBy(rows, field) {
  return round2(rows.reduce((total, row) => total + (Number.isFinite(row[field]) ? row[field] : 0), 0));
}

function narrative({ clientName, summary, ratios, partView, comparison }) {
  const lines = [];
  const priced = summary.priced_rows > 0;
  if (priced) {
    lines.push(`${clientName} carries ${usd(summary.total_value)} of inventory across ${plural(summary.total, 'row', 'rows')} in this file; ` +
      `${Math.round((summary.value_coverage || 0) * 100)}% of scored rows have a unit cost.`);
    lines.push(`The working-capital opportunity is ${usd(summary.opportunity_value)}: ${usd(summary.excess_value)} of stock above the ` +
      `${ratios.excess_ratio}× lead-time target and ${usd(summary.no_movement_value)} with no recorded usage.`);
  } else {
    lines.push(`This file has ${plural(summary.total, 'row', 'rows')} and no unit costs, so dollar figures are not available. ` +
      'Add a cost column or import the PFEP with unit costs to size the opportunity.');
  }
  lines.push(`${plural(summary.urgent_stockout, 'part is', 'parts are')} at urgent stockout risk and ` +
    `${count(summary.stockout_risk)} more ${summary.stockout_risk === 1 ? 'is' : 'are'} below lead time on the stock on hand.`);
  if (partView && partView.procurementRun) {
    const s = partView.summary;
    lines.push(`Counting open POs due inside the lead time, ${plural(s.shortage_net, 'shortage remains', 'shortages remain')}: ` +
      `${count(s.covered_by_po)} ${s.covered_by_po === 1 ? 'is' : 'are'} covered by open orders and ` +
      `${count(s.late_dependencies)} ${s.late_dependencies === 1 ? 'relies' : 'rely'} on orders that are already late.`);
  }
  if (partView && partView.pfep.parts) {
    const s = partView.summary;
    lines.push(`Against the PFEP, ${plural(s.below_min, 'part is', 'parts are')} below min, ${count(s.below_reorder_point)} below the reorder point ` +
      `and ${count(s.above_max)} above max${s.value_above_max ? ` (${usd(s.value_above_max)} of stock above max)` : ''}; ` +
      `${plural(s.drift, 'part has', 'parts have')} parameters that no longer match usage or lead time.`);
  }
  if (comparison && comparison.hasPrior) {
    const parts = [`Since ${comparison.priorFileName} (${String(comparison.priorUploadedAt).slice(0, 10)}):`,
      `${count(comparison.resolvedUrgent.length)} urgent shortages resolved and ${count(comparison.newUrgent.length)} new.`];
    if (comparison.valueSentence) parts.push(comparison.valueSentence);
    lines.push(parts.join(' '));
  }
  return lines;
}

/**
 * @param {object} input
 * @param {object} input.client      clients row
 * @param {object} input.run         saved inventory analysis_runs row (with results_json)
 * @param {object} [input.partView]  partViewFor() result, or null
 * @param {object} [input.comparison] compareRuns() result with prior run info, or null
 * @param {string} [input.preparedBy]
 * @param {string} [input.generatedAt] ISO timestamp
 */
function buildReport({ client, run, partView = null, comparison = null, preparedBy = '', generatedAt }) {
  const options = run.summary_json || {};
  const summary = options.counts || {};
  const rows = Array.isArray(run.results_json) ? run.results_json : [];
  const thresholdSet = options.thresholdSet || null;
  const ratios = thresholdSet?.ratios || {
    critical_ratio: options.thresholds?.CRITICAL_RATIO, urgent_ratio: options.thresholds?.URGENT_RATIO,
    excess_ratio: options.thresholds?.EXCESS_RATIO, dead_stock_ratio: options.thresholds?.DEAD_STOCK_RATIO,
  };
  const branding = client.branding || {};

  const valueByStatus = STATUS_ORDER.map(status => {
    const matching = rows.filter(row => row.status === status);
    const field = status === 'No Movement' || status === 'Healthy' ? 'value'
      : status === 'Potential Dead Stock' || status === 'Excess Inventory' ? 'excess_value' : 'shortage_value';
    return { status, label: STATUS_LABELS[status], count: matching.length, value: sumBy(matching, field), measure: field };
  });

  const topExceptions = rows
    .filter(row => row.status !== 'Healthy' && row.status !== 'Invalid' && row.status !== 'No Usage Data' && row.value_at_risk > 0)
    .sort((a, b) => b.value_at_risk - a.value_at_risk)
    .slice(0, TOP_EXCEPTIONS)
    .map(row => ({
      part_number: row.part_number, site: row.site || '', description: row.description || '', abc_class: row.abc_class || '',
      status: row.status, status_label: STATUS_LABELS[row.status] || row.status,
      on_hand: row.on_hand, coverage: row.coverage_raw ?? row.coverage, lead_time: row.lead_time,
      value_at_risk: round2(row.value_at_risk), recommended_action: row.recommended_action,
    }));
  // Shortages without cost still matter; list the most urgent unpriced ones too.
  const unpricedShortages = rows
    .filter(row => (row.status === 'Urgent Stockout Risk' || row.status === 'Stockout Risk') && !Number.isFinite(row.value_at_risk))
    .slice(0, 10)
    .map(row => ({ part_number: row.part_number, site: row.site || '', status_label: STATUS_LABELS[row.status],
      coverage: row.coverage_raw ?? row.coverage, lead_time: row.lead_time }));

  const pfepNeeded = partView && partView.pfep.parts;
  return {
    meta: {
      client: { id: client.id, name: client.name, code: client.code },
      prepared_for: branding.preparedFor || '',
      accent: /^#[0-9a-f]{6}$/i.test(branding.accent || '') ? branding.accent : '#08655E',
      prepared_by: preparedBy,
      generated_at: generatedAt || new Date().toISOString(),
      run: { id: run.id, file_name: run.file_name, analyzed_at: options.analyzedAt || run.uploaded_at, rows: summary.total ?? rows.length },
    },
    headline: {
      total_value: summary.total_value ?? null,
      opportunity_value: summary.opportunity_value ?? null,
      excess_value: summary.excess_value ?? null,
      no_movement_value: summary.no_movement_value ?? null,
      value_coverage: summary.value_coverage ?? 0,
      urgent: summary.urgent_stockout || 0,
      below_lead_time: summary.stockout_risk || 0,
      shortage_net: partView?.procurementRun ? partView.summary.shortage_net : null,
      no_movement: summary.no_movement || 0,
      priced: (summary.priced_rows || 0) > 0,
    },
    narrative: narrative({ clientName: client.name, summary, ratios, partView, comparison }),
    valueByStatus,
    topExceptions,
    unpricedShortages,
    abc: summary.abc || null,
    aging: summary.aging || [],
    partView: partView ? {
      procurementRun: partView.procurementRun, pfep: partView.pfep, summary: partView.summary,
      matching: partView.matching, warnings: partView.warnings,
      belowMin: pfepNeeded ? partView.parts.filter(part => part.compliance === 'Below min').slice(0, 15)
        .map(part => ({ part_number: part.part_number, site: part.site, on_hand: part.on_hand, min_qty: part.min_qty, net_status: part.net_status })) : [],
      lateDependencies: partView.parts.filter(part => part.late_dependencies > 0 && part.gross_status !== part.net_status).slice(0, 15)
        .map(part => ({ part_number: part.part_number, site: part.site, late_po: part.po_lines.filter(line => line.days_late > 0)
          .map(line => `${line.po_number} (${line.days_late} d late)`).join(', ') })),
    } : null,
    comparison: comparison && comparison.hasPrior ? {
      prior_file: comparison.priorFileName, prior_date: comparison.priorUploadedAt,
      new_urgent: comparison.newUrgent.length, resolved_urgent: comparison.resolvedUrgent.length,
      worsened: comparison.worsened.length, improved: comparison.improved.length,
      added: comparison.added.length, removed: comparison.removed.length,
      value_change: comparison.valueChange || null,
    } : null,
    dataGaps: {
      needs_data: summary.invalid || 0,
      zero_usage_no_stock: summary.no_usage || 0,
      missing_cost: summary.cost_sources?.missing ?? null,
      duplicates: options.duplicateCount || 0,
    },
    methodology: {
      rule_version: options.ruleVersion || 'legacy',
      ratios,
      class_overrides: thresholdSet ? Object.fromEntries(['A', 'B', 'C']
        .map(cls => [cls, Object.fromEntries(Object.entries(thresholdSet.byClass[cls] || {}).filter(([key, value]) => ratios[key] !== value))])
        .filter(([, overrides]) => Object.keys(overrides).length)) : {},
      abc_shares: thresholdSet?.abc || null,
      usage_period_days: options.usagePeriodDays || 1,
      lead_time_unit: options.leadTimeUnit || 'calendar_days',
      column_mapping: options.columnMapping || {},
      cost_sources: summary.cost_sources || null,
      part_match: partView?.matching?.mode || null,
      notes: [
        'Coverage is on-hand quantity divided by average daily usage, compared with the replenishment lead time.',
        `Urgent means coverage at or below ${Math.round((ratios.urgent_ratio || 0) * 100)}% of lead time; excess means more than ${ratios.excess_ratio}× lead time; possible dead stock means more than ${ratios.dead_stock_ratio}×.`,
        'Excess dollars count only the stock above the excess target, at unit cost. No-movement dollars are the full value of stock with no recorded usage.',
        'Shortage value is the usage value of the days by which coverage falls short of lead time.',
        'ABC classes rank parts by annual usage value (daily usage × 365 × unit cost).',
        partView?.procurementRun ? 'Open PO quantity is ordered minus received; lines without a due date or due after the lead time are not counted toward coverage.' : null,
        'Confirm open orders, allocations and demand in the ERP before acting on any single part.',
      ].filter(Boolean),
    },
  };
}

module.exports = { buildReport, STATUS_LABELS };
