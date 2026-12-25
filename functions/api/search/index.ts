import { requireLabRecords, toSearchResponse } from "../../../src/api/extractCompat";
import { documentEvidence } from "../../../src/api/documentEvidence";
import type { ChemVaultLabBindings } from "../../../src/db/bindings";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = async ({ request, env }) => {
  const { error, records, session } = await requireLabRecords(request, env);
  if (error) return error;
  const params = new URL(request.url).searchParams;
  const query = (params.get("q") || "").trim().toLowerCase();
  const offset = Number(params.get("offset") || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || query.length > 512) {
    return Response.json({ error: "Invalid search parameters." }, { status: 400 });
  }
  // Bound R2 reads per request. A cursor is also returned for pages with no hits.
  const page = query ? records.slice(offset, offset + 8) : records;
  const matches = new Set<string>();
  const chunks: Record<string, unknown>[] = [];
  const unavailable: string[] = [];
  if (query)
    for (const row of page) {
      const data = await documentEvidence(env, session.sub, row).catch(() => null);
      if (!data) {
        unavailable.push(row.id);
        continue;
      }
      for (const chunk of data.chunks) {
        const position = chunk.text.toLowerCase().indexOf(query);
        if (position < 0) continue;
        matches.add(row.id);
        chunks.push({ ...chunk, text: chunk.text.slice(Math.max(0, position - 90), position + query.length + 160) });
      }
    }
  const result = toSearchResponse(page, query, matches);
  const type = params.get("recordType");
  const status = params.get("reviewStatus");
  const validation = params.get("validationStatus");
  const items = result.records.filter(
    (row) =>
      (!type || row.recordType === type) &&
      (!status || row.reviewStatus === status) &&
      (!validation || row.validationStatus === validation),
  );
  return Response.json({
    ...result,
    records: items,
    chunks: query ? chunks : [],
    unavailable,
    nextOffset: query && offset + page.length < records.length ? offset + page.length : null,
  });
};
