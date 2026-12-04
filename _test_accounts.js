'use strict';

const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const ExcelJS = require('exceljs');

const accounts = [
  { id: '11111111-1111-4111-8111-111111111111', email: 'planner-a@example.invalid' },
  { id: '22222222-2222-4222-8222-222222222222', email: 'planner-b@example.invalid' },
  { id: '33333333-3333-4333-8333-333333333333', email: 'free@example.invalid' },
].map(user => ({ ...user, aud: 'authenticated', app_metadata: {}, user_metadata: {} }));
const authTokens = new Map(accounts.map((account, index) => {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = encode({ alg: 'HS256' }) + '.' +
    encode({ sub: account.id, exp: Math.floor(Date.now() / 1000) + 3600 }) + '.fixture';
  return [token, { ...account, customer: 'cus_test_' + index }];
}));
const tokenFor = account => [...authTokens].find(([, user]) => user.id === account.id)[0];
const runs = new Map();
const childTables = new Map(['procurement_po_lines', 'procurement_supplier_rollups', 'procurement_insights',
  'procurement_action_items', 'pfep_parts', 'clients', 'mapping_profiles'].map(name => [name, []]));
const rowDefaults = {
  clients: () => ({ ai_enabled: false, thresholds: {}, settings: {}, branding: {}, closed_at: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
  mapping_profiles: () => ({ created_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
};
const clientsOf = account => childTables.get('clients').filter(row => row.user_id === account.id);
const events = new Set();
const providerPlans = new Map(accounts.map((_, index) => ['cus_test_' + index, index < 2 ? 'active' : 'inactive']));
const subscriptions = new Map(accounts.map((user, index) => [user.id, {
  user_id: user.id, stripe_customer_id: 'cus_test_' + index,
  plan: index < 2 ? 'pro' : 'free', subscription_status: index < 2 ? 'active' : 'inactive',
}]));
let invalidDraft = false;
let failBillingWrite = false;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

function service() {
  return http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    const table = url.pathname.slice('/rest/v1/'.length);
    const user = authTokens.get(req.headers.authorization?.slice(7));
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');

    if (req.method === 'OPTIONS') return json(res, 204);
    if (url.pathname === '/auth/v1/token') {
      const account = accounts.find(candidate => candidate.email === body.email);
      if (!account || body.password !== 'synthetic-password') return json(res, 400, { message: 'Invalid login credentials' });
      return json(res, 200, {
        user: account, access_token: tokenFor(account), refresh_token: 'test-only', token_type: 'bearer', expires_in: 3600,
      });
    }
    if (url.pathname === '/auth/v1/user') return json(res, user ? 200 : 401, user || { message: 'Sign in' });
    if (url.pathname === '/auth/v1/logout') return json(res, 204);
    if (url.pathname === '/auth/v1/recover') return json(res, 200, {});
    if (url.pathname === '/v1/chat/completions') {
      const supplied = JSON.parse(body.messages[1].content);
      assert.equal(supplied.rows.length, 1);
      const draft = { actions: [{ reference: invalidDraft ? 99 : 1, action: 'verify_receipt' }] };
      return json(res, 200, { model: 'test-provider', choices: [{ message: { content: JSON.stringify(draft) } }] });
    }
    if (table === 'rpc/record_subscription_event') {
      if (failBillingWrite) return json(res, 503, { message: 'Synthetic unavailable database' });
      if (!events.has(body.p_event_id)) {
        events.add(body.p_event_id);
        const existing = subscriptions.get(body.p_user_id);
        subscriptions.set(body.p_user_id, { ...existing, plan: body.p_plan, subscription_status: body.p_status });
      }
      return json(res, 200, null);
    }

    let rows;
    if (table === 'profiles') rows = accounts.map(account => ({ ...account, is_admin: false }));
    else if (table === 'stripe_processed_events') rows = [...events].map(id => ({ id }));
    else if (table === 'user_subscriptions') rows = [...subscriptions.values()];
    else if (table === 'analysis_runs') rows = [...runs.values()];
    else if (childTables.has(table)) rows = childTables.get(table);
    else if (table === 'events' && req.method === 'POST') return json(res, 201);
    else return json(res, 404, { message: 'Unexpected test service request' });

    if (table === 'analysis_runs' && req.method === 'POST') {
      const inserted = (Array.isArray(body) ? body : [body]).map(row => ({
        uploaded_at: new Date().toISOString(), ...row, id: row.id || crypto.randomUUID(),
      }));
      for (const row of inserted) if (!runs.has(row.id)) runs.set(row.id, row);
      if ((req.headers.prefer || '').includes('return=representation')) {
        return (req.headers.accept || '').includes('vnd.pgrst.object')
          ? json(res, 201, inserted[0]) : json(res, 201, inserted);
      }
      return json(res, 201);
    }
    if (childTables.has(table) && req.method === 'POST') {
      const store = childTables.get(table);
      const incoming = (Array.isArray(body) ? body : [body]).map(row => ({
        ...(rowDefaults[table]?.() || {}), ...row, ...(rowDefaults[table] ? { id: row.id || crypto.randomUUID() } : {}),
      }));
      const inserted = [];
      for (const row of incoming) {
        const conflict = table === 'clients' && store.find(other => other.user_id === row.user_id && other.code === row.code);
        if (conflict) {
          if ((req.headers.prefer || '').includes('ignore-duplicates')) continue;
          return json(res, 409, { code: '23505', message: 'duplicate key' });
        }
        store.push(row);
        inserted.push(row);
      }
      if ((req.headers.prefer || '').includes('return=representation')) {
        return (req.headers.accept || '').includes('vnd.pgrst.object')
          ? json(res, 201, inserted[0]) : json(res, 201, inserted);
      }
      return json(res, 201);
    }
    if (table === 'user_subscriptions' && req.method === 'POST') {
      if (!subscriptions.has(body.user_id)) subscriptions.set(body.user_id, body);
      return json(res, 201);
    }
    const params = url.searchParams;
    for (const [name, filter] of params) {
      if (filter.startsWith('eq.')) rows = rows.filter(row => String(row[name]) === filter.slice(3));
      if (filter.startsWith('lt.')) rows = rows.filter(row => row[name] < filter.slice(3));
    }
    if (req.method === 'PATCH') {
      for (const row of rows) Object.assign(row, body);
      if (table === 'analysis_runs') for (const row of rows) runs.set(row.id, row);
      if ((req.headers.accept || '').includes('vnd.pgrst.object')) {
        return rows.length === 1 ? json(res, 200, rows[0]) : json(res, 406, { code: 'PGRST116' });
      }
      return json(res, 200, rows);
    }
    if (req.method === 'DELETE') {
      if (table === 'analysis_runs') for (const row of rows) runs.delete(row.id);
      else if (childTables.has(table)) childTables.set(table, childTables.get(table).filter(row => !rows.includes(row)));
      return json(res, 204);
    }
    if (params.get('order')?.startsWith('uploaded_at.desc')) {
      rows = rows.sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
    }
    const offset = Number(params.get('offset') || 0);
    rows = rows.slice(offset, offset + Number(params.get('limit') || rows.length));
    const columns = params.get('select')?.split(',');
    if (columns && columns[0] !== '*') {
      rows = rows.map(row => Object.fromEntries(columns.map(name => [name, row[name]])));
    }
    if ((req.headers.accept || '').includes('vnd.pgrst.object')) {
      return rows.length === 1 ? json(res, 200, rows[0]) : json(res, 406, { code: 'PGRST116' });
    }
    return json(res, 200, rows);
  });
}

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

// Saves a full-page screenshot when TEST_SCREENSHOTS names a folder.
async function shot(page, name) {
  if (!process.env.TEST_SCREENSHOTS) return;
  await page.screenshot({ path: path.join(process.env.TEST_SCREENSHOTS, name + '.png'), fullPage: true });
}

async function verifyAccountInBrowser(base, mockUrl, account, file) {
  const { chromium } = require('playwright');
  const executablePath = process.env.TEST_CHROMIUM_PATH;
  const browser = await chromium.launch(executablePath ? {
    executablePath,
    args: ['--no-sandbox', '--single-process', '--disable-dev-shm-usage', '--disable-gpu',
      '--disable-software-rasterizer', '--disable-webgl', '--no-zygote', '--in-process-gpu'],
  } : {});
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10_000);
    const faults = [];
    page.on('pageerror', error => faults.push(error.message));
    await page.route('**/*', route => {
      const origin = new URL(route.request().url()).origin;
      return origin === base || origin === mockUrl ? route.continue() : route.abort();
    });
    await page.goto(base);
    await page.locator('#signInBtn').waitFor();
    await page.locator('#signInBtn').press('Enter');
    await page.locator('#authEmail').fill(account.email);
    await page.locator('#authPassword').fill('incorrect-password');
    await page.locator('#authSubmitBtn').click();
    await page.locator('#authError').filter({ hasText: 'Invalid login credentials' }).waitFor();
    await page.locator('#authForgot').click();
    await page.locator('#authSubmitBtn').click();
    await page.locator('#authError').filter({ hasText: 'Check your inbox for the password reset link.' }).waitFor()
      .catch(async error => { throw new Error(await page.locator('#authModal').innerText(), { cause: error }); });
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'signInBtn');
    await page.locator('#signInBtn').click();
    await page.locator('#authEmail').fill(account.email);
    await page.locator('#authPassword').fill('synthetic-password');
    await page.locator('#authSubmitBtn').click();
    await page.locator('#planBadge').filter({ hasText: /pro/i }).waitFor();

    const choose = (name, csv) => page.locator('#csvfile').setInputFiles({
      name, mimeType: 'text/csv', buffer: Buffer.from(csv),
    });
    const analyze = () => page.getByRole('button', { name: 'Analyze inventory', exact: true }).click();
    const resultRows = page.locator('#resultsBody tr');
    await choose('near-limit-browser.csv', file);
    const started = performance.now();
    await analyze();
    await resultRows.first().waitFor();
    const elapsed = Math.round(performance.now() - started);
    assert.equal(await resultRows.count(), 50);
    await page.locator('#saveRunBtn').click();
    const saved = page.getByRole('button', { name: 'Open near-limit-browser.csv' });
    await saved.waitFor();
    await page.getByRole('button', { name: 'New analysis' }).click();
    await saved.click();
    await page.locator('#inventoryUpload').waitFor({ state: 'hidden' });
    await resultRows.first().waitFor();
    assert.equal(await resultRows.count(), 50);
    await page.locator('#inventoryExports summary').click();
    await page.locator('#filterPart').fill('00000');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#exportBtn').click(),
    ]);
    const csv = await readFile(await download.path(), 'utf8');
    const lines = csv.split('\r\n');
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^00000,East,/);
    assert.match(lines[1], /near-limit-browser\.csv,.*manual,filtered,49000,/);

    await page.getByRole('button', { name: 'New analysis' }).click();
    await choose('custom-erp.csv', 'Material code,Physical stock,ADU,Lead Time\n00042,25,10,14');
    await analyze();
    await page.locator('[name=part_number]').selectOption('Material code');
    await page.locator('[name=on_hand]').selectOption('Physical stock');
    await page.locator('#saveInventoryMapping').check();
    await page.getByRole('button', { name: 'Analyze with this mapping' }).click();
    await resultRows.getByText('00042', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'New analysis' }).click();
    await choose('custom-erp-reordered.csv', 'Physical stock,ADU,Material code,Lead Time,Extra\n25,10,00043,14,x');
    await analyze();
    await resultRows.getByText('00043', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'New analysis' }).click();
    await choose('custom-erp-renamed.csv', 'Actual stock,ADU,Material code,Lead Time\n25,10,00044,14');
    await analyze();
    await page.getByRole('heading', { name: 'Review column mapping' }).waitFor();
    assert.equal(await page.locator('[name=on_hand]').inputValue(), '');

    // Client switcher and client management page.
    await page.locator('#sidebarClientSelect').waitFor();
    await page.goto(base + '/clients');
    await page.locator('#newClientName').fill('Northwind Plant');
    await page.locator('#newClientCode').fill('NW');
    await page.getByRole('button', { name: 'Create client' }).click();
    const card = page.getByRole('article', { name: 'Northwind Plant' });
    await card.waitFor();
    await shot(page, 'clients');
    await card.getByRole('button', { name: 'Make active' }).click();
    await page.waitForURL(base + '/');
    await page.locator('#sidebarClientSelect').waitFor();
    assert.equal(await page.locator('#sidebarClientSelect option:checked').innerText(), 'Northwind Plant');
    await choose('northwind.csv', 'SKU,Qty On Hand,ADU,Lead Time\nNW-1,5,1,30');
    await analyze();
    await resultRows.getByText('NW-1', { exact: true }).waitFor();
    assert.match(await page.locator('#actionBarTimestamp').innerText(), /^Northwind Plant\s*northwind\.csv/);
    await page.locator('#saveRunBtn').click();
    await page.getByRole('button', { name: 'Open northwind.csv' }).waitFor();
    await shot(page, 'inventory-client');

    // Part view for a client with inventory, open POs and PFEP.
    const boltId = clientsOf(account).find(client => client.code === 'BOLT').id;
    await page.evaluate(id => localStorage.setItem('opscopilot.activeClient', id), boltId);
    await page.goto(base + '/parts');
    await page.getByRole('heading', { name: 'Part view: Bolt Inc' }).waitFor();
    await page.locator('#partsFilter').selectOption('');
    await shot(page, 'parts');
    await page.getByRole('button', { name: 'Details for P-1' }).click();
    await page.getByRole('heading', { name: 'P-1' }).waitFor();
    assert.match(await page.locator('#partDialogBody').innerText(), /PO-9/);
    await shot(page, 'parts-detail');
    await page.keyboard.press('Escape');
    await page.goto(base + '/report');
    await page.getByRole('heading', { name: 'Bolt Inc', level: 1 }).waitFor();
    await page.getByRole('heading', { name: 'Methodology and assumptions' }).waitFor();
    assert.equal(await page.locator('#printReport').isEnabled(), true);
    await shot(page, 'report');
    assert.equal(await page.getByRole('button', { name: 'Open near-limit-browser.csv' }).count(), 0);
    assert.deepEqual(faults, []);
    console.log(`Browser sign-in, recovery feedback, explicit save, reopen, filtered export, mapping reuse, client switch and client-scoped history passed. ${file.length} bytes / 49,000 rows rendered in ${elapsed} ms.`);
  } finally {
    await browser.close();
  }
}

// Two clients with identical part numbers never see each other's runs, PFEP
// parts, comparisons or profiles; closing blocks writes; deleting removes
// every row the client owned and nothing else.
async function verifyClientIsolation({ request, post, pro, other, free }) {
  const json = async response => ({ status: response.status, body: response.status === 204 ? null : await response.json() });
  const as = (clientId, headers = {}) => ({ ...headers, 'X-Client-Id': clientId });
  const send = (method, route, account, body, clientId) => request(route, account, {
    method, headers: as(clientId, { 'Content-Type': 'application/json' }), body: body === undefined ? undefined : JSON.stringify(body),
  });
  const inventory = 'Part No,Qty On Hand,ADU,Lead Time\nP-1,5,1,30\nP-2,500,1,10\n';
  const uploadTo = async (clientId, account = pro, text = inventory, name = 'client-inventory.csv') => {
    const form = new FormData();
    form.append('csvfile', new Blob([text], { type: 'text/csv' }), name);
    return json(await request('/upload', account, { method: 'POST', body: form, headers: as(clientId) }));
  };
  const pfepTo = async clientId => {
    const form = new FormData();
    form.append('csvfile', new Blob([await readFile(path.join(__dirname, 'public', 'sample-pfep.csv'))], { type: 'text/csv' }), 'pfep.csv');
    return json(await request('/api/pfep/upload', pro, { method: 'POST', body: form, headers: as(clientId) }));
  };

  assert.equal((await post('/api/clients', free, { name: 'Free Co' })).status, 403);
  const acme = (await json(await post('/api/clients', pro, { name: 'Acme Corp' }))).body;
  const bolt = (await json(await post('/api/clients', pro, { name: 'Bolt Inc', code: 'BOLT' }))).body;
  assert.equal(acme.code, 'ACME-CORP');
  assert.equal(bolt.code, 'BOLT');
  assert.equal(acme.ai_enabled, false);
  assert.equal((await post('/api/clients', pro, { name: 'Bolt Again', code: 'BOLT' })).status, 409);
  const listed = (await json(await request('/api/clients', pro))).body.clients.map(client => client.code);
  assert.ok(listed.includes('ACME-CORP') && listed.includes('BOLT') && listed.includes('DEFAULT'));

  // Another user cannot address these clients on any client-scoped endpoint.
  assert.equal((await uploadTo(acme.id, other)).status, 404);
  for (const route of ['/api/runs', '/api/procurement/runs', '/api/pfep/parts', '/api/pfep/runs', '/api/parts',
    '/api/report', '/api/report.xlsx', '/api/mapping-profiles?module=inventory']) {
    assert.equal((await request(route, other, { headers: as(acme.id) })).status, 404, route + ' must refuse another user\'s client');
  }
  assert.equal((await send('POST', '/api/mapping-profiles', other, { name: 'x', mapping: { part_number: 'a' } }, acme.id)).status, 404);
  for (const [method, route] of [['PATCH', `/api/clients/${acme.id}`], ['POST', `/api/clients/${acme.id}/close`],
    ['POST', `/api/clients/${acme.id}/reopen`]]) {
    assert.equal((await send(method, route, other, { name: 'Taken' }, acme.id)).status, 404, route);
  }
  // A malformed client id is refused, not treated as the default client.
  assert.equal((await request('/api/runs', pro, { headers: as('not-a-uuid') })).status, 404);

  const acmeRun = (await uploadTo(acme.id)).body;
  assert.equal(acmeRun.client.code, 'ACME-CORP');
  assert.equal((await post('/api/runs', pro, { analysisId: acmeRun.analysisId })).status, 201);
  const boltFirst = (await uploadTo(bolt.id)).body;
  assert.equal((await post('/api/runs', pro, { analysisId: boltFirst.analysisId })).status, 201);

  const acmeRuns = (await json(await request('/api/runs', pro, { headers: as(acme.id) }))).body;
  const boltRuns = (await json(await request('/api/runs', pro, { headers: as(bolt.id) }))).body;
  assert.deepEqual(acmeRuns.map(run => run.id), [acmeRun.analysisId]);
  assert.deepEqual(boltRuns.map(run => run.id), [boltFirst.analysisId]);

  // Bolt's first run has an identical, earlier Acme run with the same basis;
  // the automatic baseline must not pick it, and naming it is refused.
  const firstCompare = (await json(await request(`/api/runs/${boltFirst.analysisId}/compare`, pro))).body;
  assert.equal(firstCompare.hasPrior, false);
  const crossCompare = (await json(await request(`/api/runs/${boltFirst.analysisId}/compare?baseline=${acmeRun.analysisId}`, pro))).body;
  assert.equal(crossCompare.hasPrior, false);
  assert.match(crossCompare.reason, /different client/);
  await new Promise(resolve => setTimeout(resolve, 5));
  const boltSecond = (await uploadTo(bolt.id, pro, inventory.replace('P-1,5', 'P-1,50'), 'bolt-december.csv')).body;
  assert.equal((await post('/api/runs', pro, { analysisId: boltSecond.analysisId })).status, 201);
  const secondCompare = (await json(await request(`/api/runs/${boltSecond.analysisId}/compare`, pro))).body;
  assert.equal(secondCompare.hasPrior, true);
  assert.equal(secondCompare.priorRunId, boltFirst.analysisId);

  // The same PFEP part numbers in two clients are stored separately.
  for (const client of [acme, bolt]) {
    const imported = (await pfepTo(client.id)).body;
    assert.equal((await post('/api/pfep/runs', pro, { analysisId: imported.analysisId })).status, 201);
  }
  const partsFor = async client => (await json(await request('/api/pfep/parts', pro, { headers: as(client.id) }))).body.parts;
  assert.equal((await partsFor(acme)).length, 12);
  assert.equal((await partsFor(bolt)).length, 12);
  assert.ok((await partsFor(acme)).every(part => part.client_id === acme.id));

  // Inventory without a cost column takes unit cost from the client's PFEP.
  const priced = (await uploadTo(bolt.id, pro, 'Part No,Qty On Hand,ADU,Lead Time\nMFG-1001-BRKT,40,0,30\n', 'bolt-costs.csv')).body;
  const brkt = priced.results.find(row => row.part_number === 'MFG-1001-BRKT');
  assert.equal(brkt.cost_source, 'pfep');
  assert.equal(brkt.value, 500);
  assert.equal(brkt.status, 'No Movement');
  assert.equal(priced.summary.no_movement_value, 500);
  // Acme's register has the same part, but Bolt's analysis never reads it.
  const unpricedElsewhere = (await uploadTo(acme.id, pro, 'Part No,Qty On Hand,ADU,Lead Time\nUNKNOWN-1,40,0,30\n', 'acme-costs.csv')).body;
  assert.equal(unpricedElsewhere.results[0].cost_source, null);

  // Client thresholds change classification and are recorded on the run.
  const strict = await send('PATCH', `/api/clients/${bolt.id}`, pro, { thresholds: { ratios: { excess_ratio: 1.5, dead_stock_ratio: 4 } } }, bolt.id);
  assert.equal(strict.status, 200);
  assert.equal((await send('PATCH', `/api/clients/${bolt.id}`, pro, { thresholds: { ratios: { excess_ratio: 0.5 } } }, bolt.id)).status, 400);
  const tuned = (await uploadTo(bolt.id, pro, 'Part No,Qty On Hand,ADU,Lead Time\nT-1,18,1,10\n', 'bolt-tuned.csv')).body;
  assert.equal(tuned.results[0].status, 'Excess Inventory');
  assert.equal(tuned.thresholds.EXCESS_RATIO, 1.5);
  await send('PATCH', `/api/clients/${bolt.id}`, pro, { thresholds: null }, bolt.id);

  // Part view: inventory + open POs + PFEP for Bolt only.
  const partsInventory = (await uploadTo(bolt.id, pro, 'Part No,Qty On Hand,ADU,Lead Time\nP-1,5,1,30\nMFG-1001-BRKT,700,10,30\n', 'bolt-parts.csv')).body;
  assert.equal((await post('/api/runs', pro, { analysisId: partsInventory.analysisId })).status, 201);
  const due = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const poForm = new FormData();
  poForm.append('csvfile', new Blob([`PO Number,Supplier,Line Amount,Due Date,Item Code,Quantity Ordered,Quantity Received\nPO-9,Acme,500,${due},P-1,40,0\n`],
    { type: 'text/csv' }), 'bolt-open-po.csv');
  const poScored = await (await request('/api/procurement/upload', pro, { method: 'POST', body: poForm, headers: as(bolt.id) })).json();
  assert.equal((await post('/api/procurement/runs', pro, { analysisId: poScored.analysisId })).status, 201);
  assert.equal((await json(await request('/api/parts', free))).status, 403);
  // Saved run ids are private to their owner.
  assert.equal((await request(`/api/procurement/runs/${poScored.analysisId}`, other)).status, 404);
  assert.equal((await request(`/api/runs/${partsInventory.analysisId}`, other)).status, 404);
  assert.equal((await request(`/api/parts?inventoryRun=${partsInventory.analysisId}`, other)).status, 404);
  const view = (await json(await request('/api/parts', pro, { headers: as(bolt.id) }))).body;
  assert.equal(view.client.code, 'BOLT');
  assert.equal(view.inventoryRun.file_name, 'bolt-parts.csv');
  assert.equal(view.procurementRun.file_name, 'bolt-open-po.csv');
  const p1 = view.parts.find(item => item.part_number === 'P-1');
  assert.equal(p1.gross_status, 'Urgent Stockout Risk');
  assert.equal(p1.net_status, 'Healthy');
  assert.equal(p1.covered_by_po, true);
  const brktView = view.parts.find(item => item.part_number === 'MFG-1001-BRKT');
  assert.equal(brktView.compliance, 'Above max');
  assert.equal(brktView.value_above_max, 2500);
  assert.equal(view.summary.covered_by_po, 1);
  assert.equal(view.pfep.parts, 12);
  assert.equal((await json(await request('/api/parts?inventoryRun=not-a-uuid', pro, { headers: as(bolt.id) }))).status, 400);
  // Client report: figures equal the saved run; workbook has every tab.
  assert.equal((await json(await request('/api/report', free))).status, 403);
  const report = (await json(await request('/api/report', pro, { headers: as(bolt.id) }))).body;
  const savedParts = runs.get(partsInventory.analysisId);
  assert.equal(report.meta.client.name, 'Bolt Inc');
  assert.equal(report.meta.run.file_name, 'bolt-parts.csv');
  assert.equal(report.headline.total_value, savedParts.summary_json.counts.total_value);
  assert.equal(report.headline.shortage_net, 0);
  assert.ok(report.narrative.length >= 3);
  assert.ok(report.comparison, 'report compares with the previous Bolt run');
  const workbookReply = await request('/api/report.xlsx', pro, { headers: as(bolt.id) });
  assert.equal(workbookReply.status, 200);
  assert.match(workbookReply.headers.get('content-disposition'), /BOLT-inventory-review-/);
  const reportBook = new ExcelJS.Workbook();
  await reportBook.xlsx.load(Buffer.from(await workbookReply.arrayBuffer()));
  assert.deepEqual(reportBook.worksheets.map(sheet => sheet.name), ['Summary', 'Top exceptions', 'All rows', 'Part view', 'Methodology']);
  assert.equal(reportBook.getWorksheet('All rows').rowCount, 3);

  // Acme's part view never sees Bolt's POs or PFEP.
  const acmeView = (await json(await request('/api/parts', pro, { headers: as(acme.id) }))).body;
  assert.equal(acmeView.procurementRun, null);

  // Profiles: client-scoped ones stay with the client; global ones follow the user.
  const profile = { name: 'Acme ERP', mapping: { part_number: 'Part No', on_hand: 'Qty On Hand' } };
  assert.equal((await send('POST', '/api/mapping-profiles', pro, profile, acme.id)).status, 201);
  assert.equal((await send('POST', '/api/mapping-profiles', pro, { ...profile, name: 'Plex standard', global: true }, acme.id)).status, 201);
  assert.equal((await send('POST', '/api/mapping-profiles', pro, { name: 'Bad', mapping: [] }, acme.id)).status, 400);
  const profilesFor = async client => (await json(await request('/api/mapping-profiles?module=inventory', pro, { headers: as(client.id) })))
    .body.profiles.map(item => item.name).sort();
  assert.deepEqual(await profilesFor(acme), ['Acme ERP', 'Plex standard']);
  assert.deepEqual(await profilesFor(bolt), ['Plex standard']);

  // Closed clients accept no new data until reopened.
  assert.equal((await send('POST', `/api/clients/${bolt.id}/close`, pro, {}, bolt.id)).status, 200);
  assert.equal((await uploadTo(bolt.id)).status, 409);
  assert.equal((await send('POST', `/api/clients/${bolt.id}/reopen`, pro, {}, bolt.id)).status, 200);
  assert.equal((await uploadTo(bolt.id)).status, 200);

  // Deleting Acme needs its code and removes only Acme's data.
  assert.equal((await send('DELETE', `/api/clients/${acme.id}`, pro, { confirm: 'WRONG' }, acme.id)).status, 400);
  assert.equal((await send('DELETE', `/api/clients/${acme.id}`, other, { confirm: acme.code }, acme.id)).status, 404);
  assert.equal((await send('DELETE', `/api/clients/${acme.id}`, pro, { confirm: acme.code.toLowerCase() }, acme.id)).status, 204);
  assert.ok(![...runs.values()].some(run => run.client_id === acme.id));
  for (const [table, rows] of childTables) {
    assert.ok(!rows.some(row => row.client_id === acme.id || (table === 'clients' && row.id === acme.id)), table + ' still holds Acme rows');
  }
  assert.equal((await partsFor(bolt)).length, 12);
  assert.ok([...runs.values()].some(run => run.client_id === bolt.id));
  console.log('Client isolation: separate runs, comparisons, PFEP parts and profiles; close, reopen and delete-all passed.');
}

// ---------------------------------------------------------------------------
// Synthetic engagement dry run (DRY_RUN_DIR=<folder>): a fictional client with
// a 4,000-part PFEP, 1,500 open PO lines and two monthly inventory files of
// 5,000 rows, run through the whole loop with timings. Writes the report as
// PDF and the workbook into the folder. Not part of CI.
// ---------------------------------------------------------------------------
async function dryRun({ request, base, account }) {
  const { writeFile } = require('node:fs/promises');
  const out = process.env.DRY_RUN_DIR;
  // mulberry32: a small seeded generator with no short cycles.
  let seed = 20261204;
  const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = list => list[Math.floor(rand() * list.length)];
  const iso = offsetDays => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  const suppliers = ['Great Lakes Steel', 'Midwest Fastener', 'Huron Plastics', 'Toledo Castings', 'Erie Rubber', 'Lansing Wire'];
  const plants = ['NF1', 'NF2'];
  const parts = Array.from({ length: 5000 }, (_, i) => {
    const usage = rand() < 0.08 ? 0 : Math.round(rand() ** 3 * 200) / 10;
    const lead = pick([7, 14, 21, 30, 45, 60]);
    const cost = Math.round((rand() ** 4 * 80 + 0.1) * 100) / 100;
    return { part: 'NF-' + String(i + 1).padStart(6, '0'), usage, lead, cost, plant: pick(plants), supplier: pick(suppliers),
      onHandBase: Math.round(usage * lead * (0.2 + rand() * 3) + (usage === 0 ? rand() * 300 : 0)) };
  });
  const csv = rows => rows.map(row => row.map(value => /[",]/.test(String(value)) ? '"' + String(value).replace(/"/g, '""') + '"' : value).join(',')).join('\n');
  const pfepCsv = csv([['Part Number', 'Description', 'Supplier', 'Secondary Supplier', 'ABC Class', 'Replenishment Method', 'Lead Time Days',
    'Min Qty', 'Max Qty', 'Pack Multiple', 'Unit of Measure', 'Unit Cost', 'Plant', 'Reorder Point'],
    ...parts.slice(0, 4000).map(p => {
      const need = Math.max(1, Math.round(p.usage * p.lead));
      const rop = Math.round(need * (rand() < 0.15 ? 0.5 : 1.1));
      return [p.part, 'Component ' + p.part, p.supplier, rand() < 0.5 ? pick(suppliers) : '', '', pick(['Min-Max', 'Kanban', 'MRP']),
        rand() < 0.1 ? p.lead * 2 : p.lead, Math.round(need * 0.6), Math.round(need * 2.5) + 10, '', 'EA', p.cost, p.plant, rop];
    })]);
  const poCsv = csv([['PO Number', 'Line Number', 'Supplier', 'Item Code', 'Quantity Ordered', 'Quantity Received', 'Unit Price', 'Line Amount', 'Due Date', 'Need Date', 'Plant'],
    ...Array.from({ length: 1500 }, (_, i) => {
      const p = parts[Math.floor(rand() * 4500)];
      const qty = Math.max(10, Math.round(p.usage * p.lead * (0.5 + rand())));
      const due = Math.round(rand() * 80) - 20;
      return ['PO-' + (40000 + Math.floor(i / 3)), (i % 3) + 1, p.supplier, p.part, qty, rand() < 0.1 ? Math.round(qty / 2) : 0, p.cost,
        Math.round(qty * p.cost * 100) / 100, iso(due), iso(due - (rand() < 0.2 ? 7 : 0)), p.plant];
    })]);
  const inventoryCsv = factor => csv([['Part Number', 'Description', 'Plant', 'Supplier', 'On Hand', 'Avg Daily Usage', 'Lead Time', 'Std Cost', 'Last Issue Date'],
    ...parts.map(p => [p.part, 'Component ' + p.part, p.plant, p.supplier, Math.round(p.onHandBase * factor), p.usage, p.lead,
      rand() < 0.85 ? p.cost : '', p.usage === 0 ? iso(-Math.round(200 + rand() * 900)) : iso(-Math.round(rand() * 20))])]);

  const timings = [];
  const time = async (label, fn) => {
    const started = performance.now();
    const value = await fn();
    timings.push([label, Math.round(performance.now() - started) + ' ms']);
    return value;
  };
  const headers = clientId => ({ 'X-Client-Id': clientId });
  const jsonPost = (route, body, clientId) => request(route, account, { method: 'POST',
    headers: { ...(clientId ? headers(clientId) : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const upload = (route, text, name, clientId) => {
    const form = new FormData();
    form.append('csvfile', new Blob([text], { type: 'text/csv' }), name);
    return request(route, account, { method: 'POST', body: form, headers: headers(clientId) });
  };

  const client = await time('Create client', async () => (await jsonPost('/api/clients', { name: 'Northfield Stamping', code: 'NFS' })).json());
  await request('/api/clients/' + client.id, account, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ branding: { accent: '#1F4E79', preparedFor: 'Plant Manager, Northfield Stamping (synthetic data)' } }) });
  await time('Import PFEP (4,000 parts) and save', async () => {
    const scored = await (await upload('/api/pfep/upload', pfepCsv, 'northfield-pfep.csv', client.id)).json();
    assert.equal((await jsonPost('/api/pfep/runs', { analysisId: scored.analysisId })).status, 201);
  });
  let procurementRunId;
  await time('Upload open POs (1,500 lines) and save', async () => {
    const scored = await (await upload('/api/procurement/upload', poCsv, 'northfield-open-po.csv', client.id)).json();
    assert.ok(scored.analysisId, JSON.stringify(scored).slice(0, 300));
    assert.equal((await jsonPost('/api/procurement/runs', { analysisId: scored.analysisId })).status, 201);
    procurementRunId = scored.analysisId;
  });
  for (const [label, factor, name] of [['November', 1.25, 'northfield-inventory-2026-11.csv'], ['December', 1, 'northfield-inventory-2026-12.csv']]) {
    await time(`Upload and save ${label} inventory (5,000 rows)`, async () => {
      const analyzed = await (await upload('/upload', inventoryCsv(factor), name, client.id)).json();
      assert.ok(analyzed.analysisId, JSON.stringify(analyzed).slice(0, 300));
      assert.equal((await jsonPost('/api/runs', { analysisId: analyzed.analysisId })).status, 201);
    });
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const view = await time('Build part view', async () => (await request('/api/parts', account, { headers: headers(client.id) })).json());
  const report = await time('Build report data', async () => (await request('/api/report', account, { headers: headers(client.id) })).json());
  await time('Build report workbook', async () => {
    const reply = await request('/api/report.xlsx', account, { headers: headers(client.id) });
    await writeFile(path.join(out, 'Northfield report (synthetic).xlsx'), Buffer.from(await reply.arrayBuffer()));
  });
  assert.ok(report.comparison && report.comparison.value_change, 'December compares with November in dollars');

  const { chromium } = require('playwright');
  const browser = await chromium.launch(process.env.TEST_CHROMIUM_PATH ? { executablePath: process.env.TEST_CHROMIUM_PATH, args: ['--no-sandbox'] } : {});
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const faults = [];
    page.on('pageerror', error => faults.push(error.message));
    await page.goto(base);
    await page.locator('#signInBtn').click();
    await page.locator('#authEmail').fill(account.email);
    await page.locator('#authPassword').fill('synthetic-password');
    await page.locator('#authSubmitBtn').click();
    await page.locator('#planBadge').filter({ hasText: /pro/i }).waitFor();
    await page.evaluate(id => localStorage.setItem('opscopilot.activeClient', id), client.id);
    await time('Render report page', async () => {
      await page.goto(base + '/report');
      await page.getByRole('heading', { name: 'Methodology and assumptions' }).waitFor();
    });
    await page.emulateMedia({ media: 'print' });
    await page.pdf({ path: path.join(out, 'Northfield report (synthetic).pdf'), format: 'Letter', printBackground: true,
      margin: { top: '14mm', bottom: '16mm', left: '14mm', right: '14mm' } });
    await page.emulateMedia({ media: 'screen' });
    await page.goto(base + '/parts');
    await page.getByRole('heading', { name: 'Part view: Northfield Stamping' }).waitFor();
    await page.screenshot({ path: path.join(out, 'part-view.png'), fullPage: false });
    if (process.env.UI_TOUR_DIR) await uiTour(page, base, process.env.UI_TOUR_DIR, procurementRunId);
    assert.deepEqual(faults, []);
  } finally {
    await browser.close();
  }
  console.log('Dry run timings:');
  for (const [label, ms] of timings) console.log('  ' + label.padEnd(44) + ms);
  console.log('Dry run figures:', JSON.stringify({
    inventory_value: report.headline.total_value, opportunity: report.headline.opportunity_value,
    shortages: report.headline.urgent + report.headline.below_lead_time, after_open_pos: report.headline.shortage_net,
    covered_by_po: view.summary.covered_by_po, below_min: view.summary.below_min, above_max: view.summary.above_max,
    drift: view.summary.drift, pfep_match: view.matching.pfep_match_rate, opportunity_change: report.comparison.value_change.change.opportunity_value,
  }));
}

// Screenshots of every screen at desktop and phone widths (UI_TOUR_DIR).
async function uiTour(page, base, dir, procurementRunId) {
  const screens = [
    ['inventory-upload', '/', async () => page.getByRole('button', { name: 'Run sample', exact: true }).waitFor()],
    ['inventory-results', '/', async () => {
      await page.getByRole('button', { name: 'Run sample', exact: true }).click();
      await page.getByRole('heading', { name: 'Sample inventory review' }).waitFor();
    }],
    ['procurement', '/procurement', async () => page.waitForTimeout(800)],
    ['procurement-upload', '/procurement/upload', async () => page.waitForTimeout(400)],
    ['procurement-run', '/procurement/runs/' + procurementRunId, async () => page.waitForTimeout(1200)],
    ['pfep', '/pfep', async () => page.waitForTimeout(1200)],
    ['pfep-upload', '/pfep/upload', async () => page.waitForTimeout(400)],
    ['clients', '/clients', async () => page.getByRole('heading', { name: 'Clients', level: 2 }).waitFor()],
    ['parts', '/parts', async () => page.getByRole('heading', { name: /^Part view:/ }).waitFor()],
    ['report', '/report', async () => page.getByRole('heading', { name: 'Methodology and assumptions' }).waitFor()],
    ['billing', '/billing.html', async () => page.waitForTimeout(800)],
  ];
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    for (const [name, route, ready] of screens) {
      await page.goto(base + route);
      await ready();
      await page.screenshot({ path: path.join(dir, `${name}-${width}.png`), fullPage: width > 400 });
      const overflow = await page.evaluate(() => {
        const limit = document.documentElement.clientWidth;
        if (document.documentElement.scrollWidth <= limit) return [];
        return [...document.querySelectorAll('body *')]
          .filter(el => el.getBoundingClientRect().right > limit + 1 && !el.closest('.table-wrap, .cx-table-wrap, [hidden], .hidden'))
          .slice(0, 5).map(el => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + '.' + [...el.classList].join('.'));
      });
      if (overflow.length) console.log(`UI tour: ${name} at ${width}px overflows horizontally:`, overflow.join(', '));
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function run() {
  const mock = service();
  const mockUrl = await listen(mock);
  Object.assign(process.env, {
    NODE_ENV: 'test', PLAN: 'free', UPLOAD_RATE_MAX: '100',
    SUPABASE_URL: mockUrl, SUPABASE_ANON_KEY: 'test-anon', SUPABASE_SERVICE_KEY: 'test-service',
    STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_PRO_PRICE_ID: 'price_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
    OPENAI_API_KEY: 'test-ai', AI_BASE_URL: mockUrl + '/v1',
  });
  const plans = require('./plans');
  const realStripe = plans.getStripe();
  plans.getStripe = () => ({
    webhooks: realStripe.webhooks,
    prices: {
      retrieve: async id => {
        assert.equal(id, 'price_fixture');
        return { unit_amount: 4900, currency: 'usd', recurring: { interval: 'month', interval_count: 1 } };
      },
    },
    checkout: { sessions: {
      create: async session => {
        assert.equal(session.customer, 'cus_test_2');
        assert.equal(session.line_items[0].price, 'price_fixture');
        return { url: mockUrl + '/checkout' };
      },
    } },
    billingPortal: { sessions: {
      create: async session => {
        assert.equal(session.customer, 'cus_test_0');
        return { url: mockUrl + '/portal' };
      },
    } },
    subscriptions: {
      list: ({ customer }) => ({
        autoPagingToArray: async () => [{
          id: 'sub_' + customer, created: 10, status: providerPlans.get(customer),
          items: { data: [{ price: { id: 'price_fixture' } }] },
        }],
      }),
    },
  });

  const { app } = require('./server');
  const server = http.createServer(app);
  const base = await listen(server);
  const [pro, other, free] = accounts;
  const request = (path, account, options = {}) => fetch(base + path, {
    ...options, headers: { ...(account ? { Authorization: 'Bearer ' + tokenFor(account) } : {}), ...options.headers },
  });
  const post = (path, account, body) => request(path, account, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const upload = (account, text) => {
    const form = new FormData();
    form.append('csvfile', new Blob([text], { type: 'text/csv' }), 'account-inventory.csv');
    return request('/upload', account, { method: 'POST', body: form });
  };
  try {
    const file = 'SKU,Qty On Hand,ADU,Lead Time,Warehouse,Description\n' +
      Array.from({ length: 49_000 }, (_, i) => [
        String(i).padStart(5, '0'), i === 0 ? 0 : 20, 3, 15, 'East', 'x'.repeat(78),
      ].join(',')).join('\n');

    const preview = await (await upload(free, file)).json();
    assert.equal(preview.summary.total, 49_000);
    assert.equal(preview.results.length, 50);
    assert.equal(preview.analysisId, undefined);
    const full = await (await upload(pro, file)).json();
    assert.equal(full.plan.key, 'pro');
    assert.equal(full.results.length, 49_000);
    assert.ok(full.analysisId);
    assert.equal(runs.size, 0);
    assert.equal((await post('/api/runs', free, { analysisId: full.analysisId })).status, 403);
    assert.equal((await post('/api/runs', other, { analysisId: full.analysisId })).status, 409);
    const saved = await post('/api/runs', pro, { analysisId: full.analysisId });
    assert.equal(saved.status, 201);
    assert.equal((await post('/api/runs', pro, { analysisId: full.analysisId })).status, 200);
    assert.equal(runs.size, 1);
    const loaded = await (await request('/api/runs/' + full.analysisId, pro)).json();
    assert.equal(loaded.results_json.length, 49_000);
    assert.equal(loaded.completeness, 'full');
    assert.equal((await request('/api/runs/' + full.analysisId, other)).status, 404);
    assert.equal((await request('/api/runs/' + full.analysisId + '/compare', other)).status, 404);
    await request('/api/runs/' + full.analysisId, other, { method: 'DELETE' });
    assert.equal(runs.size, 1);
    console.log('Pro, Free, owner isolation, duplicate save, and 49,000-row reload passed.');

    // Procurement and PFEP saves persist the server snapshot, never a browser payload.
    const moduleUpload = async (route, account, sample) => {
      const form = new FormData();
      form.append('csvfile', new Blob([await readFile(path.join(__dirname, 'public', sample))], { type: 'text/csv' }), sample);
      return request(route, account, { method: 'POST', body: form });
    };
    for (const [module, sample, table, expected] of [
      ['procurement', 'sample-po.csv', 'procurement_po_lines', 16],
      ['pfep', 'sample-pfep.csv', 'pfep_parts', 12],
    ]) {
      const anonymous = await (await moduleUpload(`/api/${module}/upload`, null, sample)).json();
      assert.equal(anonymous.analysisId, undefined);
      const scored = await (await moduleUpload(`/api/${module}/upload`, pro, sample)).json();
      assert.ok(scored.analysisId, module + ' upload returns an analysis id when signed in');
      assert.equal((await post(`/api/${module}/runs`, pro, { lines: [{ po_number: 'forged' }], rows: [{ part_number: 'forged' }] })).status, 400);
      assert.equal((await post(`/api/${module}/runs`, other, { analysisId: scored.analysisId })).status, 409);
      assert.equal((await post(`/api/${module}/runs`, free, { analysisId: scored.analysisId })).status, 403);
      const first = await post(`/api/${module}/runs`, pro, { analysisId: scored.analysisId });
      assert.equal(first.status, 201);
      assert.equal((await post(`/api/${module}/runs`, pro, { analysisId: scored.analysisId })).status, 200);
      assert.equal(childTables.get(table).length, expected);
      assert.equal(runs.get(scored.analysisId).module_key, module);
    }
    console.log('Procurement and PFEP snapshot saves, forged payload rejection, and duplicate save passed.');

    await verifyClientIsolation({ request, post, pro, other, free });

    const workbookResponse = await post('/api/inventory/export.xlsx', pro, {
      analysisId: full.analysisId, saved: true, rowIds: [loaded.results_json[0].row_id],
    });
    assert.equal(workbookResponse.status, 200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await workbookResponse.arrayBuffer()));
    assert.equal(workbook.getWorksheet('Inventory').getCell('A2').value, '00000');
    assert.equal(workbook.getWorksheet('Source').getCell('B5').value, 49_000);

    const draftPayload = {
      analysisId: full.analysisId, saved: true, rowIds: [loaded.results_json[0].row_id], helperType: 'expedite_email',
    };
    // AI is off by default per client; the draft is refused until it is on.
    const blocked = await post('/api/ai-helper', pro, draftPayload);
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).code, 'ai_disabled');
    const proDefault = clientsOf(pro).find(client => client.code === 'DEFAULT');
    const patched = await request('/api/clients/' + proDefault.id, pro, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ai_enabled: true }),
    });
    assert.equal(patched.status, 200);
    const draft = await post('/api/ai-helper', pro, draftPayload);
    assert.equal(draft.status, 200);
    assert.match((await draft.json()).text, /00000 at East/);
    invalidDraft = true;
    assert.equal((await post('/api/ai-helper', pro, draftPayload)).status, 502);
    console.log('Text-safe XLSX and grounded AI draft passed.');

    const price = await (await request('/api/billing/price')).json();
    assert.equal(price.price.amount, 4900);
    assert.equal((await post('/api/billing/checkout', null, {})).status, 401);
    assert.equal((await post('/api/billing/checkout', pro, {})).status, 409);
    const checkout = await post('/api/billing/checkout', free, {});
    assert.equal((await checkout.json()).url, mockUrl + '/checkout');
    const portal = await post('/api/billing/portal', pro, {});
    assert.equal((await portal.json()).url, mockUrl + '/portal');
    const webhook = async (id, type) => {
      const body = JSON.stringify({ id, type, data: { object: { mode: 'subscription', customer: 'cus_test_2' } } });
      const signature = realStripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_fixture' });
      return request('/api/billing/webhook', null, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature }, body,
      });
    };
    providerPlans.set('cus_test_2', 'active');
    failBillingWrite = true;
    assert.equal((await webhook('evt_payment', 'checkout.session.completed')).status, 503);
    assert.equal(events.size, 0);
    failBillingWrite = false;
    assert.equal((await webhook('evt_payment', 'checkout.session.completed')).status, 200);
    assert.equal((await (await request('/api/plan', free)).json()).plan, 'pro');
    assert.equal((await webhook('evt_payment', 'checkout.session.completed')).status, 200);
    assert.equal(events.size, 1);
    providerPlans.set('cus_test_2', 'canceled');
    assert.equal((await webhook('evt_cancel', 'customer.subscription.deleted')).status, 200);
    assert.equal((await webhook('evt_delayed', 'customer.subscription.created')).status, 200);
    assert.equal((await (await request('/api/plan', free)).json()).plan, 'free');
    console.log('Checkout, portal, price, billing retry, duplicate event and delayed update passed.');
    if (process.env.TEST_ACCOUNT_BROWSER === '1') await verifyAccountInBrowser(base, mockUrl, pro, file);
    if (process.env.DRY_RUN_DIR) await dryRun({ request, base, account: pro });
  } finally {
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => mock.close(resolve))]);
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
