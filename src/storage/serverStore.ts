import {
  canUseProject,
  deleteProjects,
  personalProject,
  projectForAnalysis,
  projectInventory,
  projectStatement,
} from "./projects";
import { deleteBatchData, exportBatchData } from "./batchJobs";
import type { ChemVaultLabBindings } from "../db/bindings";
import type { AnalysisPipelineResult, LabFileLike, StoredAnalysisRecord } from "../files/types";
import { generateLatexSummary } from "../export/latex";
import { getServerAnalysis, putServerAnalysis } from "./memoryStore";

export interface ServerStoredAnalysis {
  id: string;
  analysis: AnalysisPipelineResult["analysis"];
  markdown: string;
  latex: string;
  excelBuffer?: ArrayBuffer;
  excelFilename: string;
  createdAt: string;
  ownerId: string;
  fileCount: number;
  artifactKeys: Record<string, string>;
}

export async function persistAnalysis(
  env: ChemVaultLabBindings,
  result: AnalysisPipelineResult,
  files: LabFileLike[],
  ownerId: string | null,
  projectId?: string,
) {
  const db = env.LAB_DB;
  const bucket = env.LAB_BUCKET;
  if (ownerId && (!db || !bucket)) {
    throw new Error("Authenticated analysis persistence requires both the Lab database and storage bucket.");
  }
  if (!ownerId || !db || !bucket) {
    putServerAnalysis(result);
    return {};
  }
  if (projectId && !(await canUseProject(env, ownerId, projectId))) throw new Error("Project not found.");
  // A unique write prefix prevents a concurrent retry or id collision from replacing stored bytes.
  const base = `analyses/${ownerId}/${result.id}/${crypto.randomUUID()}`;
  const artifactKeys: Record<string, string> = {
    json: base + "/analysis.json",
    markdown: base + "/summary.md",
    latex: base + "/summary.tex",
    parsed_blocks: base + "/parsed-blocks.json",
    source_files: base + "/source-files/",
  };
  const written: string[] = [];
  async function put(key: string, data: string | ArrayBuffer, contentType: string) {
    await bucket!.put(key, data, { httpMetadata: { contentType } });
    written.push(key);
  }
  try {
    await put(artifactKeys.json, JSON.stringify(result.analysis), "application/json");
    await put(artifactKeys.markdown, result.markdown, "text/markdown;charset=utf-8");
    await put(artifactKeys.latex, result.latex, "application/x-tex;charset=utf-8");
    await put(artifactKeys.parsed_blocks, JSON.stringify(result.parsedBlocks || []), "application/json");
    if (result.excelBuffer) {
      artifactKeys.xlsx = base + "/summary.xlsx";
      await put(
        artifactKeys.xlsx,
        result.excelBuffer,
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
    }

    const statements = [
      db
        .prepare(
          `INSERT INTO lab_analyses
        (id, owner_id, created_at, experiment_title, experiment_type, file_count, status, excel_filename, analysis_json, markdown, artifact_keys_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          result.id,
          ownerId,
          result.createdAt,
          result.analysis.experiment_summary.experiment_title || "Untitled experiment",
          result.analysis.experiment_summary.experiment_type,
          files.length,
          "complete",
          result.excelFilename,
          JSON.stringify(result.analysis),
          result.markdown,
          JSON.stringify(artifactKeys),
        ),
    ];
    for (const [index, file] of files.entries()) {
      const position = String(index).padStart(4, "0");
      const key = artifactKeys.source_files + position + "-" + safeFileName(file.name);
      const type = file.type || "application/octet-stream";
      await put(key, await file.arrayBuffer(), type);
      statements.push(
        db
          .prepare(
            `INSERT INTO lab_files (id, analysis_id, owner_id, file_name, file_type, file_size, storage_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(result.id + ":" + position, result.id, ownerId, file.name, type, file.size, key, result.createdAt),
      );
    }
    if (projectId && projectId !== personalProject(ownerId)) {
      statements.push(projectStatement(db, ownerId, result.id, projectId));
    }
    await db.batch(statements);
    return artifactKeys;
  } catch (error) {
    // Never remove objects if the database may already have committed this attempt.
    const row = await db
      .prepare("SELECT artifact_keys_json FROM lab_analyses WHERE id=? AND owner_id=?")
      .bind(result.id, ownerId)
      .first<{ artifact_keys_json: string }>();
    if (written.length && (!row || parseArtifactKeys(row.artifact_keys_json).json !== artifactKeys.json)) {
      await bucket.delete(written);
    }
    throw error;
  }
}

export async function readAnalysisSources(env: ChemVaultLabBindings, ownerId: string, id: string): Promise<File[]> {
  if (!env.LAB_DB || !env.LAB_BUCKET || !ownerId) return [];
  const rows = await env.LAB_DB.prepare(
    `SELECT f.*, a.artifact_keys_json, a.file_count FROM lab_files f JOIN lab_analyses a
     ON a.id=f.analysis_id AND a.owner_id=f.owner_id WHERE f.owner_id=? AND f.analysis_id=? ORDER BY f.id`,
  )
    .bind(ownerId, id)
    .all<LabFileRow & { artifact_keys_json: string; file_count: number }>();
  if (!rows.results.length || rows.results.length !== rows.results[0].file_count) return [];
  const prefix = parseArtifactKeys(rows.results[0].artifact_keys_json).source_files;
  if (!prefix?.startsWith(`analyses/${ownerId}/${id}/`) || !prefix.endsWith("/source-files/")) return [];
  const seen = new Set<string>();
  const files: File[] = [];
  for (const row of rows.results) {
    const key = row.storage_key || prefix + safeFileName(row.file_name);
    if (!key.startsWith(prefix) || seen.has(key)) return [];
    seen.add(key);
    const object = await env.LAB_BUCKET.get(key);
    if (
      !object ||
      object.size !== row.file_size ||
      (object.customMetadata?.originalName && object.customMetadata.originalName !== row.file_name)
    )
      return [];
    files.push(new File([await object.arrayBuffer()], row.file_name, { type: row.file_type }));
  }
  return files;
}

export async function analysisMetadata(env: ChemVaultLabBindings, owner: string, id: string) {
  const sources = await env.LAB_DB?.prepare(
    "SELECT file_name AS name, file_size AS size, file_type AS type FROM lab_files WHERE analysis_id=? AND owner_id=? ORDER BY id",
  )
    .bind(id, owner)
    .all<{ name: string; size: number; type: string }>();
  return { sources: sources?.results ?? [], projectId: await projectForAnalysis(env, owner, id) };
}

function safeFileName(fileName: string) {
  return fileName.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 160) || "source-file";
}

export async function getPersistedAnalysis(env: ChemVaultLabBindings, id: string, ownerId: string | null) {
  if (env.LAB_DB && ownerId) {
    const row = await env.LAB_DB.prepare("SELECT * FROM lab_analyses WHERE id = ? AND owner_id = ?")
      .bind(id, ownerId)
      .first<LabAnalysisRow>();
    if (!row) return null;
    return rowToStored(row, env);
  }

  if (ownerId) return null;
  const memory = getServerAnalysis(id);
  if (!memory) return null;
  return {
    id: memory.id,
    analysis: memory.analysis,
    markdown: memory.markdown,
    latex: memory.latex,
    excelBuffer: memory.excelBuffer,
    excelFilename: memory.excelFilename,
    createdAt: memory.createdAt,
    ownerId: "anonymous",
    fileCount: memory.analysis.experiment_summary.source_files.length,
    artifactKeys: {},
  } satisfies ServerStoredAnalysis;
}

export async function listPersistedHistory(
  env: ChemVaultLabBindings,
  ownerId: string,
): Promise<StoredAnalysisRecord[]> {
  if (!env.LAB_DB) return [];

  const result = await env.LAB_DB.prepare(
    `SELECT a.id, a.created_at, a.experiment_title, a.file_count, a.status, a.excel_filename, a.analysis_json, a.markdown,
            p.project_id, (SELECT json_group_array(json_object('name',file_name,'type',file_type,'size',file_size))
              FROM (SELECT file_name,file_type,file_size FROM lab_files WHERE analysis_id=a.id AND owner_id=a.owner_id ORDER BY id)) AS sources_json
     FROM lab_analyses a LEFT JOIN lab_project_analyses p ON p.analysis_id=a.id AND p.owner_id=a.owner_id
     WHERE a.owner_id=? ORDER BY a.created_at DESC, a.id`,
  )
    .bind(ownerId)
    .all<LabAnalysisRow & { project_id: string | null; sources_json: string }>();

  return result.results.map((row) => {
    const analysis = JSON.parse(row.analysis_json);
    return {
      id: row.id,
      date: row.created_at,
      projectId: row.project_id ?? personalProject(ownerId),
      sources: JSON.parse(row.sources_json),
      experimentTitle: row.experiment_title,
      fileCount: row.file_count,
      status: row.status,
      analysis,
      markdown: row.markdown,
      latex: generateLatexSummary(analysis),
      excelFilename: row.excel_filename,
      remoteDownloads: {
        xlsx: `/api/download/${row.id}/xlsx`,
        json: `/api/download/${row.id}/json`,
        markdown: `/api/download/${row.id}/markdown`,
        latex: `/api/download/${row.id}/latex`,
      },
    };
  });
}

export async function deletePersistedAnalysis(env: ChemVaultLabBindings, id: string, ownerId: string) {
  if (!env.LAB_DB) return false;

  const row = await env.LAB_DB.prepare("SELECT id, artifact_keys_json FROM lab_analyses WHERE id = ? AND owner_id = ?")
    .bind(id, ownerId)
    .first<Pick<LabAnalysisRow, "id" | "artifact_keys_json">>();
  if (!row) return false;

  const artifactKeys = parseArtifactKeys(row.artifact_keys_json);
  await Promise.all([
    env.LAB_DB.prepare("DELETE FROM lab_files WHERE analysis_id = ? AND owner_id = ?").bind(id, ownerId).run(),
    env.LAB_DB.prepare("DELETE FROM lab_analyses WHERE id = ? AND owner_id = ?").bind(id, ownerId).run(),
  ]);

  if (env.LAB_BUCKET) {
    const keys = await collectArtifactKeys(env.LAB_BUCKET, artifactKeys);
    if (keys.length > 0) {
      await env.LAB_BUCKET.delete(keys);
    }
  }

  return true;
}

export async function exportPersistedUserData(env: ChemVaultLabBindings, ownerId: string) {
  if (!env.LAB_DB) {
    return { analyses: [], files: [], artifactInventory: [], contentIncluded: false };
  }

  const [analyses, files] = await Promise.all([
    env.LAB_DB.prepare(
      `SELECT id, created_at, experiment_title, experiment_type, file_count, status, excel_filename,
              analysis_json, markdown, artifact_keys_json
       FROM lab_analyses WHERE owner_id = ? ORDER BY created_at DESC`,
    )
      .bind(ownerId)
      .all<LabAnalysisRow>(),
    env.LAB_DB.prepare(
      `SELECT id, analysis_id, file_name, file_type, file_size, storage_key, created_at
       FROM lab_files WHERE owner_id = ? ORDER BY created_at DESC`,
    )
      .bind(ownerId)
      .all<LabFileRow>(),
  ]);

  const artifactInventory = analyses.results.flatMap((row) =>
    Object.entries(parseArtifactKeys(row.artifact_keys_json)).map(([format, key]) => ({
      analysisId: row.id,
      format,
      key,
    })),
  );

  return {
    memberships: (
      await env.LAB_DB.prepare(
        "SELECT workspace_id,role,status,joined_at,updated_at FROM lab_workspace_members WHERE user_id=?",
      )
        .bind(ownerId)
        .all()
    ).results,
    ...(await projectInventory(env.LAB_DB, ownerId)),
    ...(await exportBatchData(env, ownerId)),
    analyses: analyses.results.map((row) => ({
      id: row.id,
      createdAt: row.created_at,
      experimentTitle: row.experiment_title,
      experimentType: row.experiment_type,
      fileCount: row.file_count,
      status: row.status,
      excelFilename: row.excel_filename,
      analysis: JSON.parse(row.analysis_json),
      markdown: row.markdown,
    })),
    files: files.results.map((row) => ({
      id: row.id,
      analysisId: row.analysis_id,
      fileName: row.file_name,
      fileType: row.file_type,
      fileSize: row.file_size,
      storageKey: row.storage_key || null,
      createdAt: row.created_at,
    })),
    artifactInventory,
    contentIncluded: false,
  };
}

export async function deleteAllPersistedUserData(env: ChemVaultLabBindings, ownerId: string) {
  if (!env.LAB_DB) throw new Error("Lab database is not configured.");

  const analyses = await env.LAB_DB.prepare("SELECT id, artifact_keys_json FROM lab_analyses WHERE owner_id = ?")
    .bind(ownerId)
    .all<Pick<LabAnalysisRow, "id" | "artifact_keys_json">>();
  const keys = new Set<string>();
  if (env.LAB_BUCKET) {
    for (const row of analyses.results) {
      for (const key of await collectArtifactKeys(env.LAB_BUCKET, parseArtifactKeys(row.artifact_keys_json))) {
        keys.add(key);
      }
    }
  }

  await deleteBatchData(env, ownerId);
  await deleteProjects(env.LAB_DB, ownerId);
  const files = await env.LAB_DB.prepare("DELETE FROM lab_files WHERE owner_id = ?").bind(ownerId).run();
  const records = await env.LAB_DB.prepare("DELETE FROM lab_analyses WHERE owner_id = ?").bind(ownerId).run();
  if (env.LAB_BUCKET && keys.size > 0) {
    const keyList = [...keys];
    for (let offset = 0; offset < keyList.length; offset += 1000) {
      await env.LAB_BUCKET.delete(keyList.slice(offset, offset + 1000));
    }
  }

  return {
    analysesDeleted: Number(records.meta.changes || 0),
    fileRecordsDeleted: Number(files.meta.changes || 0),
    artifactsDeleted: keys.size,
  };
}

async function rowToStored(row: LabAnalysisRow, env: ChemVaultLabBindings): Promise<ServerStoredAnalysis> {
  const artifactKeys = JSON.parse(row.artifact_keys_json || "{}") as Record<string, string>;
  const analysis = JSON.parse(row.analysis_json);
  const stored: ServerStoredAnalysis = {
    id: row.id,
    analysis,
    markdown: row.markdown,
    latex: generateLatexSummary(analysis),
    excelFilename: row.excel_filename,
    createdAt: row.created_at,
    ownerId: row.owner_id,
    fileCount: row.file_count,
    artifactKeys,
  };

  // Reviewed reports are regenerated from D1. R2 retains the original extraction.
  if (analysis.review_version) return stored;

  if (env.LAB_BUCKET && artifactKeys.markdown) {
    const markdownObject = await env.LAB_BUCKET.get(artifactKeys.markdown);
    if (markdownObject) stored.markdown = await markdownObject.text();
  }

  if (env.LAB_BUCKET && artifactKeys.latex) {
    const latexObject = await env.LAB_BUCKET.get(artifactKeys.latex);
    if (latexObject) stored.latex = await latexObject.text();
  }

  if (env.LAB_BUCKET && artifactKeys.xlsx) {
    const excelObject = await env.LAB_BUCKET.get(artifactKeys.xlsx);
    if (excelObject) stored.excelBuffer = await excelObject.arrayBuffer();
  }

  return stored;
}

function parseArtifactKeys(value: string) {
  try {
    return JSON.parse(value || "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

async function collectArtifactKeys(bucket: R2Bucket, artifactKeys: Record<string, string>) {
  const keys = Object.values(artifactKeys).filter((key) => key && !key.endsWith("/"));
  const sourcePrefix = artifactKeys.source_files;
  if (!sourcePrefix) return keys;

  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: sourcePrefix, cursor });
    keys.push(...listed.objects.map((object) => object.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  return Array.from(new Set(keys));
}

interface LabAnalysisRow {
  id: string;
  owner_id: string;
  created_at: string;
  experiment_title: string;
  experiment_type: string;
  file_count: number;
  status: string;
  excel_filename: string;
  analysis_json: string;
  markdown: string;
  artifact_keys_json: string;
}

interface LabFileRow {
  id: string;
  analysis_id: string;
  owner_id: string;
  file_name: string;
  file_type: string;
  file_size: number;
  storage_key: string | null;
  created_at: string;
}
