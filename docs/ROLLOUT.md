# Rolling out the consulting build

The work arrives as five stacked branches, one per phase. Each branch contains the ones before it, so `phase-5-hardening` is the complete build.

| Branch | Adds | Needs a database change |
| --- | --- | --- |
| `phase-0-stabilize` | Snapshot saves for procurement and PFEP, AI defaults, lint, module tests | No |
| `phase-1-clients` | Client workspaces, switcher, mapping profiles, per-client AI | **Yes: `supabase/migrations/0002_clients.sql`** |
| `phase-2-dollars` | Unit cost, dollar metrics, No Movement, ABC, client thresholds | No |
| `phase-3-part-view` | Joined part view (open POs, PFEP compliance, drift) | No |
| `phase-4-report` | Client report and workbook, dollar comparisons | No |
| `phase-5-hardening` | Cross-user tests, synthetic dry run, these docs | No |

## Steps

1. **Staging database.** Create a second Supabase project (or a branch) as staging. Run `supabase_migration.sql`, then `supabase/migrations/0002_clients.sql`, in the SQL Editor. Both are safe to re-run.
2. **Staging app.** Point a Railway preview environment at staging (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_KEY`) and deploy `phase-5-hardening`.
3. **Check staging.** Sign in with your admin account and:
   - confirm existing runs appear under the client "Internal";
   - create a client, import `public/sample-pfep.csv`, upload `public/sample-po.csv` and `public/sample.csv`, save each;
   - open the part view and the client report, print to PDF, download the workbook;
   - create a second client and confirm none of the first client's data appears.
4. **Production database.** Take a backup, then run `0002_clients.sql` on production. Do this **before** deploying: the new code writes `client_id`, which the old schema does not have.
5. **Merge and deploy.** Merge the pull requests in order (phase 0 into `main`, then each next phase), or merge `phase-5-hardening` directly. Railway deploys `main`.
6. **Smoke test production** with the same checks as step 3.

## Settings to review

- `is_admin` on your profile row gives the larger upload limits (25 MB, 250,000 rows). Move the admin seed out of `supabase_migration.sql` into a one-off statement so your email is not in the repository.
- `AI_MODEL` is now optional; leave it blank to use the per-helper models.
- `PROCUREMENT_AI_SUMMARY` is gone; AI is switched per client on the Clients page.
- Set an error alert on Railway logs and confirm the Supabase backup schedule on your plan.

## Before the first client

- Run a dry run on a real (anonymized) export: time each step, and check the report's dollar figures against a quick Excel check of the same file.
- Fill in and send `docs/DATA_HANDLING.md`.
- Set the client's accent colour and "prepared for" line on the Clients page.

## Running the synthetic dry run locally

```sh
mkdir -p dry-run
TEST_CHROMIUM_PATH=/path/to/chrome DRY_RUN_DIR=dry-run node _test_accounts.js
```

It creates a fictional client with a 4,000-part PFEP, 1,500 open PO lines and two 5,000-row monthly inventory files, prints step timings, and writes the report PDF and workbook to `dry-run/`.
