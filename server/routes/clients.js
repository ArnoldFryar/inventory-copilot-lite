'use strict';

// ---------------------------------------------------------------------------
// clients routes — client workspaces and saved column-mapping profiles.
//
// GET    /clients                         — client management page
// GET    /api/clients                     — list the user's clients
// POST   /api/clients                     — create a client            (Pro)
// PATCH  /api/clients/:id                 — rename, AI switch, settings (Pro)
// POST   /api/clients/:id/close           — close (read-only) a client  (Pro)
// POST   /api/clients/:id/reopen          — reopen a closed client      (Pro)
// DELETE /api/clients/:id                 — delete the client and ALL its data;
//                                           body { confirm: <client code> } (Pro)
// GET    /api/mapping-profiles?module=    — the active client's and global profiles
// POST   /api/mapping-profiles            — save a profile                (Pro)
// DELETE /api/mapping-profiles/:id        — delete a profile              (Pro)
// ---------------------------------------------------------------------------

const path = require('path');
const express = require('express');
const requireAuth = require('../middleware/requireAuth');
const { supabaseAdmin } = require('../../supabaseClient');
const { getPlanForUser } = require('../../plans');
const { forgetClient } = require('../lib/runSnapshots');
const {
  CLIENT_COLUMNS, isUuid, codeFromName, getClient, listClients, ensureDefaultClient, withClient,
} = require('../lib/clients');
const { validateThresholds } = require('../lib/thresholds');

const router = express.Router();
const PROFILE_COLUMNS = 'id, client_id, module_key, name, mapping, usage_period_days, lead_time_unit, worksheet, created_at, updated_at';
const MODULE_KEYS = new Set(['inventory', 'procurement', 'pfep']);

const handle = fn => (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  Promise.resolve(fn(req, res)).catch(next);
};

function unavailable(res) {
  if (supabaseAdmin) return false;
  res.status(503).json({ error: 'Client workspaces are unavailable.' });
  return true;
}

async function requirePro(req, res) {
  const plan = await getPlanForUser(req.user.id, supabaseAdmin);
  if (plan.savedHistory) return true;
  res.status(403).json({ error: 'Client workspaces are a Pro plan feature.' });
  return false;
}

// Part-view settings: how part numbers match across files, when PO or PFEP
// data counts as stale, and the tolerance for parameter drift.
function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'Client settings are invalid.' };
  const value = {};
  if (input.part_match !== undefined) {
    if (!['exact', 'normalized'].includes(input.part_match)) return { error: 'Part matching must be exact or normalized.' };
    value.part_match = input.part_match;
  }
  if (input.stale_days !== undefined && input.stale_days !== '') {
    const days = Number(input.stale_days);
    if (!Number.isInteger(days) || days < 1 || days > 365) return { error: 'Stale data limit must be 1 to 365 days.' };
    value.stale_days = days;
  }
  if (input.drift_tolerance !== undefined && input.drift_tolerance !== '') {
    const tolerance = Number(input.drift_tolerance);
    if (!(tolerance >= 0.05 && tolerance <= 2)) return { error: 'Drift tolerance must be between 0.05 and 2 (5% to 200%).' };
    value.drift_tolerance = tolerance;
  }
  return { value };
}

function cleanName(value, max) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
}

router.get('/clients', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', '..', 'public', 'clients.html'));
});

router.get('/api/clients', requireAuth, handle(async (req, res) => {
  if (unavailable(res)) return;
  await ensureDefaultClient(req.user.id);
  res.json({ clients: await listClients(req.user.id) });
}));

router.post('/api/clients', requireAuth, handle(async (req, res) => {
  if (unavailable(res) || !(await requirePro(req, res))) return;
  const name = cleanName(req.body?.name, 120);
  if (!name) return res.status(400).json({ error: 'Enter a client name.' });
  const requested = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
  if (requested && !/^[A-Z0-9-]{2,16}$/.test(requested)) {
    return res.status(400).json({ error: 'Use 2 to 16 letters, digits or dashes for the client code.' });
  }
  const existing = new Set((await listClients(req.user.id)).map(client => client.code));
  if (requested && existing.has(requested)) return res.status(409).json({ error: 'Another client already uses that code.' });
  let code = requested || codeFromName(name);
  for (let n = 2; existing.has(code); n++) code = codeFromName(name).slice(0, 13) + '-' + n;

  const { data, error } = await supabaseAdmin.from('clients').insert({
    user_id: req.user.id, name, code, ai_enabled: req.body?.ai_enabled === true,
  }).select(CLIENT_COLUMNS).single();
  if (error) throw new Error('Failed creating client.');
  res.status(201).json(data);
}));

router.patch('/api/clients/:id', requireAuth, handle(async (req, res) => {
  if (unavailable(res) || !(await requirePro(req, res))) return;
  const client = await getClient(req.user.id, req.params.id);
  if (!client) return res.status(404).json({ error: 'Client could not be found.' });
  const body = req.body || {};
  const update = { updated_at: new Date().toISOString() };
  if (body.name !== undefined) {
    update.name = cleanName(body.name, 120);
    if (!update.name) return res.status(400).json({ error: 'Enter a client name.' });
  }
  if (body.ai_enabled !== undefined) {
    if (typeof body.ai_enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether AI is on.' });
    update.ai_enabled = body.ai_enabled;
  }
  if (body.thresholds !== undefined) {
    const checked = validateThresholds(body.thresholds);
    if (checked.error) return res.status(400).json({ error: checked.error });
    update.thresholds = checked.value;
  }
  if (body.settings !== undefined) {
    const checked = validateSettings(body.settings);
    if (checked.error) return res.status(400).json({ error: checked.error });
    update.settings = checked.value;
  }
  if (body.branding !== undefined) {
    const accent = body.branding?.accent;
    if (accent !== undefined && accent !== '' && !/^#[0-9a-f]{6}$/i.test(String(accent))) {
      return res.status(400).json({ error: 'Use a six-digit hex colour such as #0F766E.' });
    }
    update.branding = { accent: accent || '', preparedFor: cleanName(body.branding?.preparedFor, 120) };
  }
  const { data, error } = await supabaseAdmin.from('clients').update(update)
    .eq('id', client.id).eq('user_id', req.user.id).select(CLIENT_COLUMNS).single();
  if (error) throw new Error('Failed updating client.');
  res.json(data);
}));

for (const [action, closedAt] of [['close', () => new Date().toISOString()], ['reopen', () => null]]) {
  router.post(`/api/clients/:id/${action}`, requireAuth, handle(async (req, res) => {
    if (unavailable(res) || !(await requirePro(req, res))) return;
    const client = await getClient(req.user.id, req.params.id);
    if (!client) return res.status(404).json({ error: 'Client could not be found.' });
    const { data, error } = await supabaseAdmin.from('clients')
      .update({ closed_at: closedAt(), updated_at: new Date().toISOString() })
      .eq('id', client.id).eq('user_id', req.user.id).select(CLIENT_COLUMNS).single();
    if (error) throw new Error('Failed updating client.');
    res.json(data);
  }));
}

// Deletes the client row. Foreign keys cascade to its saved runs (and their
// procurement children), PFEP parts and mapping profiles. The typed code is a
// guard against deleting the wrong engagement.
router.delete('/api/clients/:id', requireAuth, handle(async (req, res) => {
  if (unavailable(res) || !(await requirePro(req, res))) return;
  const client = await getClient(req.user.id, req.params.id);
  if (!client) return res.status(404).json({ error: 'Client could not be found.' });
  if (String(req.body?.confirm || '').trim().toUpperCase() !== client.code) {
    return res.status(400).json({ error: `Type the client code ${client.code} to confirm deletion.` });
  }
  // Child tables are deleted explicitly as well, so a database without the
  // cascade (or a mock) cannot leave orphaned client data behind.
  for (const table of ['procurement_action_items', 'procurement_insights', 'procurement_supplier_rollups',
    'procurement_po_lines', 'pfep_parts', 'mapping_profiles', 'analysis_runs']) {
    const { error } = await supabaseAdmin.from(table).delete().eq('user_id', req.user.id).eq('client_id', client.id);
    if (error) throw new Error('Failed deleting client data.');
  }
  const { error } = await supabaseAdmin.from('clients').delete().eq('id', client.id).eq('user_id', req.user.id);
  if (error) throw new Error('Failed deleting client.');
  forgetClient(req.user.id, client.id);
  res.status(204).end();
}));

// ── Mapping profiles ───────────────────────────────────────────────────────

function validProfile(body) {
  const name = cleanName(body?.name, 80);
  if (!name) return { error: 'Enter a profile name.' };
  const moduleKey = body.module_key || 'inventory';
  if (!MODULE_KEYS.has(moduleKey)) return { error: 'Choose a module for this profile.' };
  const mapping = body.mapping;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping) || !Object.keys(mapping).length ||
    Object.entries(mapping).some(([key, value]) => !/^[a-z_]{2,40}$/.test(key) || typeof value !== 'string' || value.length > 200) ||
    JSON.stringify(mapping).length > 8000) {
    return { error: 'The column mapping is invalid.' };
  }
  const usage = body.usage_period_days === undefined ? 1 : Number(body.usage_period_days);
  if (!Number.isInteger(usage) || usage < 1 || usage > 3660) return { error: 'Usage period must be 1 to 3660 days.' };
  const leadTimeUnit = body.lead_time_unit || 'calendar_days';
  if (!['calendar_days', 'calendar_weeks', 'unavailable'].includes(leadTimeUnit)) return { error: 'Choose a lead-time unit.' };
  const worksheet = body.worksheet ? cleanName(body.worksheet, 120) : null;
  return { value: { name, module_key: moduleKey, mapping, usage_period_days: usage, lead_time_unit: leadTimeUnit, worksheet } };
}

router.get('/api/mapping-profiles', requireAuth, withClient(), handle(async (req, res) => {
  const moduleKey = MODULE_KEYS.has(req.query.module) ? req.query.module : 'inventory';
  const { data, error } = await supabaseAdmin.from('mapping_profiles').select(PROFILE_COLUMNS)
    .eq('user_id', req.user.id).eq('module_key', moduleKey).order('name', { ascending: true });
  if (error) throw new Error('Failed reading mapping profiles.');
  const profiles = (data || []).filter(profile => !profile.client_id || profile.client_id === req.client.id)
    .map(profile => ({ ...profile, scope: profile.client_id ? 'client' : 'global' }));
  res.json({ profiles });
}));

router.post('/api/mapping-profiles', requireAuth, withClient({ write: true }), handle(async (req, res) => {
  if (!(await requirePro(req, res))) return;
  const checked = validProfile(req.body);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const row = { ...checked.value, user_id: req.user.id, client_id: req.body.global === true ? null : req.client.id };
  const { data, error } = await supabaseAdmin.from('mapping_profiles').insert(row).select(PROFILE_COLUMNS).single();
  if (error) throw new Error('Failed saving mapping profile.');
  res.status(201).json({ ...data, scope: data.client_id ? 'client' : 'global' });
}));

router.delete('/api/mapping-profiles/:id', requireAuth, handle(async (req, res) => {
  if (unavailable(res) || !(await requirePro(req, res))) return;
  if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Profile could not be found.' });
  const { error } = await supabaseAdmin.from('mapping_profiles').delete()
    .eq('id', req.params.id).eq('user_id', req.user.id);
  if (error) throw new Error('Failed deleting mapping profile.');
  res.status(204).end();
}));

module.exports = router;
