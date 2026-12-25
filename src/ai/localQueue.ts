import type { ChemVaultLabBindings } from "../db/bindings";

// Only the UK service has the corresponding private key. Never sign in a browser.
const workerVerifier: JsonWebKey = {
  kty: "EC", crv: "P-256", key_ops: ["verify"],
  x: "AEGpWO2Na9moLe5Q6sWqJ_svAVwJ-HBMVKQnz-wIpFI",
  y: "-sz9Pbfs3VyzMuHKzvY5FehPVrGflYgh4u33m7rzrAg",
};
export const MODEL_NAME = "qwen3.6:35b-a3b";
const DDL = `CREATE TABLE IF NOT EXISTS lab_local_extraction (
  id TEXT PRIMARY KEY,
  owner TEXT UNIQUE NOT NULL,
  stamp INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  state TEXT NOT NULL,
  answer TEXT
)`;
const WAIT_MS = 200_000;
const prefix = "lab-inference/v1/";
type QueueStorage = Required<Pick<ChemVaultLabBindings, "LAB_DB" | "LAB_BUCKET">>;
const encoder = new TextEncoder();
const codes = {
  LOCAL_AI_INPUT: [422, "No readable input. Use text-readable documents or one PNG, JPEG or WebP image up to 6 MiB."],
  LOCAL_AI_BUSY: [503, "Lab is busy or another analysis is running. Please try again shortly."],
  LOCAL_AI_UNAVAILABLE: [503, "The self-hosted extraction service is unavailable. Please try again."],
  LOCAL_AI_TIMEOUT: [504, "Local analysis timed out. Please try a shorter document."],
} as const;

export class LocalFailure extends Error {
  code: keyof typeof codes;
  constructor(code: keyof typeof codes) {
    super(codes[code][1]);
    this.code = code;
  }
  response() {
    return reply({ error: this.message, code: this.code }, codes[this.code][0]);
  }
}

function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function decode64(value: string) {
  return Uint8Array.from(atob(value), ch => ch.charCodeAt(0));
}

async function cleanup({ LAB_DB: db, LAB_BUCKET: bucket }: QueueStorage) {
  const old = (await db.prepare("SELECT id FROM lab_local_extraction WHERE deadline > 0 AND deadline <= ? LIMIT 8")
    .bind(Date.now()).all<{ id: string }>()).results;
  if (!old.length) return;
  await bucket.delete(old.map(x => prefix + x.id));
  await db.batch(old.map(x => db.prepare("DELETE FROM lab_local_extraction WHERE id=? AND deadline>0").bind(x.id)));
}

async function remove({ LAB_DB: db, LAB_BUCKET: bucket }: QueueStorage, id: string) {
  // Keep the expiry record if object deletion fails so a later poll can clean up.
  await bucket.delete(prefix + id);
  await db.prepare("DELETE FROM lab_local_extraction WHERE id=?").bind(id).run();
}

export async function hasWorkerHeartbeat(db: D1Database) {
  const heartbeat = await db.prepare("SELECT stamp FROM lab_local_extraction WHERE id='worker'").first<{ stamp: number }>();
  return !!heartbeat && Math.abs(Date.now() - heartbeat.stamp) <= 175_000;
}

export async function requestExtraction(storage: QueueStorage, subject: string, payload: unknown) {
  const { LAB_DB: db, LAB_BUCKET: bucket } = storage;
  const id = crypto.randomUUID();
  const now = Date.now();
  const deadline = now + WAIT_MS;
  const owner = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(subject))))
    .map(b => b.toString(16).padStart(2, "0")).join("");
  await db.prepare(DDL).run();
  if (!await hasWorkerHeartbeat(db)) throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
  const inserted = await db.prepare(`INSERT OR IGNORE INTO lab_local_extraction (id,owner,stamp,deadline,state)
    SELECT ?,?,?,?,'upload' WHERE (SELECT count(*) FROM lab_local_extraction WHERE deadline>?) < 3 RETURNING id`)
    .bind(id, owner, now, deadline, now).first();
  if (!inserted) throw new LocalFailure("LOCAL_AI_BUSY");
  try {
    // Bind the model at upload time. A request queued just before a release
    // must finish on the same model it reports to the user.
    await bucket.put(prefix + id, JSON.stringify(payload), {customMetadata:{model:MODEL_NAME}});
    await db.prepare("UPDATE lab_local_extraction SET state='queued' WHERE id=?").bind(id).run();
    for (let tick=0; Date.now()<deadline; tick++) {
      await new Promise(resolve => setTimeout(resolve, Math.min(tick < 3 ? 3500 : 8000, deadline-Date.now())));
      const row = await db.prepare("SELECT state,answer FROM lab_local_extraction WHERE id=? AND owner=?")
        .bind(id, owner).first<{state: string; answer: string | null}>();
      if (!row) break;
      if (row.state === "done" && row.answer) return JSON.parse(row.answer) as unknown;
      if (row.state === "input") throw new LocalFailure("LOCAL_AI_INPUT");
      if (row.state === "busy") throw new LocalFailure("LOCAL_AI_BUSY");
      if (row.state === "failed") throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
    }
    throw new LocalFailure("LOCAL_AI_TIMEOUT");
  } finally {
    await remove(storage, id).catch(() => console.warn("Extraction cleanup deferred"));
  }
}

// The public endpoint accepts signed requests from a single outbound-only worker.
// A strictly increasing timestamp prevents replay, including across edge isolates.
export async function workerRequest(request: Request, env: ChemVaultLabBindings) {
  const denied = () => reply({error:"Unauthorized"}, 401);
  const sig = request.headers.get("X-Lab-Signature") || "";
  if (request.method !== "POST" || !/^[A-Za-z0-9+/]{86}==$/.test(sig)) return denied();
  const length = Number(request.headers.get("Content-Length"));
  if (!Number.isSafeInteger(length) || length < 1 || length > 65536) return denied();
  const raw = await request.arrayBuffer();
  if (raw.byteLength !== length) return denied();
  const key = await crypto.subtle.importKey("jwk", workerVerifier, {name:"ECDSA", namedCurve:"P-256"}, false, ["verify"]);
  if (!await crypto.subtle.verify({name:"ECDSA", hash:"SHA-256"},key,decode64(sig),raw)) return denied();
  const msg = JSON.parse(new TextDecoder().decode(raw));
  if (msg.scope !== "lab.chemvault.science/extract/v1" || !Number.isSafeInteger(msg.at)
      || Math.abs(Date.now()-msg.at) > 45_000 || !["claim","finish"].includes(msg.op)) return denied();
  const db = env.LAB_DB, bucket = env.LAB_BUCKET;
  if (!db || !bucket) return reply({error:"Storage unavailable"},503);
  await db.prepare(DDL).run();
  const fresh = await db.prepare(`INSERT INTO lab_local_extraction (id,owner,stamp,deadline,state)
    VALUES ('worker','worker',?,0,'heartbeat') ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp
    WHERE excluded.stamp>lab_local_extraction.stamp RETURNING id`).bind(msg.at).first();
  if (!fresh) return denied();
  if (msg.op === "finish") {
    if (typeof msg.id !== "string" || !/^[a-f0-9-]{36}$/.test(msg.id)
        || !["done","failed","input","busy"].includes(msg.status)) return denied();
    const row = await db.prepare(`UPDATE lab_local_extraction SET state=?,answer=?
      WHERE id=? AND state='running' AND deadline>? RETURNING id`)
      .bind(msg.status,msg.status === "done" ? JSON.stringify(msg.result) : null,msg.id,Date.now()).first();
    return reply({accepted: !!row}, row ? 200 : 409);
  }
  await cleanup({LAB_DB:db, LAB_BUCKET:bucket});
  const now = Date.now();
  const row = await db.prepare(`UPDATE lab_local_extraction SET state='running'
    WHERE id=(SELECT id FROM lab_local_extraction WHERE state='queued' AND deadline>? ORDER BY stamp LIMIT 1)
    AND state='queued' RETURNING id,deadline`).bind(now).first<{id:string;deadline:number}>();
  if (!row) return reply({job:null});
  const obj = await bucket.get(prefix + row.id);
  if (!obj) {
    await db.prepare("UPDATE lab_local_extraction SET state='failed' WHERE id=?").bind(row.id).run();
    return reply({job:null});
  }
  const payload = await obj.json();
  await bucket.delete(prefix + row.id);
  const model = obj.customMetadata?.model;
  return reply({job:{id:row.id, deadline:row.deadline, model, payload}});
}
