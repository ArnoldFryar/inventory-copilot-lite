'use strict';

// ---------------------------------------------------------------------------
// parts routes — the joined part view for the active client.
//
// GET /parts       — page
// GET /api/parts   — inventory + open POs + PFEP joined on part number (Pro)
//   ?inventoryRun=<id>    saved inventory run (default: the client's latest)
//   ?procurementRun=<id>  saved procurement run (default: the client's latest)
// ---------------------------------------------------------------------------

const path = require('path');
const express = require('express');
const requireAuth = require('../middleware/requireAuth');
const { supabaseAdmin } = require('../../supabaseClient');
const { getPlanForUser } = require('../../plans');
const { withClient, clientSummary, isUuid } = require('../lib/clients');
const { resolveThresholds } = require('../lib/thresholds');
const { buildPartView } = require('../lib/partView');

const router = express.Router();
const RUN_COLUMNS = 'id, client_id, file_name, uploaded_at, part_count, summary_json, results_json, module_key';

// Loads a saved run for the client: the one named, or the latest of the module.
async function loadRun(userId, clientId, moduleKey, id) {
  let query = supabaseAdmin.from('analysis_runs').select(RUN_COLUMNS)
    .eq('user_id', userId).eq('client_id', clientId).eq('module_key', moduleKey);
  if (id) query = query.eq('id', id);
  const { data, error } = await query.order('uploaded_at', { ascending: false }).limit(1);
  if (error) throw new Error('Failed reading saved runs.');
  return data?.[0] || null;
}

async function loadPfep(userId, clientId) {
  const parts = [];
  const PAGE = 1000;
  for (let from = 0; from < 500_000; from += PAGE) {
    const { data, error } = await supabaseAdmin.from('pfep_parts')
      .select('part_number, part_description, supplier, abc_class, replenishment_method, lead_time_days, reorder_point, min_qty, max_qty, unit_of_measure, unit_cost, plant, imported_at')
      .eq('user_id', userId).eq('client_id', clientId).range(from, from + PAGE - 1);
    if (error) throw new Error('Failed reading the PFEP register.');
    parts.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return parts;
}

const runInfo = run => run ? { id: run.id, file_name: run.file_name, uploaded_at: run.uploaded_at, part_count: run.part_count } : null;

// Builds the part view for a client; shared with the client report.
async function partViewFor(userId, client, { inventoryRun, procurementRun } = {}) {
  const inventory = await loadRun(userId, client.id, 'inventory', inventoryRun);
  if (!inventory) return { error: 'Save an inventory run for this client to build the part view.', status: 404 };
  const procurement = await loadRun(userId, client.id, 'procurement', procurementRun);
  if (procurementRun && !procurement) return { error: 'That procurement run could not be found for this client.', status: 404 };
  const pfepParts = await loadPfep(userId, client.id);
  const pfepAsOf = pfepParts.reduce((latest, part) => (part.imported_at > latest ? part.imported_at : latest), '') || null;
  const summary = inventory.summary_json || {};
  const settings = client.settings || {};
  const view = buildPartView({
    inventoryRows: Array.isArray(inventory.results_json) ? inventory.results_json : [],
    poLines: Array.isArray(procurement?.results_json) ? procurement.results_json : [],
    pfepParts,
    thresholds: summary.thresholdSet || resolveThresholds(client.thresholds),
    inventoryAsOf: summary.analyzedAt || inventory.uploaded_at,
    poAsOf: procurement?.uploaded_at || null,
    pfepAsOf,
    settings: {
      partMatch: settings.part_match, staleDays: settings.stale_days, driftTolerance: settings.drift_tolerance,
    },
  });
  return {
    client: clientSummary(client),
    inventoryRun: runInfo(inventory),
    procurementRun: runInfo(procurement),
    pfep: { parts: pfepParts.length, asOf: pfepAsOf },
    ...view,
  };
}

router.get('/parts', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', '..', 'public', 'parts.html'));
});

router.get('/api/parts', requireAuth, withClient(), async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const plan = await getPlanForUser(req.user.id, supabaseAdmin);
    if (!plan.savedHistory) return res.status(403).json({ error: 'The part view is a Pro plan feature.' });
    const { inventoryRun, procurementRun } = req.query;
    if ((inventoryRun && !isUuid(inventoryRun)) || (procurementRun && !isUuid(procurementRun))) {
      return res.status(400).json({ error: 'Choose valid saved runs.' });
    }
    const result = await partViewFor(req.user.id, req.client, { inventoryRun, procurementRun });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.partViewFor = partViewFor;
