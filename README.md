# ChemVault Lab

ChemVault Lab is an independent Web and future App system for organizing completed laboratory records. It accepts lab notebooks, experiment handouts, raw data tables, PDFs, images, Word files, spreadsheets, and selected instrument text exports, then produces structured JSON, Markdown, LaTeX `.tex`, and real `.xlsx` Excel workbooks for lab report preparation.

The project is built with Vite + React + TypeScript and Cloudflare Pages Functions. The structure keeps the UI, parsers, AI providers, OCR providers, Excel generation, authentication, storage, and API modules separate so the product can later be packaged as a PWA, iOS/iPadOS app, macOS app, or Windows app.

## Local Run

```bash
npm install
npm run dev
```

Run the Cloudflare Pages Functions version locally:

```bash
npm run build
npm run dev:pages
```

Run validation:

```bash
npm run lint
npm run test
npm run build
npm audit --omit=dev
```

## Environment Variables

Use `.env.local` for Vite/local fallback and `.dev.vars` for Wrangler Pages Functions. Both are ignored by git.

```env
AI_PROVIDER=local
STORAGE_BUCKET=
DATABASE_URL=
JWT_SECRET=
LAB_ACCESS_CODE=
USER_SYSTEM_URL=https://user.chemvault.science
USER_SYSTEM_PROFILE_ENDPOINT=/api/auth/handoff/verify
USER_SYSTEM_EXCHANGE_ENDPOINT=
USER_SYSTEM_CLIENT_ID=
USER_SYSTEM_CLIENT_SECRET=
USER_SYSTEM_REQUIRED_SERVICE=chemvault-lab
OCR_PROVIDER=local
APP_BASE_URL=http://localhost:5173
NODE_ENV=development
```

`JWT_SECRET` secures the session issued after a ChemVault User System handoff. The access-code fallback supports development only. Analysis requires a registered account.

## Uploading Files

Open `/analyse`, drag in files, choose whether a handout is included or let the app auto-detect it, and optionally enter experiment name, course, date, operator, output language, and desired output formats.

Supported files:

- PDF
- DOCX
- XLSX
- CSV
- PNG
- JPG / JPEG
- WEBP
- TXT
- ASC
- JDX / DX

Readable PDFs, DOCX text, DOCX tables, XLSX sheets, CSV tables, JCAMP-DX spectra, and HPLC-style text exports are parsed directly. Images and scanned documents use the OCR adapter path; if OCR is not configured, the output is explicitly marked low confidence instead of being fabricated.

## Lab Workspace

ChemVault Lab includes selected app-workspace functions merged from the older ChemVault app surface, rebuilt under the Lab name, routes, icon, and data model.

- `/dashboard` gives a Lab workspace overview, recent analyses, review counts, and quick actions.
- `/documents` lists completed Lab analysis document sets.
- `/review` and `/documents/:id/review` record approvals, corrections, rejections and normalized values with a revision history.
- `/documents` lists saved analyses and includes search across extracted experiment titles, reactions, chemicals, procedures, observations, raw data, and warnings.
- `/projects` and `/workspaces` organize uploads and existing records. Personal projects are private.
- `/search` and `/database` search scientific records and original text, with project, review and type filters.
- `/batch` creates one result per selected document. Open the batch to resume processing, retry failures or cancel pending work.
- `/exports` provides per-analysis reports (Excel, JSON, Markdown, LaTeX) and approved project data (JSON, CSV, Excel).
- `/usage` summarizes Lab analysis activity.
- `/settings` manages User System sign-in state and local Lab cache controls.

Public product pages from the older Extract surface now exist under the Lab brand: `/features`, `/demo`, `/use-cases`, `/security`, `/docs`, `/contact`, `/pricing`, `/account`, `/batch`, `/workspaces`, and `/developers`.

Member invitations require the User System and an explicit `LAB_WORKSPACE_SHARING=enabled` setting. Shared previews exclude originals and private projects. Billing checkout, personal API keys, developer keys and external webhook delivery remain disabled. See [migration scope and checks](documentation/extract-migration.md).

## Extract Consolidation

ChemVault Lab is now the consolidation target for the former ChemVault Extract web app and API surface.

Primary domain:

```text
https://lab.chemvault.science
```

Unified API base:

```text
https://lab.chemvault.science/api
```

Current Cloudflare deployment:

- Pages project: `chemvault-lab`
- Stable Pages URL: `https://chemvault-lab.pages.dev`
- D1 database: `chemvault-lab`
- R2 bucket: `chemvault-lab`
- Custom domain requested: `lab.chemvault.science`
- Required DNS record when the custom domain is still pending: `CNAME lab chemvault-lab.pages.dev`

Compatibility endpoints are implemented in Lab for the old Extract-style core API surface:

- `GET /health`
- `GET /api/contact` returns the public support address. The contact page opens a draft in the user’s email client.
- `GET|POST /api/auth/logout`
- `GET|POST /api/auth/register`
- `GET /api/documents`
- `POST /api/documents/upload`
- `POST /api/documents/batch-upload`
- `POST /api/documents/batch-extract-ai`
- `GET|PATCH /api/documents/:id`
- `GET /api/documents/:id/sources/:index`
- `GET /api/documents/:id/pages`
- `GET /api/documents/:id/blocks`
- `GET /api/documents/:id/tables`
- `GET /api/documents/:id/chunks`
- `GET /api/documents/:id/extractions`
- `GET /api/documents/:id/normalized-records`
- `GET /api/documents/:id/review-items`
- `POST /api/documents/:id/estimate-ai-cost`
- `POST /api/documents/:id/extract-ai`
- `POST /api/documents/:id/normalize`
- `POST /api/batch/extract-ai`
- `GET /api/batch/jobs`
- `GET /api/batch/jobs/:id`
- `POST /api/batch/jobs/:id/process`
- `POST /api/batch/jobs/:id/cancel`
- `POST /api/batch/jobs/:id/retry-failed`
- `GET /api/jobs/:id`
- `GET /api/search`
- `GET /api/database`
- `GET /api/exports`
- `POST /api/exports`
- `GET /api/exports/download`
- `GET /api/review-items`
- `GET|PATCH /api/review-items/:id`
- `GET /api/usage/current-month`
- `GET|POST /api/projects`
- `GET /api/projects/:id`
- `GET|POST /api/workspaces`
- `GET|PATCH|DELETE /api/workspaces/:id`
- `PATCH|DELETE /api/workspaces/:id/members/:memberId`
- `GET /api/workspaces/:id/members`
- `GET /api/workspaces/:id/invites`
- `POST /api/workspaces/:id/invites`
- `POST /api/workspaces/invites/:inviteId/accept`
- `GET /api/settings/ai`
- `GET /api/settings/ai/openai-key`
- `POST /api/settings/ai/openai-key`
- `POST /api/settings/ai/test-openai-key`
- `GET /api/settings/api-keys`
- `GET /api/settings/webhooks`
- `POST /api/records/:type/:id/renormalize`

Old Extract web paths such as `/documents/:id`, `/database`, `/batch`, `/developers`, `/account`, `/pricing`, `/docs`, `/login`, and `/register` route into Lab equivalents. Any old Extract API route that has no Lab implementation returns a structured `410` response with the Lab API base and available core routes.

Cutover steps after deploying Lab:

1. Add `lab.chemvault.science` as the custom domain for the `chemvault-lab` Cloudflare Pages project.
2. Set production environment variables on the Lab project.
3. Deploy the User System handoff changes so Lab sign-in works.
4. Smoke test `https://lab.chemvault.science`, `/dashboard`, `/analyse`, `/documents`, `/api/documents`, `/api/search`, and downloads.
5. Remove old Extract Cloudflare custom domains only after the Lab smoke test passes. The old Extract config used `app.chemvault.science` for the web worker and `api.chemvault.science` for the API gateway.
6. Retire the old Extract Pages/Workers once DNS and users have moved to Lab.

## User System Login And Private History

The app is wired for ChemVault User System sign-in:

- `GET /api/auth/user-system/start`
- `POST /api/auth/user-system/callback`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `GET /api/history`

The primary sign-in button sends users to `USER_SYSTEM_URL/api/auth/handoff/start?returnTo=<Lab callback>`. If the user is not already signed in, User System redirects them to login and then resumes the handoff route. The handoff route appends a short-lived token to the Lab callback. Lab verifies it through `USER_SYSTEM_PROFILE_ENDPOINT` or exchanges a one-time code through `USER_SYSTEM_EXCHANGE_ENDPOINT`, then issues a ChemVault Lab JWT for private history and artifact downloads.

Each registered account receives 10 analyses per day, resetting at midnight in `Europe/London`, including seasonal clock changes. A combined submission consumes one slot. The API reserves it atomically and releases it on validation or extraction failure. Minute limits still apply. `GET /api/analysis-quota` returns `quota.limit`, `quota.remaining` and `quota.resetAt` for the signed-in account. Private results appear in `/history`.

## API Routes

- `POST /api/upload`
- `POST /api/analyse`
- `GET /api/download/:id/:format`
- `GET /api/auth/user-system/start`
- `POST /api/auth/user-system/callback`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `GET /api/history`

`/api/download/:id/:format` supports `xlsx`, `json`, `markdown`/`md`, and `latex`/`tex`.

The analysis pipeline stays staged:

1. Classify uploaded documents
2. Detect experiment title and experiment type
3. Detect reaction and scientific context
4. Extract chemicals, quantities, and conditions
5. Extract raw data
6. Identify calculations needed
7. Generate structured JSON
8. Generate Excel, Markdown, and LaTeX artifacts

Production uploads make one structured extraction request to a self-hosted worker in the UK. Lab takes its model name from `MODEL_NAME` in `src/ai/localQueue.ts`, currently Qwen3.6 35B-A3B (`qwen3.6:35b-a3b`). The worker polls `POST /api/internal/local-extract` over HTTPS using signed, timestamped requests. Only its P-256 public key is embedded in Pages. The private key stays on the worker. The API fails closed if the worker is unavailable and never falls back to a hosted model.

Cloudflare handles file upload, parsing, private storage and the short-lived queue. The worker receives document excerpts and any supported image for this request. Check quoted measurements against the original records. Long inputs may be sampled, and image transcriptions always require review.

## Excel Output

ChemVault Lab generates real `.xlsx` files with frozen header rows, styled headers, automatic column widths, numeric formatting, and separate unit columns.

Sheets:

1. Experiment Summary
2. Reaction Table
3. Procedure Timeline
4. Raw Data
5. Calculations
6. Observations
7. Issues and Missing Data

Filename format:

```text
chemvault_lab_<experiment_slug>_<date>.xlsx
```

## Cloudflare Persistence

D1 and R2 are required for analysis.

For a fresh deployment, create a D1 database and apply the migrations in filename order.

```bash
wrangler d1 create chemvault-lab
wrangler d1 migrations apply chemvault-lab --local
```

Create an R2 bucket:

```bash
wrangler r2 bucket create chemvault-lab
```

Then configure `wrangler.toml`:

```toml
[[d1_databases]]
binding = "LAB_DB"
database_name = "chemvault-lab"
database_id = "<cloudflare-d1-database-id>"

[[r2_buckets]]
binding = "LAB_BUCKET"
bucket_name = "chemvault-lab"

```

When both bindings exist, signed-in analyses are written to D1 and private artifacts/source files are stored in R2 under owner-scoped keys.
The queue can create its own table on first use. It deletes temporary payloads on pickup and retries expired object cleanup during signed polls. This does not delete owner-scoped history.

## Cloudflare Deployment

1. Create a Cloudflare Pages project.
2. Build command: `npm run build`
3. Output directory: `dist`
4. Add environment variables and secrets:
   - `AI_PROVIDER=local` and `OCR_PROVIDER=local`
   - `JWT_SECRET`
   - `LAB_ACCESS_CODE`
   - `USER_SYSTEM_URL`
   - `USER_SYSTEM_PROFILE_ENDPOINT`
   - `USER_SYSTEM_EXCHANGE_ENDPOINT`
   - `USER_SYSTEM_CLIENT_ID`
   - `USER_SYSTEM_CLIENT_SECRET`
   - `USER_SYSTEM_REQUIRED_SERVICE`
   - `APP_BASE_URL`
   - `NODE_ENV`
5. Configure the D1 and R2 bindings, and provision the worker with the matching signing key. Confirm that the model is healthy before approving the release.

## Safety Rules

- Missing source data stays `null`, blank, `Missing`, or `unknown`.
- Low-confidence OCR and unclear handwriting are marked low confidence.
- Reaction identity is not invented when evidence is weak.
- Hazard information is organized only when present; the app does not provide hazardous operation optimization.
- Uploads and artifacts are not publicly exposed.
- Secrets are read from environment variables only.

## Current Limits

- User System SSO requires the User System deployment to include the `/api/auth/handoff/start` and `/api/auth/handoff/verify` routes.
- Each submission can include one PNG, JPEG or WebP image up to 6 MiB, 4 million pixels and 4096 pixels per side. Export image-only PDF pages as images before uploading.
- JCAMP-DX and HPLC text exports are supported, but proprietary binary instrument files still need dedicated adapters.
- Chemical structure drawing and ELN-grade database workflows are not included yet.

## Roadmap

- Team workspaces and role-based Lab permissions from User System.
- Provider-specific OCR integrations.
- More vendor-native HPLC, NMR, IR, UV-Vis, and LC-MS parsers.
- Chemical structure and reaction drawing modules.
- Native app wrappers for iOS/iPadOS, macOS, and Windows.
