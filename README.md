# Inventory Copilot Lite

OpsCopilot-Lite — a lightweight inventory triage tool that ingests CSV and Excel (.xlsx) exports from ERP/WMS systems and returns a prioritised list of parts needing attention (stockout risk, excess inventory, slow movers).

## Quick start

Use the Node.js release in `.nvmrc`.

```sh
npm ci
npm start
npm test
npx playwright install chromium
npm run test:browser
```

Upload a CSV or XLSX export up to 5 MB and 50,000 rows. OpsCopilot can suggest common ERP column aliases. Use **Review column mapping** to select custom headers, choose a worksheet, or confirm a calendar conversion. The **Run sample** button previews a ready-made export.

| Fields | Inventory results |
| --- | --- |
| Part number and on hand | Quantity and zero-stock review |
| Add positive daily usage | Days of coverage, No Movement for stock with zero usage |
| Add comparable lead time | Shortage risk ranking |
| Add unit cost or extended value | Inventory value, excess and no-movement dollars, value at risk, ABC classes |
| Add last issue date | Aging of no-movement and dead stock |

When the file has no cost column, unit cost and ABC class come from the client's PFEP register. Missing cost is shown as a data gap, never as zero. Excess dollars are the stock above the excess threshold (2 x lead time of usage by default), not the whole line, and the working-capital opportunity is excess dollars plus no-movement dollars.

Thresholds can be set per client and per ABC class on the Clients page; every run records the thresholds it used. Admin (consultant) accounts can upload files up to 25 MB and 250,000 rows; everyone else up to 5 MB and 50,000 rows.

Signed-in users may remember mappings in the current browser. Missing inputs remain visible as data needs. Confirm open POs, allocations and demand in the ERP before acting on coverage results.

## App structure

```
inventory-copilot-lite/
├── server.js                 Express bootstrap: security headers, static files, route mounting
├── analyzer.js               Inventory classification (thresholds live in config.js)
├── columnMap.js              Inventory header aliases and resolution
├── csvIngest.js / xlsxIngest.js   CSV and workbook parsing, encoding and header detection
├── comparator.js             Run-to-run comparison rules (see COMPARISON_RULES.md)
├── plans.js                  Free/Pro entitlements and Stripe configuration
├── aiHelpers.js              AI draft helpers (OpenAI-compatible API)
├── supabaseClient.js         Server-side Supabase client and token verification
├── supabase_migration.sql    Database schema
├── server/
│   ├── routes/               HTTP routes (upload, history, export, ai, billing, procurement, pfep, ...)
│   ├── controllers/          Route handlers with persistence logic
│   ├── lib/                  Procurement and PFEP engines, snapshots, plan access, telemetry
│   ├── middleware/           requireAuth
│   └── ai/                   Prompts and model map
├── public/                   Static frontend (vanilla JS, no build step)
├── _test_regression.js       Inventory engine and policy tests
├── _test_modules.js          Procurement and PFEP engine tests
├── _test_http.js             HTTP security and route-contract tests
├── _test_accounts.js         Accounts, saves, export, AI and billing against a mock Supabase
└── _test_workbench.js        Browser workflow tests (Playwright)
```

Uploads for the inventory module are staged in the OS temp folder; procurement and PFEP uploads use `uploads/`. Both are deleted after processing. Saved runs for every module are written from a server-held snapshot of the analysis, never from a browser payload.

Run `npm run lint` before committing; CI runs lint, every test suite and `npm audit`.

## Clients

Every saved run, PFEP part, PO line and mapping profile belongs to a client. Choose the active client in the sidebar and manage clients at `/clients`: create, rename, switch AI on or off (off by default), set thresholds and report branding, close at the end of an engagement, or delete a client with all of its data. A signed-in user without clients gets a default "My company" client automatically, so self-serve accounts work unchanged.

The browser sends the active client in an `X-Client-Id` header; the server checks that the client belongs to the user on every request. Comparisons only use baselines from the same client.

## Part view

`/parts` joins the active client's latest saved inventory run, latest saved procurement run and PFEP register on part number. It shows coverage before and after open POs due inside the lead time, PFEP compliance (below min, below reorder point, above max), parameter drift and how well the files match. Part numbers match exactly unless the client is set to normalized matching. Save the inventory and procurement runs first; the view always uses saved data.

## Client report

`/report` builds the deliverable for the active client from its latest saved inventory run (or `?run=<id>`), the part view and the change since the previous comparable run. Use the browser's Print or Save as PDF; branding (accent colour, prepared for) comes from the client settings. **Download workbook** gives the same content as an Excel file. Every figure comes from the saved run, and the findings are written from fixed templates, not AI.

## Rollout and data handling

See `docs/ROLLOUT.md` for the order to apply migrations and deploy, and `docs/DATA_HANDLING.md` for the note to share with clients before they send data.

## Database migrations

`supabase_migration.sql` is the baseline schema. Later changes live in `supabase/migrations/` as numbered files. Apply them in order, in a staging project first:

| File | Adds |
| --- | --- |
| `0002_clients.sql` | `clients`, `mapping_profiles`, `client_id` on runs, PFEP parts and procurement tables; backfills existing data to an "Internal" client; makes those tables server-only |

Apply a migration before deploying the code that needs it.

## Configuration

All classification thresholds are centralised in [`config.js`](config.js). Adjust values there; do not hard-code thresholds in `analyzer.js`.

AI helpers are authenticated and rate limited per account. The defaults in
`.env.example` cap requests at 20 per 15 minutes and bound the analysis,
selection, supplier-group, and refinement payload sizes before provider calls.
Tune the `AI_RATE_*` and `AI_MAX_*` values for the capacity of your deployment.

The hostname diagnostic route is off by default. Set
`ENABLE_HOST_DIAGNOSTICS=true` only while actively troubleshooting routing.

## Quality Gates

`npm test` runs both the core regression suite and live HTTP integration checks.
The HTTP suite verifies the security-header baseline, safe JSON errors,
telemetry event compatibility, disabled diagnostics, and authentication order
for premium AI requests.

## Deployment

The app is a single-process Node 24 and Express 5 server. Set `PORT` via environment variable (default: `3000`). No database or external API dependencies are needed for the core analysis — Supabase is optional for user accounts and history.

---

## Supabase Setup (Optional)

The app works fully without Supabase — anonymous access, sample data, upload, and analysis all function. To enable **user accounts and saved analysis history**, set up Supabase:

### 1. Create a Supabase project

Go to [supabase.com](https://supabase.com) and create a free project.

### 2. Run the database migration

Open the **SQL Editor** in your Supabase dashboard and paste the contents of [`supabase_migration.sql`](supabase_migration.sql). This creates the `analysis_runs` table with Row-Level Security.

### 3. Set environment variables

Copy `.env.example` to `.env` and fill in the three Supabase values (`npm start` loads `.env` automatically):

```bash
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_ANON_KEY=eyJ...          # public anon key (safe for browser)
SUPABASE_SERVICE_KEY=eyJ...       # service-role key (server-only, never exposed)
```

### 4. Enable email/password auth

In the Supabase dashboard under **Authentication → Providers**, ensure **Email** is enabled. No SMTP setup is required for development (Supabase sends confirmation emails via its built-in mailer).

### 5. Restart the server

```bash
npm start
```

When configured, users can sign in and open or delete their saved runs. Pro users may save new customer analyses explicitly. Free includes full-file counts and a preview of 50 ranked rows.

### Inventory v2 rollout

For an existing database, apply the **Inventory v2** section at the end of `supabase_migration.sql` in staging before starting the updated service. For a new database, apply the full migration. Configure the Supabase password recovery redirect allowlist for the application origin and test with separate Free and Pro accounts. Run Stripe's test checkout, cancellation and delivery retry before enabling paid traffic. Publish the build using the Git SHA that passed the checks.

Raw inventory uploads use a private temporary folder. Normal completion deletes the file. Periodic cleanup removes abandoned files older than one hour. Signed-in Pro analyses are held in a bounded, process-local cache for up to 30 minutes, or until saved or deleted. A restart or cache eviction can require reanalysis. Keep this deployment single-instance or use a shared private cache before scaling. Saved results remain in Supabase until deletion, subject to the deployment's provider backup schedule. AI only receives bounded selected row facts and requested guidance to draft follow-up. Review provider retention before using customer data.
