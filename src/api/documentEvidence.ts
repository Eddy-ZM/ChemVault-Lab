import { MODEL_NAME } from "../ai/localQueue";
import type { ChemVaultLabBindings as Env } from "../db/bindings";
import type { ParsedDocumentBlock } from "../schemas/labSchema";
import type { StoredAnalysisRecord } from "../files/types";
import { parseLabFiles } from "../parsers";
import { readAnalysisSources } from "../storage/serverStore";
import { requireLabRecord } from "./extractCompat";
import { extractBatch } from "./batch";

type Row = Record<string, unknown>;
type Origin = { documentBlocks?: Row[]; documentPages?: Row[]; documentChunks?: Row[] };

function restore(rows: Row[] | undefined, documentId: string) {
  return (rows || []).map((row) => ({
    ...Object.fromEntries(
      Object.entries(row)
        .filter(([key]) => key !== "image_key" && key !== "html")
        .map(([key, value]) => [key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), value]),
    ),
    documentId,
    text: String(row.text ?? row.content ?? ""),
  }));
}

function chunkBlocks(blocks: Row[], documentId: string) {
  let index = 0;
  return blocks.flatMap((block) => {
    const text = String(block.text || "");
    const pieces = [];
    for (let offset = 0; offset < text.length; offset += 3000) {
      pieces.push({
        id: documentId + ":chunk:" + index,
        documentId,
        chunkIndex: index++,
        section: block.section,
        pageStart: block.pageNumber,
        pageEnd: block.pageNumber,
        text: text.slice(offset, offset + 3000),
        createdAt: block.createdAt,
        tokenCount: null,
      });
    }
    return pieces;
  });
}

export async function documentEvidence(env: Env, owner: string, record: StoredAnalysisRecord) {
  const documentId = record.id;
  const origin = (record.analysis as { extract_origin?: Origin }).extract_origin;
  const stored = await env.LAB_DB?.prepare("SELECT artifact_keys_json FROM lab_analyses WHERE id=? AND owner_id=?")
    .bind(documentId, owner)
    .first<{ artifact_keys_json: string }>();
  if (!stored) return null;
  const key = JSON.parse(stored.artifact_keys_json).parsed_blocks;
  let blocks: Row[] = restore(origin?.documentBlocks, documentId);
  let pages: Row[] = restore(origin?.documentPages, documentId);
  if (!blocks.length && pages.length) {
    blocks = pages.map((page) => ({ ...page, blockType: "text" }));
  } else if (!blocks.length && !origin?.documentChunks?.length) {
    let parsed: ParsedDocumentBlock[] = [];
    if (key && key.startsWith(`analyses/${owner}/${documentId}/`)) {
      const object = await env.LAB_BUCKET?.get(key);
      if (object) parsed = JSON.parse(await object.text());
    }
    if (!parsed.length) {
      const sources = await readAnalysisSources(env, owner, documentId);
      if (!sources.length) return null;
      parsed = await parseLabFiles(sources);
    }
    blocks = parsed.map((item, i) => ({
      id: documentId + ":block:" + i,
      documentId,
      blockType: item.block_type,
      pageNumber: Number(/^page (\d+)$/i.exec(item.page_or_sheet)?.[1]) || null,
      section: item.source_file + " · " + item.page_or_sheet,
      text: item.content,
      bbox: null,
      html: null,
      createdAt: record.date,
      metadata: {
        ...item.metadata,
        source: item.source_file,
        location: item.page_or_sheet,
        confidence: item.confidence,
      },
    }));
  }
  if (!pages.length) {
    const groups = new Map<string, Row>();
    for (const block of blocks) {
      const source = (block.metadata as Row | undefined)?.sourceIndex;
      const group = JSON.stringify([source, block.section, block.pageNumber]);
      const prior = groups.get(group);
      if (prior) prior.text = String(prior.text) + "\n" + block.text;
      else
        groups.set(group, {
          id: documentId + ":page:" + groups.size,
          documentId,
          pageNumber: block.pageNumber ?? null,
          text: block.text,
          metadata: block.metadata,
          section: block.section,
          createdAt: record.date,
        });
    }
    pages = [...groups.values()];
  }
  const chunks = origin?.documentChunks?.length
    ? restore(origin.documentChunks, documentId)
    : chunkBlocks(blocks, documentId);
  const tables = blocks.filter((block) => block.blockType === "table");
  return { blocks, pages, chunks, tables };
}

export function evidenceRoute(
  kind: "blocks" | "pages" | "chunks" | "tables" | "estimate" | "source" | "extract",
): PagesFunction<Env> {
  return async (context) => {
    const { request, params, env } = context;
    const { error, record, session } = await requireLabRecord(request, env, String(params.id || ""));
    if (error) return error;
    if (kind === "source") {
      const index = String(params.index);
      if (!/^\d+$/.test(index)) return Response.json({ error: "Invalid file." }, { status: 400 });
      const files = await readAnalysisSources(env, session.sub, record.id);
      const file = files[Number(index)];
      if (!file) return Response.json({ error: "Source unavailable." }, { status: 404 });
      return new Response(file, {
        headers: {
          "Cache-Control": "private, no-store",
          "Content-Type": "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/'/g, "%27"),
        },
      });
    }
    if (kind === "extract") {
      const response = await extractBatch({
        ...context,
        request: new Request(request.url, {
          method: "POST",
          headers: { Authorization: request.headers.get("Authorization") || "", "Content-Type": "application/json" },
          body: JSON.stringify({ documentIds: [record.id], projectId: record.projectId }),
        }),
      });
      if (!response.ok) return response;
      const result = await response.json<{ jobs: unknown[] }>();
      return Response.json({ ...result, job: result.jobs[0] }, { status: 202 });
    }
    const evidence = await documentEvidence(env, session.sub, record);
    if (!evidence) return Response.json({ error: "Source evidence unavailable." }, { status: 409 });
    if (kind === "estimate") {
      const chunks: Row[] = evidence.chunks;
      const chars = chunks.reduce((count, row) => count + String(row.text || "").length, 0);
      return Response.json({
        documentId: record.id,
        selectedChunks: chunks.length,
        selectedChunkIds: chunks.map((item) => item.id),
        estimatedInputTokens: Math.ceil(chars / 4),
        estimatedOutputTokens: null,
        estimatedCostUsd: null,
        model: MODEL_NAME,
        warning: "Rough text estimate. Model prompts, output and cost are excluded.",
      });
    }
    return Response.json(evidence[kind]);
  };
}
