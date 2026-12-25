// @vitest-environment node
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setImmediate as yieldIO } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL_NAME, requestExtraction, workerRequest } from "../src/ai/localQueue";

let sqlite: DatabaseSync;
let db: D1Database;
let bucket: R2Bucket;
let objects: Map<string, string>;
let keys: CryptoKeyPair;
let timestamp: number;
const scope = "lab.chemvault.science/extract/v1";
const url = "https://lab.chemvault.science/api/internal/local-extract";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-12-25T13:30:00Z"));
  timestamp = Date.now();
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0006_local_extraction.sql", "utf8"));
  db = {
    prepare(sql: string) {
      const query = sqlite.prepare(sql);
      let args: SQLInputValue[] = [];
      const statement = {
        bind(...values: SQLInputValue[]) { args = values; return statement; },
        first: async () => query.get(...args) ?? null,
        all: async () => ({ results: query.all(...args) }),
        run: async () => query.run(...args),
      };
      return statement;
    },
    batch: (statements: Array<{run: () => Promise<unknown>}>) => Promise.all(statements.map(s => s.run())),
  } as unknown as D1Database;
  objects = new Map();
  const metadata = new Map<string, Record<string,string> | undefined>();
  bucket = {
    put: async (key: string, text: string, options?: R2PutOptions) => {
      metadata.set(key,options?.customMetadata);
      objects.set(key, text);
    },
    get: async (key: string) => {
      const text = objects.get(key);
      return text ? { customMetadata:metadata.get(key), json: async () => JSON.parse(text) } : null;
    },
    delete: async (key: string | string[]) => {
      for (const item of [key].flat()) { objects.delete(item); metadata.delete(item); }
    },
  } as unknown as R2Bucket;
  keys = await crypto.subtle.generateKey({name: "ECDSA", namedCurve: "P-256"}, false, ["sign", "verify"]);
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  // Use a disposable test public key but exercise actual signing and verification.
  vi.spyOn(crypto.subtle, "importKey").mockImplementation((format, _data, algo, extractable, usage) => {
    if (format !== "jwk" || Array.from(usage).join() !== "verify") throw new Error("Unexpected key import");
    return importKey("jwk", jwk, algo as EcKeyImportParams, extractable, usage);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  sqlite.close();
});

async function signed(overrides: Record<string, unknown> = {}) {
  timestamp = Math.max(Date.now(), timestamp + 1);
  const body = JSON.stringify({ op: "claim", scope, at: timestamp, ...overrides });
  const bytes = new TextEncoder().encode(body);
  const signature = await crypto.subtle.sign({name: "ECDSA", hash: "SHA-256"}, keys.privateKey, bytes);
  const headers = { "Content-Length": String(bytes.length), "X-Lab-Signature": Buffer.from(signature).toString("base64") };
  return new Request(url, { method: "POST", headers, body });
}

function handle(request: Request) {
  return workerRequest(request, { LAB_DB: db, LAB_BUCKET: bucket });
}

async function claim() {
  const response = await handle(await signed());
  expect(response.status).toBe(200);
  return (await response.json() as { job: unknown }).job;
}

function submit(owner: string, text: string) {
  return requestExtraction({ LAB_DB: db, LAB_BUCKET: bucket }, owner, { text });
}

function rows() {
  return sqlite.prepare("SELECT id, owner, state FROM lab_local_extraction WHERE deadline > 0").all();
}

async function waitForQueued(count: number) {
  for (let i = 0; i < 300; i++) {
    if (rows().filter((r) => r.state === "queued").length === count) return;
    await yieldIO();
  }
  throw new Error("Extraction did not enter the queue");
}

describe("signed local extraction queue", () => {
  it("rejects unsigned, altered, expired and wrong-scope requests without updating the heartbeat", async () => {
    const valid = await signed();
    const altered = new Request(url, {
      method: "POST", headers: valid.headers, body: (await valid.text()).replace("claim", "other"),
    });
    for (const request of [
      new Request(url, {method:"POST", body: "{}"}), altered,
      await signed({ at: Date.now() - 45_001 }), await signed({ at: Date.now() + 45_001 }),
      await signed({ scope: "not-lab" }), await signed({ op: "unknown" }),
    ]) {
      expect((await handle(request)).status).toBe(401);
    }
    await expect(submit("owner", "sample")).rejects.toMatchObject({ code: "LOCAL_AI_UNAVAILABLE" });
    expect(objects.size).toBe(0);
  });

  it("rejects a replay, including simultaneous requests and out-of-order timestamps", async () => {
    const older = await signed();
    const newer = await signed();
    const results = await Promise.all([handle(newer.clone() as Request), handle(newer.clone() as Request)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 401]);
    expect((await handle(older)).status).toBe(401);
    expect((await handle(newer)).status).toBe(401);
    await vi.advanceTimersByTimeAsync(176_000);
    await expect(submit("owner", "sample")).rejects.toMatchObject({ code: "LOCAL_AI_UNAVAILABLE" });
  });

  it("preserves the old routing for a pre-upgrade upload", async () => {
    const id = crypto.randomUUID();
    objects.set("lab-inference/v1/"+id, JSON.stringify({text:"old"}));
    sqlite.prepare("INSERT INTO lab_local_extraction VALUES (?,?,?,?,?,NULL)")
      .run(id,"prior",Date.now()-10,Date.now()+60_000,"queued");
    const old = await claim();
    expect(old).not.toHaveProperty("model");
    expect(old).toMatchObject({id,payload:{text:"old"}});
  });

  it("claims a payload once, rejects duplicate completion and clears input and answer", async () => {
    expect(await claim()).toBeNull();
    const result = submit("user-system:one", "data");
    await waitForQueued(1);
    expect(rows()[0].owner).not.toContain("user-system:one");
    expect(objects.size).toBe(1);
    const first = await signed();
    const second = await signed();
    const responses = await Promise.all([handle(first), handle(second)]);
    type WorkerJob = { id: string; model: string; payload: unknown };
    const bodies = await Promise.all(responses.map(r => r.json() as Promise<{ job?: WorkerJob }>));
    const jobs = bodies.map(r => r.job).filter((job): job is WorkerJob => Boolean(job));
    expect(jobs).toHaveLength(1);
    expect(jobs[0].model).toBe(MODEL_NAME);
    expect(jobs[0].payload).toEqual({ text: "data" });
    expect(objects.size).toBe(0);
    const finish = { op: "finish", id: jobs[0].id, status: "done", result: { label: "test" } };
    expect((await handle(await signed(finish))).status).toBe(200);
    expect((await handle(await signed(finish))).status).toBe(409);
    await vi.advanceTimersByTimeAsync(3500);
    await expect(result).resolves.toEqual(finish.result);
    expect(rows()).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it("limits queue depth, isolates owners and cleans timed-out submissions", async () => {
    await claim();
    const a = submit("one", "a");
    await waitForQueued(1);
    await expect(submit("one", "copy")).rejects.toMatchObject({code:"LOCAL_AI_BUSY"});
    const b = submit("two", "b");
    const c = submit("three", "c");
    await waitForQueued(3);
    await expect(submit("four", "overflow")).rejects.toMatchObject({code:"LOCAL_AI_BUSY"});
    const results = Promise.allSettled([a, b, c]);
    await vi.advanceTimersByTimeAsync(201_000);
    for (const item of await results) expect(item).toMatchObject({status:"rejected", reason:{code:"LOCAL_AI_TIMEOUT"}});
    expect(rows()).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it("rejects late worker completion and removes stale objects after a disconnected client", async () => {
    const expired = crypto.randomUUID();
    const object = "lab-inference/v1/" + expired;
    objects.set(object, "stale");
    sqlite.prepare("INSERT INTO lab_local_extraction VALUES (?,?,?,?,?,NULL)")
      .run(expired, "owner", Date.now() - 10_000, Date.now() - 1, "running");
    const late = await signed({op:"finish", id:expired, status:"done", result:{label:"too late"}});
    expect((await handle(late)).status).toBe(409);
    expect(await claim()).toBeNull();
    expect(rows()).toHaveLength(0);
    expect(objects.has(object)).toBe(false);
  });
});
