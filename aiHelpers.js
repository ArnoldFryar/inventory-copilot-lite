'use strict';

// ---------------------------------------------------------------------------
// OpsCopilot-Lite — AI Helper Actions
//
// Optional, premium AI-generated drafts downstream of the deterministic
// triage engine.  These helpers NEVER reclassify parts or change thresholds.
// They take the current run's actual data as structured input and produce
// human-reviewable text: supplier emails, escalation summaries, and meeting
// talking points.
//
// Provider: OpenAI chat completions API (gpt-4o-mini by default).
// The provider is swappable via AI_PROVIDER env var in future.
//
// Every prompt is self-contained, auditable, and grounded in real data.
// ---------------------------------------------------------------------------

/**
 * AI provider configuration.
 * All values come from environment variables so no secrets are hard-coded.
 */
const AI_CONFIG = {
  apiKey:  (process.env.OPENAI_API_KEY || '').trim(),
  // AI_MODEL, when set, overrides the per-helper model in server/ai/config.js
  // MODEL_MAP (useful in dev/demo). When unset, MODEL_MAP chooses the model and
  // `model` is only the final fallback.
  modelOverride: (process.env.AI_MODEL || '').trim(),
  model:   (process.env.AI_MODEL       || 'gpt-4.1').trim(),
  baseUrl: (process.env.AI_BASE_URL    || 'https://api.openai.com/v1').trim(),
};

const aiConfigured = Boolean(AI_CONFIG.apiKey);

const { getSystemPrompt } = require('./server/ai/prompts');

// ---------------------------------------------------------------------------
// Helper-type registry — one entry per premium action.
// Each entry defines how to shape the run data into a prompt.
// ---------------------------------------------------------------------------

const HELPER_TYPES = {
  expedite_email: {
    label:       'Supplier Expedite Email',
    description: 'Draft email requesting expedited delivery for urgent/critical parts.',
  },
  escalation_summary: {
    label:       'Internal Escalation Summary',
    description: 'Concise internal summary for escalating supply risk to leadership.',
  },
  meeting_talking_points: {
    label:       'Meeting Talking Points',
    description: 'Structured talking points for materials review meetings.',
  },
};

const VALID_HELPER_TYPES = new Set(Object.keys(HELPER_TYPES));

// ---------------------------------------------------------------------------
// Input shaping — extract only what the prompt needs from a run's data.
// This keeps the token count manageable and prevents leaking extraneous
// data into the LLM context.
// ---------------------------------------------------------------------------

/**
 * Builds the structured context object sent into every prompt.
 *
 * @param {object} opts
 * @param {object} opts.summary   — summary counts from analyzeRows
 * @param {Array}  opts.results   — RowResult array (may be truncated)
 * @param {Array}  opts.topPriority — top-priority items
 * @param {string} opts.analyzedAt — ISO timestamp
 * @param {object} opts.thresholds — classification thresholds
 * @param {object} [businessCtx]  — optional { company, supplier, urgency, notes }
 * @returns {object} shaped context for prompt interpolation
 */
function shapeInput({ summary, results, topPriority, analyzedAt, thresholds }, businessCtx) {
  // Cap how many results we feed to the LLM — keeps prompt bounded.
  const MAX_ITEMS = 30;
  const urgentParts = (results || [])
    .filter(r => r.status === 'Urgent Stockout Risk' || r.status === 'Stockout Risk')
    .slice(0, MAX_ITEMS);

  const excessParts = (results || [])
    .filter(r => r.status === 'Excess Inventory' || r.status === 'Potential Dead Stock')
    .slice(0, MAX_ITEMS);

  // Build a compact context block from optional business metadata.
  const bc = businessCtx || {};
  const contextLines = [];
  if (bc.company)  contextLines.push(`Company: ${String(bc.company).slice(0, 100)}`);
  if (bc.supplier) contextLines.push(`Supplier: ${String(bc.supplier).slice(0, 100)}`);
  if (bc.urgency)  contextLines.push(`Urgency: ${String(bc.urgency).slice(0, 40)}`);
  if (bc.notes)    contextLines.push(`Notes: ${String(bc.notes).slice(0, 300)}`);
  const contextBlock = contextLines.length
    ? 'Context:\n' + contextLines.map(l => '- ' + l).join('\n')
    : '';

  const selectedParts = Array.isArray(bc.selectedParts)
    ? bc.selectedParts.slice(0, 100).map(simplifyRow)
    : null;
  const supplierGroups = sanitizeSupplierGroups(bc.supplierGroups);

  return {
    analyzedAt:   analyzedAt || new Date().toISOString(),
    total:        summary?.total        ?? 0,
    urgentCount:  summary?.urgent_stockout ?? 0,
    stockoutCount: summary?.stockout_risk ?? 0,
    excessCount:  summary?.excess        ?? 0,
    deadStockCount: summary?.dead_stock   ?? 0,
    healthyCount: summary?.healthy       ?? 0,
    noUsageCount: summary?.no_usage      ?? 0,
    invalidCount: summary?.invalid       ?? 0,
    topPriority:  (topPriority || []).slice(0, 10).map(simplifyRow),
    urgentParts:  urgentParts.map(simplifyRow),
    excessParts:  excessParts.map(simplifyRow),
    thresholds,
    contextBlock,
    // Pass through client-selected parts and supplier groups (if any)
    selectedParts,
    supplierGroups,
  };
}

function safeText(value, maxLength) {
  return value === undefined || value === null
    ? ''
    : String(value).slice(0, maxLength);
}

function safeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Strip a RowResult down to the fields the LLM needs. */
function simplifyRow(r) {
  r = r || {};
  return {
    part_number: safeText(r.part_number, 100),
    supplier:    safeText(r.supplier, 100),
    status:      safeText(r.status, 60),
    severity:    safeText(r.severity, 20),
    coverage:    safeNumber(r.coverage),
    on_hand:     safeNumber(r.on_hand),
    daily_usage: safeNumber(r.daily_usage),
    lead_time:   safeNumber(r.lead_time),
    reason:      safeText(r.reason, 500),
  };
}

function sanitizeSupplierGroups(groups) {
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) return null;

  const clean = Object.create(null);
  Object.entries(groups).slice(0, 25).forEach(([supplier, parts]) => {
    if (!Array.isArray(parts)) return;
    clean[safeText(supplier, 100)] = parts.slice(0, 100).map(simplifyRow);
  });
  return Object.keys(clean).length ? clean : null;
}

// ---------------------------------------------------------------------------
// Prompt builders — one per helper type.
// Each returns the system message and user message for the chat completion.
// ---------------------------------------------------------------------------

function buildExpediteEmailPrompt(ctx) {
  const system = getSystemPrompt('expedite_email');

  // If the client sent pre-selected parts grouped by supplier, use those.
  const hasGroups = ctx.supplierGroups && Object.keys(ctx.supplierGroups).length > 1;
  const hasSelected = ctx.selectedParts && ctx.selectedParts.length > 0;

  if (hasGroups) {
    // Multi-supplier: ask for one email per supplier separated by delimiter
    const groupEntries = Object.entries(ctx.supplierGroups);
    const groupBlocks = groupEntries.map(([supplier, parts]) =>
      `--- Supplier: ${supplier} (${parts.length} parts) ---\n` +
      JSON.stringify(parts, null, 2)
    ).join('\n\n');

    const user = [
      ctx.contextBlock,
      `Analysis date: ${ctx.analyzedAt}`,
      `Total parts analyzed: ${ctx.total}`,
      `Selected parts: ${ctx.selectedParts ? ctx.selectedParts.length : 0} across ${groupEntries.length} suppliers`,
      '',
      'Parts grouped by supplier:',
      groupBlocks,
      '',
      `Generate a SEPARATE expedite email for EACH supplier above (${groupEntries.length} emails total).`,
      'Separate each email with a line: ===SUPPLIER: [Supplier Name]===',
      'Each email should follow the standard expedite format.',
      'Include specific coverage days and lead times from the data.',
      'Group by severity within each supplier email if there are multiple parts.',
    ].join('\n');

    return { system, user };
  }

  // Single-supplier or no selection: original behavior
  const parts = hasSelected
    ? ctx.selectedParts
    : (ctx.urgentParts.length > 0 ? ctx.urgentParts : ctx.topPriority);

  const user = [
    ctx.contextBlock,
    `Analysis date: ${ctx.analyzedAt}`,
    `Total parts analyzed: ${ctx.total}`,
    `Urgent stockout parts: ${ctx.urgentCount}`,
    `Stockout risk parts: ${ctx.stockoutCount}`,
    '',
    'Parts requiring expedited delivery:',
    JSON.stringify(parts, null, 2),
    '',
    'Draft a supplier expedite email covering these parts.',
    'Group by severity if there are multiple parts.',
    'Include specific coverage days and lead times from the data.',
  ].join('\n');

  return { system, user };
}

function buildEscalationSummaryPrompt(ctx) {
  const system = getSystemPrompt('escalation_summary');

  const user = [
    ctx.contextBlock,
    `Analysis date: ${ctx.analyzedAt}`,
    `Total parts: ${ctx.total}`,
    `Urgent stockout: ${ctx.urgentCount}`,
    `Stockout risk: ${ctx.stockoutCount}`,
    `Excess inventory: ${ctx.excessCount}`,
    `Potential dead stock: ${ctx.deadStockCount}`,
    `Healthy: ${ctx.healthyCount}`,
    `No usage data: ${ctx.noUsageCount}`,
    `Invalid: ${ctx.invalidCount}`,
    '',
    'Top priority items:',
    JSON.stringify(ctx.topPriority, null, 2),
    '',
    'Write a concise internal escalation summary.',
  ].join('\n');

  return { system, user };
}

function buildMeetingTalkingPointsPrompt(ctx) {
  const system = getSystemPrompt('meeting_talking_points');

  const allItems = [
    ...ctx.urgentParts,
    ...ctx.excessParts,
    ...ctx.topPriority,
  ];
  // Deduplicate by part_number
  const seen = new Set();
  const unique = allItems.filter(r => {
    if (seen.has(r.part_number)) return false;
    seen.add(r.part_number);
    return true;
  });

  const user = [
    ctx.contextBlock,
    `Analysis date: ${ctx.analyzedAt}`,
    `Scope: ${ctx.total} parts analyzed`,
    `Urgent stockout: ${ctx.urgentCount} | Stockout risk: ${ctx.stockoutCount}`,
    `Excess: ${ctx.excessCount} | Dead stock: ${ctx.deadStockCount}`,
    `Healthy: ${ctx.healthyCount} | No usage data: ${ctx.noUsageCount}`,
    `Classification thresholds: ${JSON.stringify(ctx.thresholds)}`,
    '',
    'Key items:',
    JSON.stringify(unique.slice(0, 20), null, 2),
    '',
    'Generate structured meeting talking points.',
  ].join('\n');

  return { system, user };
}

const PROMPT_BUILDERS = {
  expedite_email:        buildExpediteEmailPrompt,
  escalation_summary:    buildEscalationSummaryPrompt,
  meeting_talking_points: buildMeetingTalkingPointsPrompt,
};

// ---------------------------------------------------------------------------
// Generation — calls the AI provider's chat completions API.
// ---------------------------------------------------------------------------

/**
 * Generate an AI helper draft.
 *
 * @param {string} helperType    — one of VALID_HELPER_TYPES
 * @param {object} runData       — { summary, results, topPriority, analyzedAt, thresholds }
 * @param {object} [opts]
 * @param {string} [opts.model]   — model override from route (MODEL_MAP selection)
 * @param {object} [opts.context] — optional business context { company, supplier, urgency, notes }
 * @returns {Promise<{text: string, model: string, usage: object}>}
 */
async function generateHelper(helperType, runData, { model: modelOverride, context, refinement, evidence } = {}) {
  if (!VALID_HELPER_TYPES.has(helperType)) {
    throw new Error(`Unknown helper type: ${helperType}`);
  }
  if (!aiConfigured) {
    throw new Error('AI provider is not configured. Set OPENAI_API_KEY.');
  }

  const ctx    = shapeInput(runData, context);
  const prompt = PROMPT_BUILDERS[helperType](ctx);

  // Model priority: env-var override → route selection (MODEL_MAP) → fallback.
  const resolvedModel = AI_CONFIG.modelOverride || modelOverride || AI_CONFIG.model;

  // Increase token limit for multi-supplier expedite emails
  const hasMultipleSuppliers = ctx.supplierGroups && Object.keys(ctx.supplierGroups).length > 1;
  const maxTokens = hasMultipleSuppliers ? 2048 : 1024;

  // Build messages array — if refinement is provided, append the previous
  // assistant output and the user's refinement instruction so the model can
  // iterate on its own output without losing the original request context.
  const messages = [
    { role: 'system', content: prompt.system },
    { role: 'user',   content: prompt.user },
  ];

  if (evidence) {
    messages[0].content = 'Select relevant follow-up actions for the supplied inventory rows. Return JSON only in the form {"actions":[{"reference":1,"action":"verify_receipt"}]}. Use only listed reference numbers and action codes. No free text or extra keys.';
    messages[1].content = JSON.stringify({
      helperType, rows: evidence.rows, actions: evidence.actions,
      guidance: String(refinement?.instruction || '').slice(0, 500),
    });
  }

  if (!evidence && refinement && refinement.previousOutput && refinement.instruction) {
    messages.push(
      { role: 'assistant', content: String(refinement.previousOutput).slice(0, 4000) },
      { role: 'user',      content: 'Revise the draft above. ' + String(refinement.instruction).slice(0, 500) },
    );
  }

  const body = {
    model:       resolvedModel,
    messages,
    max_tokens:  maxTokens,
    ...(evidence ? { response_format: { type: 'json_object' } } : {}),
    temperature: 0.3,   // low temperature for factual, grounded output
  };

  // Abort the request after 90 seconds — LLM completions routinely take
  // 15-30 s; 10 s was far too short and caused "This operation was aborted".
  const AI_TIMEOUT_MS = 90_000;
  const controller = new AbortController();
  const timeoutId  = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

  const t0 = Date.now();
  console.log('[AI_HELPER] start', { helperType, model: resolvedModel, ts: new Date(t0).toISOString() });

  let res;
  try {
    res = await fetch(`${AI_CONFIG.baseUrl}/chat/completions`, {
      method:  'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${AI_CONFIG.apiKey}`,
      },
      body:   JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (fetchErr) {
    clearTimeout(timeoutId);
    const durationMs = Date.now() - t0;
    const isAbort = fetchErr.name === 'AbortError';
    console.error('[AI_HELPER] fetch failed', {
      helperType,
      durationMs,
      errorName:    fetchErr.name,
      isTimeout:    isAbort,
    });
    if (isAbort) {
      throw new Error(`AI request timed out after ${Math.round(durationMs / 1000)}s (limit ${AI_TIMEOUT_MS / 1000}s).`);
    }
    throw new Error('AI network error.');
  } finally {
    clearTimeout(timeoutId);
  }

  const durationMs = Date.now() - t0;

  if (!res.ok) {
    console.error('[AI_HELPER] API error', { helperType, status: res.status, durationMs });
    throw new Error(`AI provider returned ${res.status}`);
  }

  const json = await res.json();
  const choice = json.choices?.[0];
  if (!choice?.message?.content) {
    console.error('[AI_HELPER] empty response', { helperType, durationMs });
    throw new Error('AI provider returned an empty response.');
  }

  console.log('[AI_HELPER] done', { helperType, durationMs, model: json.model, tokens: json.usage?.total_tokens ?? 0 });

  return {
    text:  choice.message.content.trim(),
    model: json.model || resolvedModel,
    usage: json.usage || {},
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  AI_CONFIG,
  aiConfigured,
  HELPER_TYPES,
  VALID_HELPER_TYPES,
  shapeInput,
  simplifyRow,
  generateHelper,
  // Exposed for testing
  PROMPT_BUILDERS,
};
