# Recovering a private Extract project in a local Lab snapshot

Use `scripts/extract-migration.mjs` for one verified owner at a time after the [Extract census and freeze](extract-migration.md). Run from the Lab checkout with dependencies installed and Node 24. Use an access-controlled local directory outside Git and outside any synced folder. The files contain private source material, results and review history.

## Prepare the evidence

1. Preserve the complete JSON response from Extract's authenticated lifecycle export, including the envelope, a nonempty request ID and `data.contentIncluded = false`. Record its SHA-256 over the exact bytes. Keep any original export job downloads, billing evidence and other account archives separately. The lifecycle response does not contain the source file bytes or a complete inventory of those other systems.
2. Export each `objectInventory` file into a dedicated `objects` directory at its exact storage key, for example `objects/documents/p1/d1/data.csv`. Record SHA-256 digests independently at the source. Reconcile totals against the frozen census across all owners. Do not derive an expected digest from the copy being checked.
3. Verify the Extract account and destination User System subject against the owner directory and request log. Copy the exact Lab subject into `labOwnerId`, including the `user-system:` prefix and original case. Extract can select users by email, so the route parameter alone cannot establish the destination owner. A trusted operator records that decision in an access-controlled mapping file. The script checks the binding and digests locally. It cannot authenticate a forged manifest or establish ownership on its own.

Example `mapping.json` with placeholders for the lowercase 64-character hex digests

```json
{
  "verified": true,
  "requestId": "job_1",
  "extractUserId": "u1",
  "email": "owner@example.invalid",
  "labOwnerId": "user-system:user_42",
  "exportSha256": "<digest of the original lifecycle.json>",
  "objectSha256": {
    "documents/p1/d1/data.csv": "<digest from the source object>"
  }
}
```

## Run and verify

On Windows, substitute the protected directory containing the evidence. The first invocation performs a read-only preflight. The second builds a fresh local snapshot. The last command repeats all source checks and compares the existing snapshot read-only.

```powershell
$root = 'D:\private-recovery\owner-01'
$inputs = @('--export', "$root\lifecycle.json", '--mapping', "$root\mapping.json", '--objects', "$root\objects")
node scripts/extract-migration.mjs @inputs
node scripts/extract-migration.mjs @inputs --target "$root\lab-snapshot" --apply-local
node scripts/extract-migration.mjs @inputs --target "$root\lab-snapshot"
```

Expect `preflight`, `created_and_verified`, then `verified`. A second apply to the identical destination also returns `verified`. Retain the JSON counts, excluded categories and checksums with the original evidence. A blocked operation exits nonzero. A new target is published only after checking every projected database field, foreign key, file digest and generated artifact. A conflicting target is never overwritten. For changed inputs, use a fresh directory and reconcile the differences.

- The local target contains `lab.sqlite` initialized with Lab's migrations, an `objects/` tree and `extract-snapshot.json` with snapshot checksums and counts. Each private project keeps its ID and name, including empty projects. Each document maps to one analysis, its original file, and a project assignment. The analysis ID is `extract-<document-id>`.
- Database rows preserve the verified subject and logical R2 keys such as `analyses/user-system:user_42/extract-d1/source-files/d1`. Windows reserves the colon in path components. Only the local file path substitutes `owner-<digest>` for the owner segment, where `<digest>` is the lowercase hex SHA-256 of the full UTF-8 subject. A local reader maps that key to `objects/analyses/owner-<digest>/extract-d1/source-files/d1`. Use the database keys for object storage.
- The Lab analysis projects chemical entities and measurements without inventing missing quantities. The original project, document, evidence, reactions, measurements, reviews, pages, blocks, chunks, jobs, runs and source digests remain in `analysis.extract_origin`. Markdown and LaTeX use Lab's generators. Lab builds the workbook on download.
- Shared projects, unverified owners, unresolved record links, open jobs, paid active or trial subscriptions, unlisted page images, unknown collections, oversized analysis rows and missing or changed files block the entire package. Preserve the originals for separate review. Never remove records to force a passing result.
- Workspace memberships, account settings, keys, request logs, billing, usage, historical batch metadata, audit data, messages and webhooks stay in the restricted archive. The report lists their nonempty counts under `excluded`. Do not enable old credentials, jobs or billing in Lab.

This tool creates an isolated local rehearsal only. It has no live D1 or R2 connection, source deletion or automatic deployment. A successful rehearsal covers the supplied private export. It cannot certify an entire environment. Compare counts with the frozen inventory and have the owner review representative files and records before any production cutover.

Run the integration checks with `npm test -- tests/extract-migration.test.ts`. They use synthetic data and disposable local directories.
