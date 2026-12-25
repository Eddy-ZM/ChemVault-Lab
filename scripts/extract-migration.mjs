// Local-only recovery of one verified, private Extract lifecycle export.
// No account creation, service credentials, network access or remote writes.
import { createHash } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { generateLatexSummary } from "../src/export/latex.ts";
import { generateMarkdownSummary } from "../src/export/markdown.ts";
import { labAnalysisSchema, reactionRowSchema } from "../src/schemas/labSchema.ts";
import { personalProject, personalWorkspace } from "../src/storage/projects.ts";

const collections = [
  "documentPages", "documentBlocks", "documentChunks", "chemicalEntities",
  "reactions", "measurements", "reviewItems",
];
const excluded = [
  "workspaces", "workspaceMemberships", "userAiSettings", "apiKeys", "apiRequestLogs",
  "usage", "batchJobs", "subscriptions", "billingEvents", "auditLogs", "contactMessages", "webhookEndpoints",
];
const knownFields = new Set([
  ...collections, ...excluded, "user", "contentIncluded", "projects", "documents", "objectInventory",
  "extractionJobs", "extractionRuns",
]);
const sensitive = new Set([
  "password_hash", "encrypted_openai_api_key", "key_hash", "encrypted_secret", "invite_token", "secret_hash",
]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const nonempty = (s) => typeof s === "string" && s.trim().length > 0;
const date = (s) => nonempty(s) && Number.isFinite(Date.parse(s));
const safeName = (s) => nonempty(s) && /^[\w.-]+$/.test(s) && !s.endsWith(".")
  && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s);
// User System subjects are identifiers, not filenames. Preserve the signed
// subject in D1 and every R2 key, including its required "user-system:" prefix.
const validOwner = (s) => typeof s === "string" && /^user-system:[^\s/\\\p{Cc}]+$/u.test(s);

class Blocked extends Error {}
function check(ok, reason) {
  if (!ok) throw new Blocked(reason);
}

function index(rows) {
  check(Array.isArray(rows), "missing_collection");
  const ids = new Set();
  const byId = new Map();
  for (const row of rows) {
    check(safeName(row?.id) && !ids.has(row.id.toLowerCase()), "invalid_or_duplicate_id");
    ids.add(row.id.toLowerCase());
    byId.set(row.id, row);
  }
  return byId;
}

// Both directories must be dedicated, offline snapshots. Reject junctions and unlisted files.
function files(root, prefix = "", entries = new Set()) {
  check(lstatSync(join(root, prefix)).isDirectory(), "invalid_directory");
  for (const child of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const key = prefix + child.name;
    check(safeName(child.name) && !child.isSymbolicLink(), "unsafe_entry");
    if (child.isDirectory()) files(root, key + "/", entries);
    else {
      check(child.isFile() && lstatSync(join(root, key)).nlink === 1, "invalid_file");
      entries.add(key);
    }
  }
  return entries;
}

function validateScope(envelope, mapping, digest) {
  const data = envelope?.data;
  check(envelope?.ok === true && envelope.service === "extract" && data?.contentIncluded === false,
    "invalid_lifecycle_export");
  check(mapping?.verified === true && validOwner(mapping.labOwnerId)
    && nonempty(envelope.requestId) && mapping.requestId === envelope.requestId
    && safeName(data.user?.id) && mapping.extractUserId === data.user.id
    && nonempty(data.user.email) && data.user.email.includes("@") && mapping.email === data.user.email
    && mapping.exportSha256 === digest, "unverified_owner_or_export");

  check(Object.keys(data).every((key) => knownFields.has(key)), "unknown_collection");
  const omitted = {};
  for (const key of excluded) {
    check(Array.isArray(data[key]), "missing_collection");
    if (data[key].length) omitted[key] = data[key].length;
  }
  check(!data.subscriptions.some((s) => s.plan !== "free" && ["active", "trialing"].includes(s.status)),
    "paid_subscription");
  check(!data.batchJobs.some((job) => ["queued", "running", "retrying"].includes(job.status)), "open_batch");
  const projects = index(data.projects);
  for (const project of projects.values()) {
    check(project.workspace_id === null && project.user_id === data.user.id, "shared_or_unknown_owner");
    check(nonempty(project.name) && date(project.created_at) && date(project.updated_at), "invalid_project");
  }

  const documents = index(data.documents);
  const inventory = index(data.objectInventory);
  check(inventory.size === documents.size && mapping.objectSha256 && typeof mapping.objectSha256 === "object"
    && !Array.isArray(mapping.objectSha256)
    && Object.keys(mapping.objectSha256).length === inventory.size, "inventory_mismatch");
  const origins = new Map();
  for (const doc of documents.values()) {
    const project = projects.get(doc.project_id);
    check(project && date(doc.created_at) && nonempty(doc.original_filename) && nonempty(doc.mime_type)
      && nonempty(doc.status) && !/[\r\n]/.test(doc.original_filename + doc.mime_type)
      && !(doc.original_filename + doc.mime_type).includes("\0"), "invalid_document");
    const entry = inventory.get(doc.id);
    check(safeName(doc.filename) && doc.storage_key === ["documents", project.id, doc.id, doc.filename].join("/")
      && entry?.type === "document" && entry.storageKey === doc.storage_key
      && Number.isSafeInteger(doc.file_size_bytes) && doc.file_size_bytes > 0
      && entry.sizeBytes === doc.file_size_bytes && /^[a-f0-9]{64}$/.test(mapping.objectSha256[doc.storage_key]),
      "inventory_mismatch");
    origins.set(doc.id, {
      requestId: envelope.requestId, exportSha256: digest, sourceSha256: mapping.objectSha256[doc.storage_key],
      project, document: doc, extractionRuns: [],
      ...Object.fromEntries([...collections, "extractionJobs"].map((key) => [key, []])),
    });
  }

  const jobs = index(data.extractionJobs);
  const records = {};
  for (const key of [...collections, "extractionJobs"]) {
    records[key] = key === "extractionJobs" ? jobs : index(documents.size ? data[key] : data[key] ?? []);
    for (const row of records[key].values()) {
      check(origins.has(row.document_id), "orphan_record");
      if (key === "documentPages") check(!row.image_key, "unlisted_page_image");
      if (key === "extractionJobs") {
        check(["review_ready", "failed", "completed"].includes(row.status), "open_extraction");
      }
      origins.get(row.document_id)[key].push(row);
    }
  }
  const runs = index(jobs.size ? data.extractionRuns : data.extractionRuns ?? []);
  for (const run of runs.values()) {
    const job = jobs.get(run.job_id);
    check(job, "orphan_run");
    for (const ids of [run.input_chunk_ids, run.selected_chunk_ids]) {
      if (ids == null) continue;
      check(Array.isArray(ids) && ids.every((id) => records.documentChunks.get(id)?.document_id === job.document_id),
        "unresolved_chunk");
    }
    origins.get(job.document_id).extractionRuns.push(run);
  }
  for (const review of records.reviewItems.values()) {
    if (review.record_id == null) continue;
    const key = { chemical_entity: "chemicalEntities", measurement: "measurements", reaction: "reactions" }[review.record_type];
    check(records[key]?.get(review.record_id)?.document_id === review.document_id, "unresolved_review");
  }
  const evidence = Object.fromEntries(Object.entries(records).map(([key, entries]) => [key, entries.size]));
  return { projects, origins, omitted, evidence: { ...evidence, extractionRuns: runs.size } };
}

function toLab(origin) {
  const { document: doc, project, chemicalEntities, reactions, measurements } = origin;
  const rows = measurements.map((m) => ({
    Sample: m.subject ?? "", Measurement: m.measurement_type ?? "",
    Value: m.raw_value ?? m.value_text ?? m.value_numeric ?? "", Unit: m.raw_unit ?? m.unit ?? "",
    Source: m.evidence?.quote ?? m.id,
  }));
  const analysis = labAnalysisSchema.parse({
    experiment_summary: {
      experiment_title: doc.original_filename, experiment_type: "Unknown / uncertain",
      detected_reaction: reactions.map((r) => r.reaction_name).filter(Boolean).join(", "),
      reaction_confidence: "unknown", aim: "", date: "", course: "", operator: "",
      source_files: [doc.original_filename], overall_confidence: "unknown",
      notes: ["ChemVault Extract / " + project.name, "Original document status " + doc.status],
    },
    reaction_table: chemicalEntities.map((item) => ({
      role: reactionRowSchema.shape.role.catch("unknown").parse(item.normalized_role || item.role),
      chemical_name: item.normalized_name || item.name || item.raw_name || "",
      formula: item.normalized_formula || item.formula || "", cas_number: item.cas || "",
      molecular_weight: item.molecular_weight ?? null, mass: null, mass_unit: "", volume: null, volume_unit: "",
      density: null, density_unit: "", concentration: null, concentration_unit: "",
      moles: null, equivalents: null, hazards: [], notes: [item.amount, item.unit].filter((x) => x != null).join(" "),
      source_reference: item.evidence?.quote || item.id,
    })),
    raw_data: {
      data_type: "Extract measurements",
      tables: rows.length ? [{
        table_name: "Measurements", columns: Object.keys(rows[0]), rows, source_reference: doc.original_filename,
      }] : [],
    },
    procedure_timeline: [], calculations: [], observations: [], missing_data: [], warnings: [],
  });
  // Provenance is outside Zod's projection. Retain raw rows, including rejected reviews.
  return { ...analysis, extract_origin: origin };
}

function plan(options) {
  const bytes = readFileSync(options.export);
  const mappingBytes = readFileSync(options.mapping);
  const mapping = JSON.parse(mappingBytes);
  const digest = sha256(bytes);
  const { projects, origins, omitted, evidence } = validateScope(JSON.parse(bytes), mapping, digest);
  const owner_id = mapping.labOwnerId;
  const workspace_id = personalWorkspace(owner_id);
  check(!projects.has(personalProject(owner_id)), "project_id_conflict");
  const rows = {
    lab_projects: [...projects.values()].map(({ id, name, created_at, updated_at }) =>
      ({ id, owner_id, workspace_id, name, created_at, updated_at })),
    lab_analyses: [], lab_files: [], lab_project_analyses: [],
  };
  const inputs = files(options.objects);
  const objects = new Map();
  // Only the offline directory segment is hashed. Windows reserves ':' and
  // some filesystems cannot distinguish owners whose IDs differ only in case.
  const localOwner = "owner-" + sha256(owner_id);
  const offlineKey = (key) => "analyses/" + localOwner + "/" + key.slice(("analyses/" + owner_id + "/").length);
  for (const origin of origins.values()) {
    const { document: doc } = origin;
    const source = join(options.objects, doc.storage_key);
    check(inputs.delete(doc.storage_key), "missing_source");
    check(lstatSync(source).size === doc.file_size_bytes && sha256(readFileSync(source)) === origin.sourceSha256,
      "source_digest_mismatch");
    const analysis = toLab(origin);
    const id = "extract-" + doc.id;
    const base = ["analyses", owner_id, id].join("/") + "/";
    const keys = { json: base + "analysis.json", markdown: base + "summary.md",
      latex: base + "summary.tex", source_files: base + "source-files/" };
    const storage_key = keys.source_files + doc.id;
    const markdown = generateMarkdownSummary(analysis);
    const analysis_json = JSON.stringify(analysis, (key, value) => {
      check(!sensitive.has(key), "sensitive_evidence");
      return value;
    });
    const { experiment_title, experiment_type } = analysis.experiment_summary;
    const row = {
      id, owner_id, created_at: doc.created_at, experiment_title, experiment_type, file_count: 1,
      status: doc.status, excel_filename: id + ".xlsx", analysis_json, markdown, artifact_keys_json: JSON.stringify(keys),
    };
    check(Buffer.byteLength(JSON.stringify(row)) < 1_950_000, "oversize_analysis");
    rows.lab_analyses.push(row);
    rows.lab_project_analyses.push({ analysis_id: id, owner_id, project_id: doc.project_id });
    rows.lab_files.push({
      id: "extract-file-" + doc.id, analysis_id: id, owner_id, file_name: doc.original_filename,
      file_type: doc.mime_type, file_size: doc.file_size_bytes, storage_key, created_at: doc.created_at,
    });
    objects.set(offlineKey(storage_key), { source, digest: origin.sourceSha256 });
    objects.set(offlineKey(keys.json), { text: analysis_json });
    objects.set(offlineKey(keys.markdown), { text: markdown });
    objects.set(offlineKey(keys.latex), { text: generateLatexSummary(analysis) });
  }
  check(!inputs.size, "unlisted_source");
  const counts = { projects: projects.size, documents: origins.size, objects: objects.size };
  const marker = JSON.stringify({ version: 1, exportSha256: digest, mappingSha256: sha256(mappingBytes), counts });
  return { rows, objects, marker, counts, omitted, evidence };
}

function writeSnapshot(root, { rows, objects, marker }) {
  const db = new DatabaseSync(join(root, "lab.sqlite"));
  try {
    const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
    for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
      db.exec(readFileSync(join(migrations, file), "utf8"));
    }
    db.exec("BEGIN IMMEDIATE");
    for (const [table, records] of Object.entries(rows)) {
      if (!records.length) continue;
      // Identifiers come only from the fixed Lab projections above. Values are always bound.
      const keys = Object.keys(records[0]);
      const insert = db.prepare("INSERT INTO " + table + "(" + keys.join(",") + ") VALUES (" + keys.map(() => "?").join(",") + ")");
      for (const row of records) insert.run(...keys.map((key) => row[key]));
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  mkdirSync(join(root, "objects"));
  for (const [key, entry] of objects) {
    const file = join(root, "objects", key);
    mkdirSync(dirname(file), { recursive: true });
    if (entry.source) copyFileSync(entry.source, file, constants.COPYFILE_EXCL);
    else writeFileSync(file, entry.text, { flag: "wx" });
  }
  writeFileSync(join(root, "extract-snapshot.json"), marker, { flag: "wx" });
}

function verifySnapshot(root, { rows, objects, marker }) {
  check(lstatSync(root).isDirectory() && lstatSync(join(root, "extract-snapshot.json"), { throwIfNoEntry: false })?.isFile(),
    "target_conflict");
  const inventory = files(root);
  check(inventory.delete("extract-snapshot.json") && inventory.delete("lab.sqlite")
    && readFileSync(join(root, "extract-snapshot.json"), "utf8") === marker, "target_conflict");
  for (const [key, entry] of objects) {
    check(inventory.delete("objects/" + key)
      && sha256(readFileSync(join(root, "objects", key))) === (entry.digest ?? sha256(entry.text)), "object_verification_failed");
  }
  check(!inventory.size, "target_conflict");
  const db = new DatabaseSync(join(root, "lab.sqlite"), { readOnly: true });
  try {
    check(!db.prepare("PRAGMA foreign_key_check").all().length, "broken_foreign_key");
    for (const [table, records] of Object.entries(rows)) {
      check(db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n === records.length, "count_mismatch");
      if (!records.length) continue;
      const keys = Object.keys(records[0]);
      const read = db.prepare("SELECT * FROM " + table + " WHERE " + keys[0] + " = ? AND owner_id = ?");
      for (const expected of records) {
        const actual = read.get(expected[keys[0]], expected.owner_id);
        check(actual && keys.every((key) => actual[key] === expected[key]), "row_verification_failed");
      }
    }
  } finally {
    db.close();
  }
}

function run() {
  const { values } = parseArgs({ options: {
    export: { type: "string" }, mapping: { type: "string" }, objects: { type: "string" },
    target: { type: "string" }, "apply-local": { type: "boolean", default: false },
  } });
  check(values.export && values.mapping && values.objects && (!values["apply-local"] || values.target),
    "usage_--export_--mapping_--objects_[--target_--apply-local]");
  const target = values.target && resolve(values.target);
  if (target) {
    const path = relative(resolve(values.objects), target);
    check(isAbsolute(path) || path === ".." || path.startsWith(".." + sep), "target_inside_source");
  }
  const snapshot = plan(values);
  let status = "preflight";
  if (target && lstatSync(target, { throwIfNoEntry: false })) {
    verifySnapshot(target, snapshot);
    status = "verified";
  } else if (values["apply-local"]) {
    const parent = dirname(target);
    const stage = mkdtempSync(join(parent, ".extract-"));
    try {
      writeSnapshot(stage, snapshot);
      verifySnapshot(stage, snapshot);
      check(!lstatSync(target, { throwIfNoEntry: false }), "target_conflict");
      renameSync(stage, target);
      status = "created_and_verified";
    } finally {
      if (dirname(stage) === parent && lstatSync(stage, { throwIfNoEntry: false })?.isDirectory()) {
        rmSync(stage, { recursive: true });
      }
    }
  }
  return { status, counts: snapshot.counts, evidence: snapshot.evidence, excluded: snapshot.omitted };
}

try {
  console.log(JSON.stringify(run()));
} catch (error) {
  // Never print raw paths, user data or CLI input.
  console.log(JSON.stringify({ status: "blocked", reason: error instanceof Blocked ? error.message : error.code || error.name }));
  process.exitCode = 1;
}
