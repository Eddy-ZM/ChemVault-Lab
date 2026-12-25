# Extract transition and late-discovery procedure

ChemVault Lab is the canonical home for all former Extract product journeys. The 2026-07-12 operational inventory found no production Extract database, object store, queue, billing configuration, or resolvable legacy API to migrate. Consequently, no user data was fabricated, copied, or deleted during the cutover.

## Reconciliation on 2026-12-25

The old web host returned a 307 to Lab for the homepage and documents. The old web API returned a 410 with a successor link. Checks of the configured Cloudflare account, deployment settings, GitHub environment names, local project configuration and Docker named volumes found no attributable Extract production database or object store. No original Extract data was available to migrate or remove. This inventory only covers those locations. Unattributed Lab objects remain untouched.

Lab previously saved some source files with an empty D1 storage key. The reader resolves the legacy filename only inside its owner and analysis prefix, checks the length and any available original name, and rejects ambiguous duplicates. New uploads save ordered keys and parsed blocks. No in-place rewrite of old objects is required.

## Changes in this checkout

The first authenticated workspace request after deployment checks for the D1 objects from `0007_extract_batch.sql`, `0008_extract_projects.sql` and `0009_workspace_members.sql`. If needed, it creates the missing tables, indexes and membership cleanup triggers in one batch. Existing analyses and attachments stay in place. Environments that run D1 migrations independently can still apply the same idempotent statements. The schema test checks that the bundled SQL matches the migration files.

Single-file analysis, batch processing, re-extraction and SDK uploads with `auto_extract=true` use Lab's private local extraction worker and OCR. Worker outages fail the request without forwarding the file to another provider. Successful analyses count against the same London-day allowance. Keep the batch page open while processing. A minute limit defers the next item automatically. After a daily limit, resume after midnight in London.

To verify locally, run `npm test`, `npm run lint`, `npm run build` and `npx wrangler pages functions build functions --outdir .wrangler/verify`. Smoke test in an isolated Pages development state with local D1/R2 and test credentials.

| Area | Lab behavior |
| --- | --- |
| Projects and workspaces | Create private collections and move documents. Existing records without links remain in their owner's personal project. |
| Document evidence | Read pages, blocks, tables, chunks and source bytes. Reanalysis creates a separate result. Token counts are rough estimates and price is unknown unless measured. |
| Review | Normalize the whole analysis or one record. Corrections retain the raw extraction. Concurrent updates use a revision check. Normalization uses local rules. External PubChem enrichment and RDKit validation are outside this adapter. |
| Search and export | Search source text and scientific records. For text queries, follow `nextOffset` with `offset` until null. Project CSV, XLSX and JSON recheck approval at download time. Individual reports retain source values and revisions. |
| Batch | Each item has a separate retry and cancellation state. The browser advances jobs one item at a time. Long-running jobs may require reopening the batch or calling `POST /api/batch/jobs/:id/process`. |
| SDK | Use a current Lab bearer session with either `/v1` or `/api/v1`. Legacy API keys do not authenticate. With the default `auto_extract=false`, SDK uploads parse without model inference. A separate extraction returns a new result ID. Follow authenticated download links with the same session. |
| Sharing | Off by default. When enabled, manually share a single-use invitation link with the intended User System email. Recipients see project and analysis previews in custom workspaces only. Membership does not grant access to original files, editing, or shared billing. |
| Other services | User Center owns sign-in. Lab retains its current quota checks. Legacy Stripe checkout, developer key issuance, personal provider keys and external webhooks remain disabled. Support requests open a mail draft. |

The [private archive rehearsal](extract-recovery.md) uses synthetic fixtures in tests. It does not import real data into production. It rejects unresolved ownership and incomplete file sets.

## Routing and ownership

- New uploads, extraction, normalization, review, search, exports, batch work, and Files writeback run in Lab.
- Compatibility endpoints use the authenticated Lab session subject as the owner; callers cannot select another owner in a request body or query string.
- The old browser application redirects product paths to Lab.

## If legacy data is discovered later

1. Freeze the environment in read-only mode and record its account, region, database, object store, queue, and billing owner.
2. Call Extract's protected `/internal/sunset/census` endpoint and resolve non-zero subscriptions, open jobs, and pending exports.
3. Call `/internal/lifecycle/{userSystemId}` with `action=export` for each affected owner. Store the response in encrypted, access-controlled evidence storage and record its SHA-256 checksum.
4. Reconcile every `objectInventory` entry with the legacy object store. The lifecycle JSON intentionally reports `contentIncluded=false`; source objects must be handled separately when they exist.
5. Map only verified records into Lab. Preserve the original Extract identifiers and timestamps as provenance; never infer missing scientific values.
6. Have the owner verify counts and representative records in Lab. Keep the legacy export read-only through the approved retention window.
7. Run lifecycle deletion only after workspace transfer, subscription cancellation, export verification, object reconciliation, and explicit deletion approval.

The lifecycle secret is service-only. It must never be exposed to a browser, committed to Git, or reused as a user session token.
