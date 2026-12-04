'use strict';

// ---------------------------------------------------------------------------
// clients.js — client (engagement) lookup and resolution.
//
// Every saved run, PFEP part, PO line and mapping profile belongs to a client.
// The browser names the active client with the X-Client-Id header. When the
// header is absent the user's default client is used, created on first need,
// so self-serve accounts keep working without managing clients.
// ---------------------------------------------------------------------------

const { supabaseAdmin } = require('../../supabaseClient');

const CLIENT_COLUMNS = 'id, user_id, name, code, ai_enabled, thresholds, settings, branding, created_at, updated_at, closed_at';
const DEFAULT_CODE = 'DEFAULT';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = value => typeof value === 'string' && UUID_RE.test(value);

// Derives a short uppercase code such as "ACME" from a client name.
function codeFromName(name) {
  const letters = String(name || '').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const code = letters.slice(0, 16).replace(/-+$/g, '');
  return code.length >= 2 ? code : 'CLIENT';
}

async function getClient(userId, clientId) {
  if (!supabaseAdmin || !isUuid(clientId)) return null;
  const { data, error } = await supabaseAdmin.from('clients').select(CLIENT_COLUMNS)
    .eq('user_id', userId).eq('id', clientId).maybeSingle();
  if (error) throw new Error('Failed reading client.');
  return data || null;
}

async function listClients(userId) {
  const { data, error } = await supabaseAdmin.from('clients').select(CLIENT_COLUMNS)
    .eq('user_id', userId).order('created_at', { ascending: true });
  if (error) throw new Error('Failed reading clients.');
  return data || [];
}

// Returns the user's default client: the oldest open client, or a new
// "My company" client when the user has none.
async function ensureDefaultClient(userId) {
  const clients = await listClients(userId);
  const open = clients.filter(client => !client.closed_at);
  if (open.length) return open.find(client => client.code === DEFAULT_CODE) || open[0];
  const { error } = await supabaseAdmin.from('clients')
    .upsert({ user_id: userId, name: 'My company', code: DEFAULT_CODE }, { onConflict: 'user_id,code', ignoreDuplicates: true });
  if (error) throw new Error('Failed creating the default client.');
  const created = (await listClients(userId)).find(client => client.code === DEFAULT_CODE);
  if (!created) throw new Error('Failed creating the default client.');
  if (created.closed_at) {
    await supabaseAdmin.from('clients').update({ closed_at: null }).eq('id', created.id).eq('user_id', userId);
    created.closed_at = null;
  }
  return created;
}

// Resolves the client for a request from X-Client-Id, falling back to the
// default client. With { write: true } a closed client is refused, so no new
// data lands in an engagement that has ended. Returns { client } or
// { status, error }.
async function resolveClient(req, userId, { write = false } = {}) {
  if (!supabaseAdmin) return { status: 503, error: 'Client workspaces are unavailable.' };
  const requested = req.get('x-client-id');
  let client;
  if (requested) {
    client = await getClient(userId, requested);
    if (!client) return { status: 404, error: 'Client could not be found. Choose another client.' };
  } else {
    client = await ensureDefaultClient(userId);
  }
  if (write && client.closed_at) {
    return { status: 409, error: `${client.name} is closed. Reopen the client to add new data.` };
  }
  return { client };
}

// Express middleware factory: must run after requireAuth. Attaches req.client.
function withClient({ write = false } = {}) {
  return async (req, res, next) => {
    try {
      const { client, status, error } = await resolveClient(req, req.user.id, { write });
      if (!client) return res.status(status).json({ error });
      req.client = client;
      next();
    } catch (err) {
      next(err);
    }
  };
}

// The subset of a client safe and useful to return with analysis results.
function clientSummary(client) {
  return client ? { id: client.id, name: client.name, code: client.code } : null;
}

module.exports = {
  CLIENT_COLUMNS, DEFAULT_CODE, isUuid, codeFromName,
  getClient, listClients, ensureDefaultClient, resolveClient, withClient, clientSummary,
};
