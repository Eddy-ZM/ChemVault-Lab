import { fetchWithAuth, getStoredUser } from "../auth/client";
import type { StoredAnalysisRecord } from "../files/types";
import { deleteAnalysisRecord, listAnalysisHistory } from "./history";

function remoteCacheKey() {
  const user = getStoredUser();
  const subject = user?.id || user?.email || user?.name;
  return subject ? "chemvault_lab_remote_records_v2:" + subject : null;
}

export type WorkspaceRecordSource = "local" | "remote";

export async function loadWorkspaceRecords(): Promise<{
  records: StoredAnalysisRecord[];
  source: WorkspaceRecordSource;
}> {
  if (!getStoredUser()) {
    return { records: listAnalysisHistory(), source: "local" };
  }

  try {
    const response = await fetchWithAuth("/api/history");
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) clearWorkspaceRecordCache();
      return { records: [], source: "remote" };
    }
    const payload = (await response.json()) as { records: StoredAnalysisRecord[] };
    if (!Array.isArray(payload.records)) throw new Error("Invalid workspace response");
    cacheRemoteRecords(payload.records);
    return { records: payload.records, source: "remote" };
  } catch {
    return { records: readRemoteRecordCache(), source: "remote" };
  }
}

export function getCachedWorkspaceRecords() {
  return getStoredUser() ? readRemoteRecordCache() : listAnalysisHistory();
}

export async function findWorkspaceRecord(id: string) {
  const { records } = await loadWorkspaceRecords();
  return records.find((record) => record.id === id) || records.find((record) => record.id === "extract-" + id) || null;
}

export async function deleteWorkspaceRecord(id: string, source: WorkspaceRecordSource) {
  if (source === "remote" && getStoredUser()) {
    const response = await fetchWithAuth(`/api/history/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!response.ok) {
      const payload = (await readJson(response)) as { error?: string };
      throw new Error(payload.error || "Could not delete this analysis.");
    }
    removeCachedRecord(id);
    return;
  }

  deleteAnalysisRecord(id);
  removeCachedRecord(id);
}

async function readJson(response: Response) {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) return {};
  try {
    return await response.json();
  } catch {
    return {};
  }
}

export function clearWorkspaceRecordCache() {
  const key = remoteCacheKey();
  if (key) sessionStorage.removeItem(key);
  sessionStorage.removeItem("chemvault_lab_remote_records_v1");
}

function cacheRemoteRecords(records: StoredAnalysisRecord[]) {
  const key = remoteCacheKey();
  if (!key) return;
  try {
    sessionStorage.setItem(key, JSON.stringify(records));
  } catch {
    sessionStorage.removeItem(key);
  }
}

function removeCachedRecord(id: string) {
  const records = readRemoteRecordCache().filter((record) => record.id !== id);
  cacheRemoteRecords(records);
}

function readRemoteRecordCache(): StoredAnalysisRecord[] {
  try {
    const key = remoteCacheKey();
    const raw = key && sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as StoredAnalysisRecord[]) : [];
  } catch {
    return [];
  }
}
