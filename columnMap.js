'use strict';

// ---------------------------------------------------------------------------
// OpsCopilot-Lite — column alias mapping
//
// ERP systems export inventory data under wildly inconsistent column names.
// This module resolves incoming CSV headers to the four canonical field names
// the analyzer expects, without requiring users to rename their file first.
//
// Design:
//   ALIASES[canonicalName] = [ordered list of known variations]
//   All variations are stored and matched lower-cased + trimmed.
//   The canonical name itself is always the first entry so the exact-match
//   fast-path falls through naturally.
//
// Resolution order per field:
//   1. Walk ALIASES[canonical] top-to-bottom.
//   2. First variation whose normalised form appears in the CSV wins.
//   3. If no variation matches → field is "missing"; server returns 422 with
//      all accepted names listed so the user knows exactly what to rename.
//
// To add a new alias: append it to the relevant array below.  No other file
// needs to change.
// ---------------------------------------------------------------------------

const ALIASES = {

  part_number: [
    // ── Canonical ──────────────────────────────────────────────────────────
    'part_number',
    // ── Common ERP / MRP variations ───────────────────────────────────────
    'part no',   'part no.',  'partno',  'part number',  'partnumber',
    'item',      'item_number', 'item no', 'item no.',  'itemnumber', 'item number',
    'material',  'material_number', 'material number', 'mat no', 'mat_no',
    'sku',
    'product',   'product_number', 'product no', 'product number',
    'component',
    'part',
    'part id',   'part_id',
  ],

  on_hand: [
    // ── Canonical ──────────────────────────────────────────────────────────
    'on_hand',
    // ── Common ERP / MRP variations ───────────────────────────────────────
    'on hand',   'onhand',
    'qty on hand', 'qty_on_hand', 'quantity on hand', 'quantity_on_hand',
    'quantity',  'qty',
    'oh',        'qoh',
    'stock',     'stock_qty',   'stock qty',   'current_stock',  'current stock',
    'inventory',
    'available', 'available_qty', 'available qty', 'available to promise', 'atp',
    'balance',   'stock_balance', 'stock balance',
    'unrestricted', 'unrestricted stock',   // SAP EWM term
    'on-hand',   'on-hand qty',
  ],

  daily_usage: [
    // ── Canonical ──────────────────────────────────────────────────────────
    'daily_usage',
    // ── Common ERP / MRP variations ───────────────────────────────────────
    'daily usage',
    'avg daily usage',  'avg_daily_usage',  'average_daily_usage', 'average daily usage',
    'usage_per_day',    'usage per day',
    'demand_per_day',   'demand per day',
    'avg_demand',       'average demand',    'avg demand',
    'daily_demand',     'daily demand',
    'consumption',      'daily_consumption', 'daily consumption',
    'adu',              // Average Daily Usage — standard DDMRP / MRP term
    'avg usage',        'average usage',
    'usage rate',       'usage_rate',
    'demand rate',      'demand_rate',
  ],

  lead_time: [
    // ── Canonical ──────────────────────────────────────────────────────────
    'lead_time',
    // ── Common ERP / MRP variations ───────────────────────────────────────
    'lead time',     'leadtime',
    'lt_days',       'lt days',   'lt',
    'replenishment_lead_time',  'replenishment lead time',
    'vendor lead time',         'vendor_lead_time',
    'supplier lead time',       'supplier_lead_time',
    'procurement_lead_time',    'procurement lead time',
    'resupply_days',            'resupply days',
    'days_to_receive',          'days to receive',
    'purchasing lead time',     'purchasing_lead_time',
    'planned lead time',        'planned_lead_time',
    'lt (days)',                'lead time (days)',
    'lead time days',
  ],

  // ── Optional field — not required for analysis but enriches AI helpers ──
  site: ['site', 'location', 'warehouse', 'plant', 'warehouse code', 'site code'],
  uom: ['uom', 'stock uom', 'unit of measure', 'inventory uom', 'base unit'],
  usage_uom: ['usage uom', 'consumption uom', 'demand uom'],
  description: ['description', 'item description', 'part description', 'material description'],

  // Cost per stocking unit. Plain "cost" is accepted but flagged for review
  // because it can mean extended cost in some exports.
  unit_cost: [
    'unit_cost', 'unit cost', 'unit cost (usd)', 'cost each', 'cost per unit', 'cost/unit',
    'std cost', 'std_cost', 'standard cost', 'standard_cost', 'std unit cost',
    'avg cost', 'avg_cost', 'average cost', 'average_cost', 'moving average price', 'map',
    'cost',
  ],

  // Extended (total) inventory value; unit cost is derived from it when no
  // unit cost column exists (for example SAP stock reports).
  extended_value: [
    'extended_value', 'extended value', 'ext value', 'ext. value', 'extended cost',
    'inventory value', 'stock value', 'total value', 'value unrestricted', 'on hand value', 'on-hand value',
  ],

  last_issue_date: [
    'last_issue_date', 'last issue date', 'last issue', 'last issued', 'last usage date', 'last used',
    'last consumption date', 'last movement date', 'last movement', 'last activity date',
  ],
  last_receipt_date: [
    'last_receipt_date', 'last receipt date', 'last receipt', 'last received', 'last receipt dt',
  ],

  supplier: [
    'supplier',
    'supplier_name',  'supplier name',
    'vendor',         'vendor_name',   'vendor name',
    'vendor_code',    'vendor code',
    'supplier_code',  'supplier code',
    'source',         'source_name',   'source name',
    'mfg',            'manufacturer',  'manufacturer_name',  'manufacturer name',
  ],

};

// Fields that MUST be present for analysis to proceed.
// 'supplier' is intentionally excluded — it's optional enrichment.
const REQUIRED_FIELDS = ['part_number', 'on_hand', 'daily_usage', 'lead_time'];

// ---------------------------------------------------------------------------
// resolveHeaders
// Maps raw CSV header keys to canonical field names using the alias table.
//
// Parameters:
//   rawKeys : string[]   — the header names exactly as they appear in the CSV
//
// Returns:
//   {
//     mapping : { [canonical]: rawKey }  — all resolved fields
//     aliases : { [canonical]: rawKey }  — only fields resolved via an alias
//                                          (i.e., not named exactly canonical)
//     missing : string[]                 — canonical fields with no match
//   }
//
// The caller (analyzeRows) uses `mapping` as the lookup table for every row.
// The caller (server.js) uses `missing` to return a 422 with helpful hints.
// The response includes `aliases` so the frontend can log what was remapped.
// ---------------------------------------------------------------------------
function resolveHeaders(rawKeys) {
  // Build a normalised-form → original-key lookup once for the whole batch.
  const normalised = Object.create(null);
  for (const k of rawKeys) {
    normalised[k.trim().toLowerCase()] = k;
  }

  const mapping = Object.create(null);
  const aliases  = Object.create(null);
  const missing  = [];

  for (const [canonical, variations] of Object.entries(ALIASES)) {
    let resolved   = null;
    let resolvedBy = null;

    for (const alias of variations) {
      const orig = normalised[alias];   // alias is already lower-cased
      if (orig !== undefined) {
        resolved   = orig;
        resolvedBy = alias;
        break;
      }
    }

    if (resolved !== null) {
      mapping[canonical] = resolved;
      // Record alias only when the raw header wasn't already the canonical name.
      if (resolvedBy !== canonical) {
        aliases[canonical] = resolved;   // human-readable: the raw header
      }
    } else if (REQUIRED_FIELDS.includes(canonical)) {
      missing.push(canonical);
    }
  }

  const candidates = Object.fromEntries(Object.entries(ALIASES).map(([key, names]) => [
    key, rawKeys.filter(header => names.includes(header.trim().toLowerCase())),
  ]));
  return { mapping, aliases, missing, candidates };
}

// ---------------------------------------------------------------------------
// acceptedNames
// Returns a concise human-readable string listing accepted aliases for a
// field.  Used in 422 error messages so users know exactly what to rename.
// Shows the canonical name plus up to 8 common alternatives to keep the
// message scannable.
// ---------------------------------------------------------------------------
function acceptedNames(canonical) {
  const all = ALIASES[canonical] || [canonical];
  // Always show canonical + first 7 aliases (the most common ones).
  const shown = all.slice(0, 8);
  const rest  = all.length - shown.length;
  const list  = shown.join(', ');
  return rest > 0 ? `${list} (+ ${rest} more)` : list;
}

module.exports = { ALIASES, REQUIRED_FIELDS, resolveHeaders, acceptedNames };
