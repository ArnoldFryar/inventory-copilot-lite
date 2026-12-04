# How client data is handled

A one-page note to share with a client before they send data. Fill in the bracketed items for your deployment and confirm them before each engagement.

## What we receive

Exports you choose to share: an inventory snapshot (part number, quantity on hand, usage, lead time and optionally unit cost, site, supplier and last issue date), open purchase order lines, and your PFEP register. We do not connect to your ERP.

## Where it is processed and stored

- The application runs on [Railway, region]. Data in transit is encrypted with TLS.
- Uploaded files are processed in memory and on a temporary disk, then deleted as soon as the analysis finishes. Files abandoned mid-upload are removed within an hour.
- An unsaved analysis is held in server memory for up to 30 minutes so it can be saved or exported, then discarded.
- Saved analyses, PO lines and PFEP parts are stored in a Supabase Postgres database in [Supabase region]. Backups follow the Supabase project's backup schedule [plan and retention].
- Your data is kept in its own client workspace. Every request is checked against the signed-in consultant's account and the client workspace. Database rules limit each account to its own rows, and browsers cannot write to the data tables directly; all writes go through the server.

## Who can see it

Only the consultant's account. There are no client logins, shared links or third-party analytics on your data. The app records simple usage events, such as "analysis completed" with a row count; it does not put part numbers or file contents in them.

## AI

AI features are **off** for every client unless you agree to turn them on. When on, the drafting tools send only the selected rows' facts (part number, site, status, quantities, coverage) or a summary of PO risk (PO numbers, suppliers, short item descriptions) to the AI provider [OpenAI] to draft text. Whole files are never sent. The provider's own data-use and retention policy applies [link to the current policy]. All figures in reports are calculated without AI.

## Retention and deletion

Data stays in your workspace until the engagement ends. At close, the workspace is closed (read-only) and then deleted on request or within [N] days. Deleting a client workspace removes every saved analysis, PO line, PFEP part and mapping profile for that client in one step. Copies in database backups expire on the backup schedule above.

## Your outputs

Reports and workbooks we produce for you are yours. They state the data date, the thresholds and assumptions used, and any data gaps, so every figure can be traced back to your exports.
