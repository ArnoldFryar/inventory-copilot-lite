# Changelog

All notable changes to this project will be documented in this file.

## [2.7.0] 2026-12-04: One interface system

### Changed
- Every app screen (inventory, procurement, PO upload and report, PFEP and import, clients, part view, plan and billing, client report) now shares one light system in `public/styles/system.css`: Barlow and Barlow Semi Condensed served locally, a 240 px rail with the active client shown as a job tag, sticky page header, and white panels on a concrete ground.
- Headline figures sit in board strips. Red, amber, green and blue are used only for status; teal only for actions and the current page.
- Sentence case throughout: no uppercase labels, title-case headings or "New" badges. Meta lines use labelled items instead of middle-dot strings.
- Procurement, PO report, PFEP, upload and billing pages rebuilt on the shared layout with the same element ids, so scripts are unchanged in behaviour.
- PO report: findings collapse to four with "Show all"; rule flags, delivery and follow-up statuses read in plain words; supplier table gets the wider column.
- PFEP register: paged at 100 rows, methods shown as Min-max, Kanban, MRP; imports list states alerts instead of an unexplained colour dot.
- Client report uses the app type and palette; tables scroll on phones instead of widening the page.
- Billing page moved into the app shell with a status pill and plan comparison.

### Fixed
- Procurement "Due soon" count was always 0 and labelled 7 days; it now counts due-soon lines and shows the window used (14 days by default).
- PFEP alert counts read fields the summary never had; they now come from the register.
- PFEP empty state offered "Import" when an import already existed.
- PFEP import read "Min-Max", "two bin" and "reorder point" as Other.
- PO report page could overflow horizontally on phones.

### Testing
- `UI_TOUR_DIR=... TEST_ACCOUNT_BROWSER=1 node _test_accounts.js` screenshots 11 screens at 1440 and 390 px and logs any horizontal overflow.

## [2.6.0-phase5] 2026-12-04: Hardening and handoff

### Added
- Cross-user tests on every client-scoped endpoint and on saved run ids (another user's client or run always returns 404); malformed client ids are refused.
- Synthetic engagement dry run (`DRY_RUN_DIR=... node _test_accounts.js`): a fictional client with a 4,000-part PFEP, 1,500 open PO lines and two 5,000-row inventory files through the full loop, with step timings, a PDF report and the workbook.
- `docs/DATA_HANDLING.md` (client-facing data note) and `docs/ROLLOUT.md` (migration and deployment order).

### Changed
- Report print layout: four headline tiles on paper, long tables break across pages instead of leaving blank pages, part numbers do not wrap.

## [2.5.0-phase4] 2026-12-04: Client deliverable

### Added
- Client report at `/report` (print or save as PDF): branded cover, headline dollars, findings written from fixed templates, value-by-status chart, top 25 exceptions by value at risk, unpriced shortages, open orders and PFEP, change since the last review, ABC and aging, data gaps, methodology and assumptions.
- `GET /api/report` and `GET /api/report.xlsx` (Summary, Top exceptions, All rows, Part view, Methodology).
- Comparisons report the dollar change (inventory value, excess, no movement, opportunity) when both runs have costs, shown in the comparison panel.
- Sidebar links to the part view and the client report.
- `_test_report.js` (7 tests: report figures equal the saved run, narrative states the same figures); API, workbook and browser tests for the report.

## [2.4.0-phase3] 2026-12-04: Joined part view

### Added
- `server/lib/partView.js`: joins the client's latest saved inventory run, latest procurement run and PFEP register on part number (exact by default, optional normalized matching per client), with site matched to PO and PFEP plant.
- Net coverage: on hand plus open PO quantity (ordered minus received, cancelled lines excluded) due inside the lead time, reclassified with the run's thresholds. Shows gross and net status, which shortages are covered by open POs, and which depend on POs that are already late.
- PFEP compliance (below min, below reorder point, above max with dollars, within range, no parameters, no record) and parameter drift (reorder point vs lead time x usage, PFEP vs file lead time, unit mismatch) beyond a client tolerance.
- Match-rate panel with unmatched examples and a count of parts that would match if part numbers were normalized; staleness warnings when PO or PFEP data is older than the inventory run.
- `/parts` page and `GET /api/parts`; client settings for part matching, stale-data limit and drift tolerance.
- `_test_partview.js` (12 tests) for every match case; API and browser tests for the part view.

### Changed
- Saved inventory runs record the full threshold set (`thresholdSet`).

## [2.3.0-phase2] 2026-12-04: Dollars and segmentation

### Added
- Unit cost (or extended value) columns; cost falls back to the client's PFEP register. Rows carry inventory value, excess quantity and dollars above the excess threshold, shortage value, value at risk and annual usage value.
- Summary dollars: total value, excess, dead stock excess, no movement, shortage, working-capital opportunity, value coverage, cost sources, aging buckets and ABC totals.
- ABC classification by annual usage value (80/95 by default, configurable per client), with PFEP class as fallback for unpriced rows.
- Per-client thresholds with per-class (A, B, C) overrides, validated on save and recorded on every run.
- Last issue and last receipt date columns with aging (0-12, 12-24, over 24 months).
- Inventory page: value KPIs, value-at-risk column (sortable), ABC filter, No Movement filter and count; dollar fields in CSV and XLSX exports.
- Larger uploads for admin accounts: 25 MB and 250,000 rows (100,000 rows analyze in about 2 seconds).
- `_test_value.js`: 12 hand-checked tests for the dollar math, ABC and thresholds; API tests for PFEP cost fallback and client thresholds.

### Changed
- Stock with zero usage is now **No Movement** (Medium) instead of No Usage Data (Low). No Usage Data remains for zero usage with nothing on hand.
- Rule version is `inventory-3`. Runs saved earlier do not compare with new runs.
- Comparison risk order includes No Movement, and the comparison basis includes the client thresholds.

## [2.2.0-phase1] 2026-12-04: Client layer

### Added
- Clients (engagements): `clients` table, `/clients` management page and `/api/clients` (create, update, close, reopen, delete with typed code). Deleting a client removes its runs, PO data, PFEP parts and mapping profiles.
- Sidebar client switcher; the active client is sent as `X-Client-Id` and verified server-side on every request. Users without clients get a default client.
- Saved mapping profiles per client or for all clients (`/api/mapping-profiles`), offered and auto-applied in the inventory mapping review.
- Per-client AI switch, off by default, enforced for inventory AI drafts and the procurement AI summary.
- Per-client thresholds and report branding fields (used from Phase 2 and Phase 4).
- Migration `supabase/migrations/0002_clients.sql`.
- Tests: client isolation (runs, comparisons, PFEP parts, profiles), close and reopen, delete-all, cross-user access, AI switch; browser test for client switching and client-scoped history.

### Changed
- Inventory, procurement and PFEP uploads, saves and lists are scoped to the active client.
- PFEP part numbers are unique per client (previously per user, so two clients with the same part number overwrote each other).
- Comparisons choose and accept baselines only from the same client; the interim same-file-name guard is removed.
- `PROCUREMENT_AI_SUMMARY` is replaced by the per-client AI switch.
- Procurement and PFEP tables are server-only; signed-in browsers can no longer write them directly with the public key.

## [2.1.0-phase0] 2026-12-04: Stabilize

### Changed
- Procurement and PFEP saves now persist a server-held snapshot of the upload analysis (`analysisId`), matching inventory. Browser-supplied lines, rows and alerts are no longer accepted. Saves are idempotent on the analysis id.
- The procurement AI run summary is off by default. Set `PROCUREMENT_AI_SUMMARY=true` to send saved runs to the AI provider.
- Automatic comparison baselines also require the same file name, so one company's file is never compared against another's. Phase 1 replaces this with client scoping.
- `AI_MODEL` is now an optional override; when blank, `server/ai/config.js` `MODEL_MAP` chooses the model per helper.
- `npm start` loads `.env` when present.

### Fixed
- Procurement dates such as `2026-02-30` were accepted from ISO timestamps; they are now rejected.
- The PFEP import page never redirected after a successful save because the API returned `run_id` but the page checked `id`.

### Added
- `_test_modules.js`: 20 tests for procurement ingest and every scoring rule, supplier rollups and concentration, PFEP ingest and every register check.
- Account-suite coverage for procurement and PFEP snapshot saves, forged payload rejection and duplicate saves.
- ESLint (`npm run lint`), run in CI.

### Removed
- Unused files: `public/landing.html`, `public/landing.css`, `public/executiveSummary.js`, `public/js/dailySignal.js`, `public/js/startYourDay.js`, `client/lib/supabaseClient.js`; the unused `nodemailer` dependency and dead code flagged by lint.

## [2.0.0] 2026-11-20: Inventory v2

Summary of work between March and November 2026 (see git history for detail):
- Procurement Copilot: PO ingest, five scoring rules, supplier rollups, insights and an AI run summary (March to April).
- PFEP register import and checks (April).
- Excel workbook imports with worksheet and header detection (July).
- Premium dashboard refresh, AI safeguards and request policy (July).
- Inventory v2 workbench: guided column review, calendar conversions, server-held snapshots for saves and exports, plant pilot, production safeguards (November).

## [Unreleased] — 2026-03-16

### Added — User Accounts & Saved History (Supabase)
- **`supabaseClient.js`** — Server-side Supabase client singleton with JWT verification helper (`verifyToken`). Gracefully exports `null`/`false` when env vars are missing so anonymous mode keeps working.
- **`supabase_migration.sql`** — Database schema: `analysis_runs` table with UUIDs, jsonb columns for summary/results, Row-Level Security policies scoped to `auth.uid()`, and a composite index on `(user_id, uploaded_at)`.
- **`.env.example`** — Template documenting all environment variables (PORT, PLAN, rate limits, Supabase URL/keys).
- **`public/auth.js`** — Frontend auth module. Dynamically loads Supabase browser SDK from CDN, fetches config from `/api/auth-config`, and exposes `signUp`, `signIn`, `signOut`, `getSession`, `getToken`, `onAuthChange` on `window.authModule`.
- **Server routes** — `/api/auth-config` (public, returns Supabase URL + anon key), `requireAuth` middleware, `/api/runs` CRUD (POST/GET/GET:id/DELETE) with ownership enforcement.
- **Frontend auth UI** — Sign In button in header, account menu (email + sign out), auth modal (email/password sign-in and sign-up), Save to History button in action bar, history section with load/delete per run.
- **6 new regression tests** (P25) for `supabaseClient` module shape + graceful degradation when unconfigured. Total: **95 tests**, all passing.
- **README.md** — Added Supabase setup section (create project, run migration, set env vars, enable email auth).

### Changed
- **`server.js`** — Added Supabase import, updated CSP `connect-src` to allow Supabase URL, raised JSON body limit from 4 KB to 10 MB (for results_json payloads), added `requireAuth` middleware and full `/api/runs` CRUD.
- **`public/index.html`** — Added auth.js script tag, account menu in header, auth modal dialog, Save to History button, history section. Updated footer version to v0.4.
- **`public/script.js`** — Added auth DOM refs, auth state management, modal open/close/toggle/submit handlers, sign-out handler, `onAuthStateChanged` listener, Save to History handler (POST /api/runs), history panel (fetch/render/load/delete runs), auth initialization on page load.
- **`public/style.css`** — Added styles for account menu, sign-in button, auth modal, auth form inputs/errors, save-run button, history list items. Updated print stylesheet to hide all auth/history UI.
- **`package.json`** — Added `@supabase/supabase-js@2` dependency.

### Previous — Plan / Monetization Shell

### Removed
- **`inventory-copilot-lite/` sub-folder** — Deleted in full. This was an earlier prototype that pre-dated the current architecture. It contained its own `server.js` (no rate-limiting, no column-alias resolution, no BOM handling), a simpler `analyzer.js` (inline thresholds, no `config.js`/`columnMap.js`), and dependencies on `openai`, `cors`, and `dotenv` that are not used by the active app. All functionality has been superseded by the root-level application.
- **`inventory-copilot-lite/node_modules/`** — Removed along with the prototype folder above. These were the prototype's installed dependencies; they have no relation to the active app's `node_modules`.

### Added
- **`.gitignore`** — New root-level file. Excludes `node_modules/`, `uploads/`, `.env` / `.env.*`, generated CSV exports (`exports/`, `*.csv.out`, `*.export.csv`), and common OS/editor artefacts (`.DS_Store`, `Thumbs.db`, `.idea/`, `.vscode/`, `*.log`, etc.).
- **`README.md`** — New file. Includes quick-start instructions, accepted CSV column aliases, an **Active App Structure** section that lists every canonical file/directory, and a summary table of what was removed and why.

### No behaviour changes
- Zero modifications to `analyzer.js`, `config.js`, `columnMap.js`, `csvIngest.js`, `server.js`, or any frontend file.
- All 73 regression tests pass (`npm test`).
